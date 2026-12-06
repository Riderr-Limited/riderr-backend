// services/payments/riderWallet.service.js
// Individual riders' job earnings are NOT sent to the bank after each job.
// They build up in the rider's Riderr balance, and the rider withdraws them
// when they want (POST /api/driver/earnings/withdraw): one Flutterwave
// transfer for all of it.
//
// A job's Payment moves through metadata.payoutStatus:
//   (none)      job not finished / customer hasn't confirmed
//   available   in the rider's balance, can be withdrawn
//   processing  part of a withdrawal being sent (metadata.withdrawalId)
//   paid        sent to the rider's bank
//   failed      an older automatic payout failed; also withdrawable
//
// Company jobs are still paid to the company automatically (payout.service.js).
import mongoose from "mongoose";
import Payment from "../../models/payments.models.js";
import Driver from "../../models/riders.models.js";
import { RiderWithdrawal } from "../../models/riderPrograms.model.js";
import { initiateTransfer } from "../../utils/flutterwave.js";
import { reserveCommission, releaseCommission, allocateRecovered } from "./commission.service.js";
import { classifyPayoutError, alertAdminsAboutPayouts } from "./payoutIssues.service.js";

export class WalletError extends Error {
  constructor(message, statusCode = 400, code, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, extra);
  }
}

// Flutterwave's smallest NGN transfer is ₦100.
export const MIN_EARNINGS_WITHDRAWAL = () => Math.max(100, Number(process.env.EARNINGS_MIN_WITHDRAWAL || 100));

const OPEN_REFUND = ["pending", "processing", "refunded"];

// Payments in the rider's balance that can be withdrawn now.
const withdrawableFilter = (driverId) => ({
  driverId: new mongoose.Types.ObjectId(String(driverId)),
  status: "successful",
  paymentMethod: { $ne: "cash" },
  purpose: { $ne: "commission" },
  companyId: null,
  companyAmount: { $gt: 0 },
  "escrowDetails.settledToCompany": { $ne: true },
  "refund.status": { $nin: OPEN_REFUND },
  $or: [
    { "metadata.payoutStatus": "available" },
    // Older automatic payouts that failed. A timed-out one may have gone: an admin checks it.
    { "metadata.payoutStatus": "failed", "metadata.payoutFailureCode": { $ne: "PAYOUT_TIMEOUT" } },
  ],
});

// What the rider still gets from a payment (commission already taken by an
// earlier transfer that then failed at the bank isn't taken again).
const shareOf = (p) => Math.max(0, (p.companyAmount || 0) - Math.max(0, p.metadata?.priorCommissionDeducted || 0));

const bankOf = (driver) => {
  const b = driver.bankDetails || {};
  return b.verified && b.accountNumber && b.bankCode && b.accountName ? b : null;
};

/** Is this payment paid to the rider themself (not a company)? */
export const paysRiderBalance = async (payment, driverOrId, companyId) => {
  if (companyId || payment.companyId) return false;
  const id = payment.driverId || driverOrId?._id || driverOrId;
  if (!id) return false;
  const driver = driverOrId && typeof driverOrId === "object" && "companyId" in driverOrId
    ? driverOrId
    : await Driver.findById(id).select("companyId").lean();
  return !!driver && !driver.companyId;
};

/**
 * The job is done: put the rider's share in their balance. Safe to call more
 * than once. Returns the same shape as payoutPayment.
 */
export const creditRiderBalance = async (paymentId) => {
  const p = await Payment.findOneAndUpdate(
    {
      _id: paymentId,
      status: "successful",
      paymentMethod: { $ne: "cash" },
      purpose: { $ne: "commission" },
      "escrowDetails.settledToCompany": { $ne: true },
      "metadata.payoutStatus": { $nin: ["processing", "paid", "available"] },
      "refund.status": { $nin: OPEN_REFUND },
    },
    {
      $set: {
        "metadata.payoutStatus": "available",
        "metadata.availableAt": new Date(),
        "metadata.payoutError": null,
        "metadata.payoutRequiresAction": null,
        "metadata.payoutFailureCode": null,
        "metadata.payoutFailureMessage": null,
        "metadata.payoutNextRetryAt": null,
      },
      $push: { auditLog: { action: "added_to_rider_balance", timestamp: new Date() } },
    },
    { new: true }
  );
  if (!p) return { success: false, skipped: true, error: "Not eligible (unpaid, refunded, or already in the balance or paid)" };

  // Commission the rider owes is settled from the balance straight away, so the
  // debt doesn't build up (and block them) while the money waits to be withdrawn.
  let deducted = 0;
  if (p.driverId) {
    const prior = Math.max(0, p.metadata?.priorCommissionDeducted || 0);
    deducted = await reserveCommission(p.driverId, shareOf(p));
    if (deducted) {
      await allocateRecovered(p.driverId, deducted, "payout", { payoutPaymentId: p._id });
      await Payment.updateOne(
        { _id: p._id },
        { $set: { "metadata.priorCommissionDeducted": prior + deducted, "metadata.commissionDeducted": prior + deducted } }
      );
      p.metadata.priorCommissionDeducted = prior + deducted;
    }
  }
  return { success: true, held: true, status: "available", amount: shareOf(p), commissionDeducted: deducted, payee: "driver", settledAt: null, transferId: null };
};

/** The rider's balance and whether they can withdraw it now. */
export const getRiderBalance = async (driver) => {
  const id = new mongoose.Types.ObjectId(String(driver._id));
  const [avail, processing, paid, last] = await Promise.all([
    Payment.find(withdrawableFilter(id)).select("companyAmount metadata.priorCommissionDeducted").lean(),
    Payment.aggregate([
      { $match: { driverId: id, status: "successful", "metadata.payoutStatus": "processing" } },
      { $group: { _id: null, total: { $sum: "$companyAmount" }, jobs: { $sum: 1 } } },
    ]),
    Payment.aggregate([
      { $match: { driverId: id, status: "successful", "metadata.payoutStatus": "paid" } },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$metadata.amountTransferred", "$companyAmount"] } } } },
    ]),
    RiderWithdrawal.findOne({ driverId: id, kind: "earnings" }).sort({ createdAt: -1 }).lean(),
  ]);
  const available = Math.round(avail.reduce((a, p) => a + shareOf(p), 0));
  const owed = Math.max(0, Math.round(driver.commission?.owed || 0));
  const commissionToDeduct = Math.min(owed, available);
  const amount = available - commissionToDeduct;
  const bank = bankOf(driver);
  const min = MIN_EARNINGS_WITHDRAWAL();
  const inProgress = (processing[0]?.jobs || 0) > 0;

  let blockedReason = null;
  if (driver.companyId) blockedReason = "INDIVIDUAL_ONLY";
  else if (!bank) blockedReason = "BANK_ACCOUNT_REQUIRED";
  else if (inProgress) blockedReason = "WITHDRAWAL_IN_PROGRESS";
  else if (amount < min) blockedReason = "BELOW_MINIMUM";

  return {
    currency: "NGN",
    available,
    jobs: avail.length,
    commissionToDeduct,
    withdrawable: amount,
    beingSent: Math.round(processing[0]?.total || 0),
    paidToBank: Math.round(paid[0]?.total || 0),
    minimum: min,
    canWithdraw: !blockedReason,
    blockedReason,
    bankAccount: bank ? { bankName: bank.bankName, accountLast4: String(bank.accountNumber).slice(-4) } : null,
    lastWithdrawal: last ? withdrawalView(last) : null,
  };
};

// What the rider sees when a withdrawal fails.
const RIDER_TEXT = {
  PAYOUT_BANK_DETAILS: "Your bank refused the transfer. Check your bank account details (or add another account), then try again.",
  PAYOUT_AMOUNT: "The bank refused this amount. Try again, or contact Riderr support.",
  PAYOUT_TIMEOUT: "We're checking this withdrawal with the bank. Don't withdraw again yet: you'll be told when it's confirmed.",
};
const riderText = (code) =>
  RIDER_TEXT[code] || "Withdrawals are paused for a moment on Riderr's side. Your money is safe in your balance; please try again later.";

export const withdrawalView = (w) => ({
  id: w._id,
  amount: w.amount,
  jobs: w.jobs,
  commissionDeducted: w.commissionDeducted,
  amountSent: w.amountSent,
  status: w.status,
  bank: w.bank,
  problemCode: ["failed", "unsure"].includes(w.status) ? w.failureCode || "PAYOUT_FAILED" : null,
  problem: ["failed", "unsure"].includes(w.status) ? riderText(w.failureCode) : null,
  reference: w.reference,
  createdAt: w.createdAt,
  completedAt: w.completedAt,
});

export const listEarningsWithdrawals = async (driver, { page = 1, limit = 20 } = {}) => {
  page = Math.max(1, parseInt(page) || 1);
  limit = Math.min(100, Math.max(1, parseInt(limit) || 20));
  const q = { driverId: driver._id, kind: "earnings" };
  const [items, total] = await Promise.all([
    RiderWithdrawal.find(q).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    RiderWithdrawal.countDocuments(q),
  ]);
  return { items: items.map(withdrawalView), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

// Put a withdrawal's payments back in the balance.
const backToBalance = (withdrawalId) =>
  Payment.updateMany(
    { "metadata.withdrawalId": withdrawalId, "metadata.payoutStatus": "processing" },
    { $set: { "metadata.payoutStatus": "available", "metadata.withdrawalId": null } }
  );

/** Send the rider's whole balance to their bank account. */
export const withdrawEarnings = async (driver) => {
  if (driver.companyId) {
    throw new WalletError("Company riders are paid by their company.", 403, "INDIVIDUAL_ONLY");
  }
  const bank = bankOf(driver);
  if (!bank) throw new WalletError("Add and verify your bank account first", 400, "BANK_ACCOUNT_REQUIRED");
  if (await RiderWithdrawal.exists({ driverId: driver._id, kind: "earnings", status: { $in: ["processing", "unsure"] } })) {
    throw new WalletError("A withdrawal is already being sent. Wait for it to finish.", 409, "WITHDRAWAL_IN_PROGRESS");
  }

  const bankView = { bankName: bank.bankName, accountLast4: String(bank.accountNumber).slice(-4) };
  const w = await RiderWithdrawal.create({ driverId: driver._id, kind: "earnings", amount: 0, status: "processing", bank: bankView });

  // Claim the payments atomically: two requests can never send the same job twice.
  await Payment.updateMany(withdrawableFilter(driver._id), {
    $set: { "metadata.payoutStatus": "processing", "metadata.withdrawalId": w._id, "metadata.payoutStartedAt": new Date() },
  });
  const claimed = await Payment.find({ "metadata.withdrawalId": w._id, "metadata.payoutStatus": "processing" })
    .select("companyAmount metadata.priorCommissionDeducted metadata.commissionDeducted").sort({ createdAt: 1 }).lean();
  const total = Math.round(claimed.reduce((a, p) => a + shareOf(p), 0));

  const owed = Math.max(0, Math.round((await Driver.findById(driver._id).select("commission").lean())?.commission?.owed || 0));
  const min = MIN_EARNINGS_WITHDRAWAL();
  if (!claimed.length || total - Math.min(owed, total) < min) {
    await backToBalance(w._id);
    await RiderWithdrawal.deleteOne({ _id: w._id });
    if (!claimed.length && (await Payment.exists({ driverId: driver._id, "metadata.payoutStatus": "processing" }))) {
      throw new WalletError("A withdrawal is already being sent. Wait for it to finish.", 409, "WITHDRAWAL_IN_PROGRESS");
    }
    throw new WalletError(`You need at least ₦${min.toLocaleString()} in your balance to withdraw`, 400, "BELOW_MINIMUM", { minimum: min, available: total });
  }

  // Commission the rider owes comes out first.
  const deducted = await reserveCommission(driver._id, total);
  const send = total - deducted;
  const reference = `RIDERR-EARN-${w._id}`;
  let result = { success: true, data: { transferCode: null, reference, status: "not_needed" } };
  if (send > 0) {
    result = await initiateTransfer({
      accountBank: bank.bankCode,
      accountNumber: bank.accountNumber,
      amount: send,
      beneficiaryName: bank.accountName,
      reference,
      reason: `Riderr earnings (${claimed.length} job${claimed.length === 1 ? "" : "s"})`,
    });
  }

  if (!result.success) {
    const issue = classifyPayoutError(result.message || "Transfer failed");
    console.warn(` Earnings withdrawal ${w._id} failed (${issue.code}): ${result.message}`);
    alertAdminsAboutPayouts(issue).catch(() => {});
    if (issue.unsure) {
      // It may have gone. Keep the jobs out of the balance until an admin checks.
      await RiderWithdrawal.updateOne({ _id: w._id }, {
        $set: { amount: total, jobs: claimed.length, paymentIds: claimed.map((p) => p._id), commissionDeducted: deducted, amountSent: send, status: "unsure", failureCode: issue.code, error: result.message, reference },
      });
      return { withdrawalId: w._id, jobs: claimed.length, amount: total, commissionDeducted: deducted, amountSent: send, bank: bankView, status: "checking", problemCode: issue.code, message: riderText(issue.code), reference };
    }
    if (deducted) await releaseCommission(driver._id, deducted);
    await backToBalance(w._id);
    await RiderWithdrawal.updateOne({ _id: w._id }, {
      $set: { amount: total, jobs: claimed.length, status: "failed", failureCode: issue.code, error: result.message || "Transfer failed", reference, completedAt: new Date() },
    });
    throw new WalletError(riderText(issue.code), 502, "WITHDRAWAL_FAILED", { reason: issue.code, withdrawalId: w._id });
  }

  if (deducted) await allocateRecovered(driver._id, deducted, "payout", { earningsWithdrawalId: w._id });
  await markJobsPaid(claimed, deducted, reference, result.data.transferCode, w._id);
  await RiderWithdrawal.updateOne({ _id: w._id, status: "processing" }, {
    $set: {
      amount: total, jobs: claimed.length, paymentIds: claimed.map((p) => p._id), commissionDeducted: deducted, amountSent: send,
      status: "paid", reference, transferId: result.data.transferCode, completedAt: new Date(),
    },
  });
  return {
    withdrawalId: w._id,
    jobs: claimed.length,
    amount: total,
    commissionDeducted: deducted,
    amountSent: send,
    bank: bankView,
    status: "paid",
    transferStatus: result.data.status,
    reference,
  };
};

// Mark each job paid, sharing the commission deducted across them (oldest first).
const markJobsPaid = async (claimed, deducted, reference, transferCode, withdrawalId) => {
  let left = deducted;
  for (const p of claimed) {
    const share = shareOf(p);
    const take = Math.min(left, share);
    left -= take;
    const prior = Math.max(0, p.metadata?.priorCommissionDeducted || 0);
    await Payment.updateOne(
      { _id: p._id, "metadata.withdrawalId": withdrawalId },
      {
        $set: {
          "escrowDetails.settledToCompany": true,
          "escrowDetails.settlementDate": new Date(),
          "escrowDetails.paystackTransferId": transferCode,
          "metadata.payoutStatus": "paid",
          "metadata.payoutError": null,
          "metadata.payoutFailureCode": null,
          "metadata.payoutFailureMessage": null,
          "metadata.payoutNextRetryAt": null,
          "metadata.settlementReference": reference,
          "metadata.payee": { type: "driver" },
          "metadata.commissionDeducted": prior + take,
          "metadata.amountTransferred": share - take,
        },
        $push: { auditLog: { action: "withdrawn_by_rider", timestamp: new Date(), details: { withdrawalId, amount: share - take, commissionDeducted: take } } },
      }
    );
  }
};

/**
 * Flutterwave accepted a withdrawal, then the bank refused it
 * (transfer.completed, FAILED). The jobs go back into the rider's balance;
 * commission already taken stays taken and isn't taken again.
 * Returns null if the reference isn't a withdrawal.
 */
export const markWithdrawalFailedAtBank = async (reference, reason) => {
  const w = await RiderWithdrawal.findOne({ reference, status: { $in: ["paid", "unsure", "processing"] } });
  if (!w) return null;
  const issue = classifyPayoutError(reason);
  if (w.kind === "earnings") {
    // Timed out earlier: the commission was only reserved, give it back.
    if (w.status === "unsure" && w.commissionDeducted) await releaseCommission(w.driverId, w.commissionDeducted);
    const ids = w.paymentIds?.length ? w.paymentIds : (await Payment.find({ "metadata.withdrawalId": w._id }).select("_id").lean()).map((p) => p._id);
    const pays = await Payment.find({ _id: { $in: ids } }).select("metadata.commissionDeducted").lean();
    for (const p of pays) {
      await Payment.updateOne(
        { _id: p._id },
        {
          $set: {
            "escrowDetails.settledToCompany": false,
            "metadata.payoutStatus": "available",
            "metadata.withdrawalId": null,
            "metadata.priorCommissionDeducted": w.status === "unsure" ? 0 : p.metadata?.commissionDeducted || 0,
            "metadata.amountTransferred": 0,
          },
          $push: { auditLog: { action: "withdrawal_failed_at_bank", timestamp: new Date(), details: { reference, reason, code: issue.code } } },
        }
      );
    }
  } else if (!w.commissionDeducted) {
    // A bonus withdrawal: put the bonuses back in the balance.
    const { RiderReward } = await import("../../models/riderPrograms.model.js");
    await RiderReward.updateMany({ withdrawalId: w._id, status: "paid" }, { $set: { status: "available", withdrawalId: null } });
  } else {
    // A bonus withdrawal that also paid off commission: an admin sorts it out.
    alertAdminsAboutPayouts({ ...issue, code: issue.code }).catch(() => {});
  }
  await RiderWithdrawal.updateOne({ _id: w._id }, { $set: { status: "failed", failureCode: issue.code, error: reason || "Transfer failed at the bank", completedAt: new Date() } });
  console.warn(` Withdrawal ${reference} failed at the bank (${issue.code}): ${reason}`);
  alertAdminsAboutPayouts(issue).catch(() => {});

  const driver = await Driver.findById(w.driverId).select("userId").lean();
  if (driver?.userId) {
    const { sendNotification } = await import("../../utils/notification.js");
    await sendNotification({
      userId: driver.userId,
      type: "payment",
      title: "Withdrawal didn't go through",
      message: `${riderText(issue.code)} The ₦${(w.amountSent || w.amount).toLocaleString()} is back in your balance.`,
      data: { type: "withdrawal_failed", withdrawalId: w._id, code: issue.code },
    }).catch(() => {});
  }
  return { withdrawalId: w._id, code: issue.code };
};

/**
 * Admin: settle a withdrawal that timed out ("unsure") after checking Flutterwave.
 * sent=true: it went, mark the jobs paid. sent=false: it didn't, back to the balance.
 */
export const resolveUnsureWithdrawal = async (withdrawalId, sent, adminUserId) => {
  if (!mongoose.Types.ObjectId.isValid(String(withdrawalId))) throw new WalletError("Withdrawal not found", 404, "NOT_FOUND");
  const w = await RiderWithdrawal.findOne({
    _id: withdrawalId,
    kind: "earnings",
    $or: [
      { status: "unsure" },
      // The server stopped in the middle of one: it may or may not have gone.
      { status: "processing", createdAt: { $lte: new Date(Date.now() - 10 * 60000) } },
    ],
  });
  if (!w) throw new WalletError("Only earnings withdrawals waiting for a check (unsure, or stuck for 10+ minutes) can be resolved", 400, "NOT_UNSURE");
  if (w.status === "processing") {
    // Fill in what the stuck one claimed, so it can be settled like an unsure one.
    const claimed = await Payment.find({ "metadata.withdrawalId": w._id }).select("companyAmount metadata.priorCommissionDeducted").lean();
    w.amount = Math.round(claimed.reduce((a, p) => a + shareOf(p), 0));
    w.jobs = claimed.length;
    w.paymentIds = claimed.map((p) => p._id);
    w.reference = w.reference || `RIDERR-EARN-${w._id}`;
  }
  if (sent) {
    const claimed = await Payment.find({ "metadata.withdrawalId": w._id, "metadata.payoutStatus": "processing" })
      .select("companyAmount metadata.priorCommissionDeducted").sort({ createdAt: 1 }).lean();
    if (w.commissionDeducted) await allocateRecovered(w.driverId, w.commissionDeducted, "payout", { earningsWithdrawalId: w._id });
    await markJobsPaid(claimed, w.commissionDeducted || 0, w.reference, null, w._id);
    await RiderWithdrawal.updateOne({ _id: w._id }, { $set: { status: "paid", completedAt: new Date(), error: null, failureCode: null, resolvedBy: adminUserId } });
  } else {
    if (w.commissionDeducted) await releaseCommission(w.driverId, w.commissionDeducted);
    await backToBalance(w._id);
    await RiderWithdrawal.updateOne({ _id: w._id }, { $set: { status: "failed", completedAt: new Date() } });
  }
  return RiderWithdrawal.findById(w._id).lean().then(withdrawalView);
};

/** Transfer confirmed by Flutterwave's webhook. */
export const markWithdrawalConfirmed = async (reference, transferId) => {
  const w = await RiderWithdrawal.findOneAndUpdate(
    { reference },
    { $set: { confirmedAt: new Date(), ...(transferId ? { transferId: String(transferId) } : {}) } },
    { new: true }
  );
  return w ? { withdrawalId: w._id } : null;
};
