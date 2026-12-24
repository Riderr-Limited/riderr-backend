// services/payments/paymentConfirm.service.js
// One place that marks a customer's payment as paid, and a check that asks
// Flutterwave directly so payments don't stay "pending" when the webhook
// never arrives (not configured, wrong FLW_SECRET_HASH, server down...).
//
//   markPaymentPaid(payment, opts)  used by the webhook, the status check,
//                                   card/OTP/PIN charges and the background job.
//                                   Atomic: if two calls race, only one marks it
//                                   paid, so notifications happen once.
//   reconcilePayment(payment, opts) asks Flutterwave about every reference the
//                                   payment has and applies the answer.
//
// A payment is only marked failed here when Flutterwave says the transaction
// failed / was cancelled, or a one-off transfer account expired with nothing
// received. "Pending" or "no transaction found" never changes anything.
// Even then the failure is soft: it is checked again for 24 hours, and money
// that arrives later is still accepted.
import mongoose from "mongoose";
import Payment, { syncLinkedJob } from "../../models/payments.models.js";
import Delivery from "../../models/delivery.models.js";
import Ride from "../../models/ride.model.js";
import User from "../../models/user.models.js";
import { verifyPayment } from "../../utils/flutterwave.js";
import { sendNotification } from "../../utils/notification.js";
import { markRefundPending, pendingRefundMessage } from "./refund.service.js";

const CONFIRMABLE = ["pending", "processing", "failed"];
const CHECKABLE = ["pending", "processing"];
const SOFT_FAIL_RECHECK_MS = 24 * 60 * 60 * 1000;

const checkEveryMs = () => Math.max(1, Number(process.env.PAYMENT_CHECK_EVERY_SECONDS) || 10) * 1000;
const transferGraceMs = () => Math.max(0, Number(process.env.PAYMENT_TRANSFER_EXPIRY_GRACE_MINUTES ?? 30)) * 60 * 1000;
const naira = (n) => `₦${Math.round(n || 0).toLocaleString()}`;

/** Did Flutterwave confirm the full amount, in naira? */
export const paidInFull = (payment, gatewayData) => {
  if (!gatewayData) return false;
  const amount = Number(gatewayData.amount);
  const currency = String(gatewayData.currency || "NGN").toUpperCase();
  return Number.isFinite(amount) && amount >= Math.round(payment.amount) && currency === "NGN";
};

/** Every Flutterwave tx_ref this payment may have been paid under. */
export const paymentReferences = (payment) =>
  [...new Set([payment.paystackReference, payment.gatewayReference, ...(payment.checkoutRefs || [])].filter(Boolean))].slice(-8);

/** Find a payment by its own reference, or any checkout / transfer reference. */
export const findPaymentByReference = (ref) => {
  if (!ref || typeof ref !== "string") return null;
  return Payment.findOne({ $or: [{ paystackReference: ref }, { gatewayReference: ref }, { checkoutRefs: ref }] });
};

/** Failed by this check (not by a declined card) within the last 24 h: still worth asking again. */
const softFailed = (p) =>
  p.status === "failed" &&
  p.metadata?.failedBy === "gateway_check" &&
  Date.now() - new Date(p.metadata?.failedAt || 0).getTime() < SOFT_FAIL_RECHECK_MS;

export const isCheckable = (p) =>
  !!p && p.paymentMethod !== "cash" && p.purpose !== "errand_unused" && (CHECKABLE.includes(p.status) || softFailed(p));

/** How the customer paid on the checkout page, from Flutterwave's payment_type. */
const methodFromChannel = (channel) => {
  const c = String(channel || "").toLowerCase();
  if (!c) return null;
  if (c.includes("opay")) return "opay";
  if (c.includes("transfer") || c === "account") return "bank_transfer";
  if (c.includes("ussd")) return "ussd";
  return "card";
};

const safeNotify = async (payload) => {
  try {
    await sendNotification(payload);
  } catch (e) {
    console.error("Payment notification failed:", e.message);
  }
};

const notifyAdmins = async (title, message, data) => {
  try {
    const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
    await Promise.all(admins.map((a) => safeNotify({ userId: a._id, type: "payment", subType: "alert", title, message, data, priority: "high" })));
  } catch (e) {
    console.error("Payment admin alert failed:", e.message);
  }
};

/** The booking this payment is for, if it was cancelled before the money arrived. */
const cancelledJob = async (payment) => {
  if (payment.deliveryId) {
    const d = await Delivery.findById(payment.deliveryId).select("status referenceId").lean();
    return d?.status === "cancelled" ? { kind: "delivery", referenceId: d.referenceId } : null;
  }
  if (payment.rideId) {
    const r = await Ride.findById(payment.rideId).select("status referenceId").lean();
    return r?.status === "cancelled" ? { kind: "ride", referenceId: r.referenceId } : null;
  }
  if (payment.errandId) {
    const Errand = mongoose.models.Errand;
    const e = Errand ? await Errand.findById(payment.errandId).select("status referenceId").lean() : null;
    return e?.status === "CANCELLED" ? { kind: "errand", referenceId: e.referenceId } : null;
  }
  return null;
};

/**
 * Mark a payment paid and move its booking on. Safe to call from several
 * places at once: only the first call changes anything; the others get
 * { marked: false, alreadyPaid: true }.
 *
 * opts.source        who confirmed it: webhook | gateway_check | card | otp | pin
 * opts.gateway       Flutterwave's verified transaction (verifyPayment().data)
 * opts.flwRef, opts.webhookData, opts.extraMetadata  saved on the payment
 */
export async function markPaymentPaid(paymentOrId, { source = "unknown", gateway = null, flwRef, webhookData, extraMetadata = {} } = {}) {
  const id = paymentOrId?._id || paymentOrId;
  const current = paymentOrId?._id ? paymentOrId : await Payment.findById(id).select("paymentMethod").lean();
  const now = new Date();

  const $set = {
    status: "successful",
    paidAt: now,
    verifiedAt: now,
    "metadata.escrowStatus": "held",
    "metadata.escrowHeldAt": now,
    "metadata.confirmedBy": source,
  };
  const ref = flwRef || gateway?.flw_ref;
  if (ref) $set["metadata.flwRef"] = ref;
  if (gateway?.reference) $set["metadata.paidWithReference"] = gateway.reference;
  if (webhookData !== undefined) $set.webhookData = webhookData;
  for (const [k, v] of Object.entries(extraMetadata)) $set[`metadata.${k}`] = v;
  // Checkout page: record how they actually paid (card, bank transfer, OPay...).
  const method = methodFromChannel(gateway?.channel || webhookData?.payment_type);
  if (current?.paymentMethod === "checkout" && method) $set.paymentMethod = method;

  const payment = await Payment.findOneAndUpdate(
    { _id: id, status: { $in: CONFIRMABLE } },
    {
      $set,
      $unset: { "metadata.failedBy": "", "metadata.failedAt": "", "metadata.amountMismatch": "" },
      $push: { auditLog: { action: "payment_successful", timestamp: now, details: { source, amount: gateway?.amount ?? null, reference: gateway?.reference ?? null } } },
    },
    { new: true }
  );
  if (!payment) {
    const existing = await Payment.findById(id);
    return { marked: false, alreadyPaid: existing?.status === "successful", payment: existing };
  }

  console.log(` Payment ${payment.paystackReference || payment._id} confirmed (${source})`);

  // Rides, errands and rider commission payments.
  await syncLinkedJob(payment, { becameSuccessful: true });

  // Deliveries: mark paid unless it was cancelled meanwhile. The dispatch job
  // picks up paid deliveries and sends them to riders (once).
  let delivery = null;
  if (payment.deliveryId) {
    delivery = await Delivery.findOneAndUpdate(
      { _id: payment.deliveryId, status: { $ne: "cancelled" } },
      { $set: { "payment.status": "paid", "payment.paidAt": now, waitingForPayment: false, updatedAt: now } },
      { new: true }
    );
  }

  // Negotiated delivery: assign the rider the customer chose (the dispatch job retries if this fails).
  if (delivery?.negotiation?.status === "awaiting_payment") {
    try {
      const { assignAfterPayment } = await import("../delivery/negotiation.service.js");
      await assignAfterPayment(delivery._id, globalThis.__riderrIo);
    } catch (e) {
      console.error("Negotiated assignment after payment failed:", e.message);
    }
  }

  // Paid after the booking was cancelled: the customer is owed the money back.
  const cancelled = await cancelledJob(payment);
  if (cancelled) {
    const fresh = await Payment.findById(payment._id);
    const r = markRefundPending(fresh, { reason: `Paid after the ${cancelled.kind} was cancelled` });
    fresh.metadata = { ...fresh.metadata, paidAfterCancel: true };
    fresh.markModified("metadata");
    await fresh.save();
    const amount = r.amount || payment.amount;
    await safeNotify({
      userId: payment.customerId,
      type: "payment",
      subType: "refund_pending",
      title: "Payment received",
      message: `We received ${naira(payment.amount)}, but your ${cancelled.kind}${cancelled.referenceId ? ` #${cancelled.referenceId}` : ""} had already been cancelled. ${pendingRefundMessage(amount)}`,
      data: { type: "payment_after_cancel", paymentId: payment._id, deliveryId: payment.deliveryId, rideId: payment.rideId, errandId: payment.errandId },
    });
    await notifyAdmins("Refund needed: paid after cancel", `${naira(payment.amount)} arrived for a cancelled ${cancelled.kind}. Refund the customer.`, { type: "payment_after_cancel", paymentId: payment._id });
    return { marked: true, payment: fresh, paidAfterCancel: true };
  }

  if (payment.purpose !== "commission") {
    await safeNotify({
      userId: payment.customerId,
      type: "payment",
      subType: "payment_success",
      title: "Payment Confirmed",
      message: delivery
        ? `We received ${payment.amount.toLocaleString()} NGN for delivery #${delivery.referenceId}. Thank you!`
        : `We received ${payment.amount.toLocaleString()} NGN. Thank you!`,
      data: { type: "payment_success", deliveryId: payment.deliveryId, rideId: payment.rideId, errandId: payment.errandId, paymentId: payment._id },
    });
  }

  if (delivery?.driverId) {
    const driver = await mongoose.model("Driver").findById(delivery.driverId).select("userId").lean();
    if (driver?.userId) {
      await safeNotify({
        userId: driver.userId,
        title: "Payment Confirmed!",
        message: `Customer completed payment for delivery #${delivery.referenceId}. You can now start the delivery!`,
        data: { type: "payment_confirmed", deliveryId: delivery._id, paymentId: payment._id, amount: payment.amount, canStartDelivery: true },
      });
    }
  }

  return { marked: true, payment };
}

/** Flutterwave said "successful" but for less than the fare: don't mark paid; tell the team once. */
async function flagAmountMismatch(payment, gateway) {
  const prev = payment.metadata?.amountMismatch;
  const mismatch = { expected: payment.amount, received: gateway?.amount ?? null, currency: gateway?.currency || null, reference: gateway?.reference || null, at: new Date() };
  await Payment.updateOne({ _id: payment._id }, { $set: { "metadata.amountMismatch": mismatch } });
  if (!prev || prev.received !== mismatch.received || prev.reference !== mismatch.reference) {
    console.warn(` Payment ${payment.paystackReference}: expected ${payment.amount}, Flutterwave confirmed ${mismatch.received} ${mismatch.currency || ""}`);
    await notifyAdmins(
      "Payment amount doesn't match",
      `Booking payment ${payment.paystackReference}: ${naira(payment.amount)} due, ${mismatch.currency === "NGN" || !mismatch.currency ? naira(mismatch.received) : `${mismatch.received} ${mismatch.currency}`} received. Not marked paid.`,
      { type: "payment_amount_mismatch", paymentId: payment._id }
    );
  }
  return mismatch;
}

/** Ask Flutterwave about one tx_ref: successful | failed | pending | none | error. */
async function checkReference(ref) {
  const v = await verifyPayment(ref);
  if (!v.success) {
    const msg = String(v.message || "");
    if (/no transaction|not found|does not exist|invalid tx_?ref/i.test(msg)) return { ref, state: "none" };
    return { ref, state: "error", message: msg };
  }
  const d = v.data || {};
  if (d.reference && d.reference !== ref) return { ref, state: "none" };
  const s = String(d.status || "").toLowerCase();
  if (s === "success" || s === "successful") return { ref, state: "successful", data: d };
  if (/fail|cancel|declin|abandon|revers/.test(s)) return { ref, state: "failed", data: d };
  return { ref, state: "pending", data: d };
}

const transferDetails = (p) => p.metadata?.bankTransferDetails || null;
const transferExpiresAt = (p) => {
  const at = transferDetails(p)?.expiresAt;
  const t = at ? new Date(at).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};
/** A one-off transfer account (or Riderr's own account) the customer can still pay into. */
const hasLiveTransferAccount = (p) => {
  const t = transferExpiresAt(p);
  return t !== null && Date.now() < t + transferGraceMs();
};

async function markFailed(payment, reason, code) {
  const now = new Date();
  const updated = await Payment.findOneAndUpdate(
    { _id: payment._id, status: { $in: CHECKABLE } },
    {
      $set: { status: "failed", failureReason: reason, "metadata.failedBy": "gateway_check", "metadata.failedAt": now, "metadata.failureCode": code },
      $push: { auditLog: { action: "payment_failed", timestamp: now, details: { reason, code, source: "gateway_check" } } },
    },
    { new: true }
  );
  if (updated) console.log(` Payment ${payment.paystackReference} marked failed: ${code}`);
  return updated;
}

const lastCheck = new Map(); // paymentId -> time of last Flutterwave check
const inFlight = new Map(); // paymentId -> Promise of the running check

/**
 * Ask Flutterwave whether this payment went through, and apply the answer.
 * Returns { status, checked, changed, gatewayStatus, code?, message?, payment }.
 *
 * opts.force    skip the once-every-10-seconds limit
 * opts.refs     check only these references (the webhook passes its tx_ref)
 * opts.source   recorded on the payment when it is marked paid
 * opts.allowFail  false: never mark failed (the webhook)
 * opts.anyFailed  also check payments that failed for another reason, e.g. a
 *                 declined card (the webhook: money that arrives is accepted)
 */
export async function reconcilePayment(paymentOrRef, { force = false, refs = null, source = "gateway_check", webhookData, allowFail = true, anyFailed = false } = {}) {
  const payment =
    typeof paymentOrRef === "string" ? await findPaymentByReference(paymentOrRef) : paymentOrRef;
  if (!payment) return { status: "not_found", checked: false, changed: false };
  const checkable = isCheckable(payment) || (anyFailed && payment.status === "failed" && payment.paymentMethod !== "cash");
  if (!checkable) return { status: payment.status, checked: false, changed: false, payment };

  const key = String(payment._id);
  if (!force) {
    if (inFlight.has(key)) return inFlight.get(key);
    const last = lastCheck.get(key) || 0;
    if (Date.now() - last < checkEveryMs()) return { status: payment.status, checked: false, changed: false, throttled: true, payment };
  }

  const run = (async () => {
    lastCheck.set(key, Date.now());
    if (lastCheck.size > 5000) {
      const cutoff = Date.now() - 5 * 60 * 1000;
      for (const [k, t] of lastCheck) if (t < cutoff) lastCheck.delete(k);
    }
    const toCheck = refs?.length ? refs : paymentReferences(payment);
    if (!toCheck.length) return { status: payment.status, checked: false, changed: false, payment };

    const results = [];
    for (const ref of toCheck) results.push(await checkReference(ref));
    await Payment.updateOne({ _id: payment._id }, { $set: { "metadata.lastGatewayCheckAt": new Date() } }).catch(() => {});

    // 1. Paid?
    const paid = results.filter((r) => r.state === "successful");
    const full = paid.find((r) => paidInFull(payment, r.data));
    if (full) {
      const r = await markPaymentPaid(payment, { source, gateway: full.data, webhookData: webhookData ?? full.data.raw });
      const fresh = r.payment || (await Payment.findById(payment._id));
      return { status: fresh?.status || "successful", checked: true, changed: r.marked, gatewayStatus: "successful", paidAfterCancel: !!r.paidAfterCancel, payment: fresh };
    }
    if (paid.length) {
      const mismatch = await flagAmountMismatch(payment, paid[0].data);
      return {
        status: payment.status,
        checked: true,
        changed: false,
        gatewayStatus: "successful",
        code: "AMOUNT_MISMATCH",
        message: `We received ${mismatch.received ?? "a different amount"} but ${payment.amount} was due. Our team has been told and will contact you.`,
        payment,
      };
    }

    // 2. Still waiting (or Flutterwave couldn't be reached): change nothing.
    if (results.some((r) => r.state === "pending" || r.state === "error")) {
      const gatewayStatus = results.some((r) => r.state === "pending") ? "pending" : "unknown";
      return { status: payment.status, checked: true, changed: false, gatewayStatus, payment };
    }

    const canFail = allowFail && payment.status !== "failed" && payment.paymentMethod !== "manual_bank_transfer";

    // 3. Flutterwave says it failed / was cancelled, and there's no transfer
    //    account they could still pay into.
    const failed = results.find((r) => r.state === "failed");
    if (failed) {
      if (canFail && !hasLiveTransferAccount(payment)) {
        const reason = failed.data?.gateway_response || "The payment was not completed";
        const updated = await markFailed(payment, reason, "GATEWAY_FAILED");
        if (updated) return { status: "failed", checked: true, changed: true, gatewayStatus: "failed", message: reason, payment: updated };
      }
      return { status: payment.status, checked: true, changed: false, gatewayStatus: "failed", payment };
    }

    // 4. Nothing received. Fail only if their one-off transfer account has expired.
    const expires = transferExpiresAt(payment);
    if (canFail && payment.paymentMethod === "bank_transfer_dedicated" && expires !== null && Date.now() > expires + transferGraceMs()) {
      const reason = "The transfer account expired before any money arrived";
      const updated = await markFailed(payment, reason, "TRANSFER_EXPIRED");
      if (updated) return { status: "failed", checked: true, changed: true, gatewayStatus: "none", message: reason, payment: updated };
    }
    return { status: payment.status, checked: true, changed: false, gatewayStatus: "none", payment };
  })();

  if (!force) inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

/**
 * Background sweep: payments pending for 1 minute to 24 hours (and ones this
 * check marked failed in the last 24 hours). Newer payments are checked every
 * run; older ones less often, to keep Flutterwave calls down.
 */
export async function reconcilePendingPayments({ limit = 100 } = {}) {
  const now = Date.now();
  const candidates = await Payment.find({
    paymentMethod: { $ne: "cash" },
    purpose: { $ne: "errand_unused" },
    $or: [
      { status: { $in: CHECKABLE }, createdAt: { $gte: new Date(now - 24 * 60 * 60 * 1000), $lte: new Date(now - 60 * 1000) } },
      { status: "failed", "metadata.failedBy": "gateway_check", "metadata.failedAt": { $gte: new Date(now - SOFT_FAIL_RECHECK_MS) } },
    ],
  })
    .sort({ createdAt: -1 })
    .limit(limit);

  const stats = { checked: 0, paid: 0, failed: 0, mismatched: 0 };
  for (const p of candidates) {
    const age = now - new Date(p.createdAt).getTime();
    const every = age < 30 * 60 * 1000 ? 0 : age < 3 * 60 * 60 * 1000 ? 10 * 60 * 1000 : 30 * 60 * 1000;
    const last = p.metadata?.lastGatewayCheckAt ? new Date(p.metadata.lastGatewayCheckAt).getTime() : 0;
    if (every && now - last < every) continue;
    try {
      const r = await reconcilePayment(p);
      if (!r.checked) continue;
      stats.checked++;
      if (r.changed && r.status === "successful") stats.paid++;
      if (r.changed && r.status === "failed") stats.failed++;
      if (r.code === "AMOUNT_MISMATCH") stats.mismatched++;
    } catch (e) {
      console.error(` Payment check for ${p.paystackReference} failed:`, e.message);
    }
  }
  return stats;
}

/** Only for tests: forget the 10-second limits. */
export const _resetPaymentCheckCache = () => {
  lastCheck.clear();
  inFlight.clear();
};
