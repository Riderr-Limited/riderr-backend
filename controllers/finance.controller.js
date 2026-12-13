// controllers/finance.controller.js
// Manual refunds and cash commission (admin), and the rider's own commission view.
import mongoose from "mongoose";
import crypto from "crypto";
import Payment from "../models/payments.models.js";
import Driver from "../models/riders.models.js";
import { completeManualRefund } from "../services/payments/refund.service.js";
import { getCommissionSummary, settleCommissionManually } from "../services/payments/commission.service.js";
import { payoutPayment } from "../services/payments/payout.service.js";
import { createDedicatedVirtualAccount, checkPayoutSetup } from "../utils/flutterwave.js";
import { RiderWithdrawal } from "../models/riderPrograms.model.js";
import { classifyPayoutError } from "../services/payments/payoutIssues.service.js";

const page = (q) => {
  const limit = Math.min(100, Math.max(1, parseInt(q.limit) || 20));
  const p = Math.max(1, parseInt(q.page) || 1);
  return { limit, page: p, skip: (p - 1) * limit };
};

/**
 * @route  GET /api/admin/refunds?status=pending|refunded|all
 * Refunds waiting for the team (default), with what's needed to pay them back.
 */
export const listRefunds = async (req, res) => {
  try {
    const { limit, page: p, skip } = page(req.query);
    const status = req.query.status || "pending";
    const filter =
      status === "all"
        ? { "refund.status": { $in: ["pending", "processing", "refunded"] } }
        : status === "refunded"
          ? { "refund.status": "refunded" }
          : { "refund.status": { $in: ["pending", "processing"] }, status: "successful" };

    const [items, total, totals] = await Promise.all([
      Payment.find(filter)
        .sort({ "refund.requestedAt": 1 })
        .skip(skip)
        .limit(limit)
        .populate("customerId", "name email phone")
        .lean(),
      Payment.countDocuments(filter),
      Payment.aggregate([{ $match: filter }, { $group: { _id: null, amount: { $sum: "$refund.amount" } } }])
    ]);

    res.status(200).json({
      success: true,
      data: {
        refunds: items.map((p) => ({
          paymentId: p._id,
          job: p.purpose === "commission" ? { type: "commission_overpayment", driverId: p.driverId } : p.rideId ? { type: "ride", id: p.rideId } : { type: "delivery", id: p.deliveryId },
          customer: p.customerId
            ? { id: p.customerId._id, name: p.customerId.name, email: p.customerId.email, phone: p.customerId.phone }
            : null,
          paidAmount: p.amount,
          refundAmount: p.refund?.amount,
          cancellationFee: p.refund?.cancellationFee || 0,
          paymentMethod: p.paymentMethod,
          // Find the transaction in the Flutterwave dashboard with these.
          transactionReference: p.paystackReference || p.gatewayReference,
          flutterwaveTransactionId: p.webhookData?.id || p.metadata?.flwTransactionId || null,
          reason: p.refund?.reason,
          requestedAt: p.refund?.requestedAt,
          status: p.refund?.status,
          refundedAt: p.refund?.refundedAt,
          refundReference: p.refund?.reference
        })),
        totalAmount: totals[0]?.amount || 0,
        pagination: { page: p, limit, total, pages: Math.ceil(total / limit) }
      }
    });
  } catch (error) {
    console.error("List refunds error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * @route  POST /api/admin/refunds/:paymentId/complete
 * @body   { reference?, note?, amount? }
 * Record that the team has paid the customer back. The customer is notified.
 */
export const completeRefund = async (req, res) => {
  try {
    const { paymentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(404).json({ success: false, message: "Payment not found" });
    }
    const { reference, note, amount, takeFromRiderBalance } = req.body || {};
    const r = await completeManualRefund(paymentId, {
      adminUserId: req.user._id,
      takeFromRiderBalance: takeFromRiderBalance === true,
      reference,
      note,
      amount: amount != null ? Number(amount) : undefined
    });
    if (!r.success) return res.status(r.status || 400).json({ success: false, message: r.error, ...(r.code ? { code: r.code } : {}) });
    res.status(200).json({
      success: true,
      message: "Refund recorded and the customer has been notified",
      data: { paymentId: r.payment._id, refund: r.payment.refund, status: r.payment.status }
    });
  } catch (error) {
    console.error("Complete refund error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * @route  GET /api/admin/commissions
 * Riders who owe commission from cash jobs, most owed first.
 */
export const listCommissionOwed = async (req, res) => {
  try {
    const { limit, page: p, skip } = page(req.query);
    const filter = { "commission.owed": { $gt: 0 } };
    const [drivers, total, totals] = await Promise.all([
      Driver.find(filter)
        .sort({ "commission.owed": -1 })
        .skip(skip)
        .limit(limit)
        .select("userId companyId onboardingType commission")
        .populate("userId", "name phone email")
        .populate("companyId", "name")
        .lean(),
      Driver.countDocuments(filter),
      Driver.aggregate([{ $match: filter }, { $group: { _id: null, owed: { $sum: "$commission.owed" } } }])
    ]);
    res.status(200).json({
      success: true,
      data: {
        riders: drivers.map((d) => ({
          driverId: d._id,
          name: d.userId?.name,
          phone: d.userId?.phone,
          company: d.companyId?.name || null,
          onboardingType: d.onboardingType,
          owed: d.commission?.owed || 0,
          lastChargedAt: d.commission?.lastChargedAt
        })),
        totalOwed: totals[0]?.owed || 0,
        pagination: { page: p, limit, total, pages: Math.ceil(total / limit) }
      }
    });
  } catch (error) {
    console.error("List commission owed error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/** @route GET /api/admin/commissions/:driverId */
export const getDriverCommission = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.driverId) || !(await Driver.exists({ _id: req.params.driverId }))) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }
    res.status(200).json({ success: true, data: await getCommissionSummary(req.params.driverId) });
  } catch (error) {
    console.error("Get rider commission error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * @route  POST /api/admin/commissions/:driverId/settle
 * @body   { amount, note? }
 * Record commission a rider paid Riderr directly (e.g. by bank transfer).
 */
export const settleDriverCommission = async (req, res) => {
  try {
    const amount = Math.round(Number(req.body?.amount));
    if (!(amount > 0)) return res.status(400).json({ success: false, message: "amount must be a positive number" });
    if (!mongoose.Types.ObjectId.isValid(req.params.driverId)) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }
    const r = await settleCommissionManually(req.params.driverId, amount, req.user._id, req.body?.note);
    if (!r.success) return res.status(400).json({ success: false, message: r.error });
    res.status(200).json({
      success: true,
      message: r.amount < amount ? `Recorded ₦${r.amount.toLocaleString()} (all the rider owed).` : "Payment recorded",
      data: { recorded: r.amount, ...(await getCommissionSummary(req.params.driverId)) }
    });
  } catch (error) {
    console.error("Settle commission error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * @route  GET /api/driver/commission
 * What the rider owes Riderr from cash jobs. It is deducted from their next
 * in-app payout.
 */
export const getMyCommission = async (req, res) => {
  try {
    const driver = await Driver.findOne({ userId: req.user._id }).select("_id");
    if (!driver) return res.status(404).json({ success: false, message: "Driver profile not found" });
    const summary = await getCommissionSummary(driver._id);
    res.status(200).json({
      success: true,
      data: {
        ...summary,
        message: summary.owed
          ? `You owe ₦${summary.owed.toLocaleString()} in commission from cash jobs. Pay it in the app, or it will be deducted from your next card or transfer job.${
              summary.overLimit ? ` You're over the ₦${summary.limit.toLocaleString()} limit, so you can't go online until you pay.` : ""
            }`
          : "You don't owe any commission."
      }
    });
  } catch (error) {
    console.error("Get my commission error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * @route  POST /api/driver/commission/pay
 * @body   { method: "card" | "bank_transfer", amount? }   (amount defaults to everything owed)
 * The rider pays Riderr the commission they owe from cash jobs.
 *   card          -> returns a reference; charge it with the usual
 *                    POST /api/payments/charge-card { reference, cardDetails }
 *                    (then /submit-otp or /submit-pin if asked).
 *   bank_transfer -> returns a one-off account to transfer into; it's
 *                    confirmed automatically by the Flutterwave webhook.
 * Poll GET /api/payments/status/:reference, or GET /api/driver/commission.
 */
export const payMyCommission = async (req, res) => {
  try {
    const driver = await Driver.findOne({ userId: req.user._id }).select("_id commission");
    if (!driver) return res.status(404).json({ success: false, message: "Driver profile not found" });

    const raw = String(req.body?.method || "").toLowerCase();
    const method = ["transfer", "bank", "bank_transfer"].includes(raw) ? "bank_transfer" : raw;
    if (!["card", "bank_transfer"].includes(method)) {
      return res.status(400).json({ success: false, message: 'method must be "card" or "bank_transfer"' });
    }

    const owed = Math.round(driver.commission?.owed || 0);
    if (owed <= 0) return res.status(400).json({ success: false, message: "You don't owe any commission" });
    const amount = req.body?.amount != null ? Math.round(Number(req.body.amount)) : owed;
    const minimum = Math.min(owed, 100);
    if (!(amount >= minimum) || amount > owed) {
      return res.status(400).json({ success: false, message: `Amount must be between ₦${minimum} and ₦${owed.toLocaleString()}` });
    }

    // Reuse an unfinished payment for the same amount and method.
    const existing = await Payment.findOne({
      purpose: "commission",
      driverId: driver._id,
      status: "pending",
      amount,
      paymentMethod: method === "card" ? "card" : "bank_transfer_dedicated",
      createdAt: { $gt: new Date(Date.now() - 60 * 60 * 1000) }
    }).sort({ createdAt: -1 });
    if (existing) return res.status(200).json({ success: true, message: "Payment details", data: commissionPaymentResponse(existing) });

    const reference = `RIDERR-COMM-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    let bankDetails = null;
    if (method === "bank_transfer") {
      const va = await createDedicatedVirtualAccount({ email: req.user.email, amount, metadata: { reference, amount } });
      if (!va.success || !va.data?.accountNumber) {
        // No fallback account: money sent somewhere we can't match
        // automatically would never be credited to the rider.
        return res.status(503).json({ success: false, message: "Bank transfer is unavailable right now. Please pay by card or try again shortly." });
      }
      bankDetails = {
        bankName: va.data.bankName,
        accountNumber: va.data.accountNumber,
        accountName: va.data.accountName,
        amount,
        reference,
        expiresAt: va.data.expiresAt,
        instructions: [`Transfer exactly ₦${amount.toLocaleString()}`, "Payment is confirmed automatically"]
      };
    }

    const payment = await Payment.create({
      purpose: "commission",
      driverId: driver._id,
      customerId: req.user._id, // the payer (lets the existing card endpoints find it)
      amount,
      currency: "NGN",
      gateway: "flutterwave",
      gatewayReference: reference,
      paystackReference: reference,
      status: "pending",
      paymentMethod: method === "card" ? "card" : "bank_transfer_dedicated",
      paymentType: "direct",
      platformFee: amount,
      companyAmount: 0,
      metadata: {
        kind: "commission",
        owedAtStart: owed,
        ...(bankDetails ? { bankTransferDetails: bankDetails, transferType: "flutterwave_virtual" } : {})
      }
    });

    res.status(201).json({ success: true, message: "Payment created", data: commissionPaymentResponse(payment) });
  } catch (error) {
    console.error("Pay commission error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const commissionPaymentResponse = (p) => ({
  paymentId: p._id,
  reference: p.paystackReference,
  amount: p.amount,
  method: p.paymentMethod === "card" ? "card" : "bank_transfer",
  ...(p.paymentMethod === "card"
    ? { next: { endpoint: "POST /api/payments/charge-card", body: { reference: p.paystackReference, cardDetails: "{ number, cvv, expiry_month, expiry_year, pin? }" } } }
    : { bankDetails: p.metadata?.bankTransferDetails }),
  polling: { url: `/api/payments/status/${p.paystackReference}`, intervalSeconds: 5 }
});

/**
 * @route  GET /api/admin/payouts?status=failed|processing
 * Payouts that need attention. "processing" ones older than a few minutes may
 * have been interrupted: check Flutterwave before retrying them.
 */
export const listPayouts = async (req, res) => {
  try {
    const { limit, page: p, skip } = page(req.query);
    const status = req.query.status === "processing" ? "processing" : "failed";
    const filter = { "metadata.payoutStatus": status };
    const [items, total] = await Promise.all([
      Payment.find(filter).sort({ updatedAt: 1 }).skip(skip).limit(limit).lean(),
      Payment.countDocuments(filter)
    ]);
    res.status(200).json({
      success: true,
      data: {
        payouts: items.map((x) => ({
          paymentId: x._id,
          job: x.rideId ? { type: "ride", id: x.rideId } : { type: "delivery", id: x.deliveryId },
          driverId: x.driverId,
          companyId: x.companyId,
          amount: x.companyAmount,
          status: x.metadata?.payoutStatus,
          error: x.metadata?.payoutError || null,
          requiresAction: x.metadata?.payoutRequiresAction || null,
          // Plain-words reason and what happens next.
          code: x.metadata?.payoutFailureCode || null,
          whatToDo: x.metadata?.payoutFailureCode ? classifyPayoutError(x.metadata?.payoutError, x.metadata?.payoutRequiresAction).admin || null : null,
          attempts: x.metadata?.payoutAttempts || 0,
          nextAutoRetryAt: x.metadata?.payoutNextRetryAt || null,
          startedAt: x.metadata?.payoutStartedAt
        })),
        pagination: { page: p, limit, total, pages: Math.ceil(total / limit) }
      }
    });
  } catch (error) {
    console.error("List payouts error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * @route  POST /api/admin/payouts/:paymentId/retry
 * @body   { confirmedNotSent? }  required for a payout stuck in "processing":
 *         only send it after checking in Flutterwave that no transfer went out.
 */
export const retryPayout = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.paymentId)) {
      return res.status(404).json({ success: false, message: "Payment not found" });
    }
    const payment = await Payment.findById(req.params.paymentId);
    if (!payment) return res.status(404).json({ success: false, message: "Payment not found" });
    const status = payment.metadata?.payoutStatus;
    if (status === "paid" || payment.escrowDetails?.settledToCompany) {
      return res.status(400).json({ success: false, message: "This payout has already been sent" });
    }
    if (status === "processing") {
      if (req.body?.confirmedNotSent !== true) {
        return res.status(409).json({
          success: false,
          code: "PAYOUT_IN_PROGRESS",
          message: "This payout may already have been sent. Check Flutterwave, then retry with { confirmedNotSent: true } if no transfer went out."
        });
      }
      await Payment.updateOne(
        { _id: payment._id, "metadata.payoutStatus": "processing" },
        { $set: { "metadata.payoutStatus": "failed" }, $push: { auditLog: { action: "payout_reset", performedBy: req.user._id, timestamp: new Date() } } }
      );
    }
    const r = await payoutPayment(payment._id, payment.driverId, { companyId: payment.companyId });
    if (!r.success) return res.status(400).json({ success: false, message: r.error, requiresAction: r.requiresAction || null });
    if (r.held) return res.status(200).json({ success: true, message: "Put back in the rider's balance. The rider withdraws it from the app.", data: r });
    res.status(200).json({ success: true, message: "Payout sent", data: r });
  } catch (error) {
    console.error("Retry payout error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * GET /api/admin/payouts/setup-check
 * Why are payouts / withdrawals failing? Tests the Flutterwave secret key the
 * server is using (read-only balance lookup, no money moves), shows the NGN
 * payout balance, what riders are waiting to withdraw, and the latest failed
 * withdrawals with Flutterwave's own reason.
 */
export const payoutSetupCheck = async (req, res) => {
  try {
    const [setup, waiting, failed] = await Promise.all([
      checkPayoutSetup(),
      Payment.aggregate([
        { $match: { status: "successful", "metadata.payoutStatus": "available" } },
        { $group: { _id: null, total: { $sum: "$companyAmount" }, jobs: { $sum: 1 } } },
      ]),
      RiderWithdrawal.find({ status: { $in: ["failed", "unsure"] } })
        .sort({ createdAt: -1 })
        .limit(5)
        .select("amount amountSent status failureCode error createdAt kind")
        .lean(),
    ]);

    const waitingTotal = Math.round(waiting[0]?.total || 0);
    const problems = [];
    if (setup.keyType === "missing") problems.push("FLW_SECRET_KEY isn't set on Render.");
    else if (setup.keyType === "test") problems.push("FLW_SECRET_KEY on Render is a TEST key (FLWSECK_TEST...). Use the live secret key.");
    if (setup.keyWarning) problems.push(setup.keyWarning);
    if (setup.keyType !== "missing" && !setup.keyAccepted) {
      const m = String(setup.flutterwaveMessage || "");
      if (/whitelist|ip/i.test(m)) problems.push("Flutterwave blocks this server's IP. Add Render's outbound IPs in Flutterwave > Settings > Whitelisted IP addresses, or turn IP whitelisting off.");
      else if (/invalid|authori|key/i.test(m)) problems.push("Flutterwave rejected FLW_SECRET_KEY. Copy the live Secret key again from Flutterwave > Settings > API keys and paste it into Render (no spaces or quotes), then redeploy. If IP whitelisting is on, also add Render's outbound IPs.");
      else problems.push(`Flutterwave couldn't be reached with this key: ${m}`);
    }
    const notes = [];
    if (setup.keyAccepted && setup.ngnBalance) {
      const avail = setup.ngnBalance.available;
      if (avail < 100) {
        problems.push(`The NGN payout balance is ${avail}, so withdrawals can't be sent. Fund it in Flutterwave > Balances (customer payments settle to your bank, not this balance, unless you change the settlement setting).`);
      } else if (avail < waitingTotal) {
        notes.push(`Riders have ${waitingTotal} waiting to withdraw but the payout balance is ${avail}. Top it up so every withdrawal can go through.`);
      }
    }
    const ip = typeof setup.transferIp === "string" ? setup.transferIp : null;
    if (setup.fixedIpProxy && !ip) {
      problems.push(`The fixed-IP proxy (FLW_PROXY_URL) isn't working: ${setup.transferIp?.error || "no IP returned"}. Check the proxy URL on Render.`);
    }
    if (failed[0]?.failureCode === "PAYOUT_IP_NOT_WHITELISTED") {
      problems.push(setup.fixedIpProxy
        ? `The last withdrawal was blocked by Flutterwave's IP whitelist. Make sure the proxy's fixed IP${ip ? ` (${ip})` : ""} is on Flutterwave > Settings > IP Whitelisting.`
        : "Flutterwave only accepts transfers from whitelisted IPs, and Render's IP keeps changing. Set up a static-IP proxy (e.g. QuotaGuard Static or Fixie), put its URL in FLW_PROXY_URL on Render, and whitelist its IP(s) in Flutterwave.");
    }
    if (!setup.fixedIpProxy && setup.transferIpsSeen?.length) {
      notes.push(`Render is sending traffic from these addresses right now: ${setup.transferIpsSeen.join(", ")}. Make sure each one is on Flutterwave > Settings > IP Whitelisting (IPv4). Transfers refused because of the IP are retried automatically on a new connection.`);
    }
    if (ip) notes.push(`Transfers currently leave from ${ip}${setup.fixedIpProxy ? " (fixed-IP proxy)" : " (a Render address that can change)"}. This IP must be on Flutterwave's IP whitelist.`);
    if (setup.keyAccepted && !problems.length && failed[0]?.failureCode === "PAYOUT_NOT_ENABLED") {
      problems.push("Flutterwave says transfers aren't enabled on the account. Ask Flutterwave support to enable payouts.");
    }

    res.json({
      success: true,
      data: {
        ok: problems.length === 0,
        problems,
        notes,
        flutterwave: setup,
        ridersWaitingToWithdraw: { total: waitingTotal, jobs: waiting[0]?.jobs || 0 },
        recentFailedWithdrawals: failed.map((w) => ({ id: w._id, kind: w.kind, amount: w.amount, status: w.status, failureCode: w.failureCode, flutterwaveSaid: w.error, at: w.createdAt })),
      },
    });
  } catch (error) {
    console.error("Payout setup check error:", error);
    res.status(500).json({ success: false, message: "Could not run the payout check" });
  }
};
