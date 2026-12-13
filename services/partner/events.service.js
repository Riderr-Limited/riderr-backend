// services/partner/events.service.js
// Follows merchant orders as they move through Riderr's normal delivery flow,
// and reacts to each change in one place:
//   1. webhook events for the merchant (delivery.assigned, picked_up, ...)
//   2. live orders only:
//      - delivered (drop-off code checked by the rider) -> completed, and the
//        rider is paid as for any delivery (the shopper has no app to confirm in)
//      - completed -> the delivery fee is added to what the merchant owes
//      - cancelled -> no payout; cancellation fee if the merchant/admin
//        cancelled after a rider was assigned
//
// Changes are found two ways: a MongoDB change stream (instant, needs a
// replica set such as Atlas) and a check of every open merchant order every
// 5 seconds (jobs/partnerEvents.js), which also catches anything missed while
// a server was down. Both are safe to run on several servers: each event and
// each ledger entry has a unique key, and payouts are claimed atomically.
//
// Delivery statuses are changed in many places (riders, admins, companies,
// rescue, re-dispatch...). Reading the state here, instead of hooking each of
// those places, means none of them needed to change.
import mongoose from "mongoose";
import Delivery from "../../models/delivery.models.js";
import PartnerTestDelivery from "../../models/partnerTestDelivery.model.js";
import PartnerWebhookEvent from "../../models/partnerWebhookEvent.model.js";
import Payment from "../../models/payments.models.js";
import Driver from "../../models/riders.models.js";
import { deliveryView } from "./common.js";
import { recordDeliveryFee, recordCancellationFee, cancellationFeeFor } from "./ledger.service.js";
import { payoutPayment } from "../payments/payout.service.js";
import { sendNotification } from "../../utils/notification.js";

export const EVENT_TYPES = [
  "delivery.assigned",
  "delivery.rider_reassigned",
  "delivery.picked_up",
  "delivery.delayed",
  "delivery.delivered",
  "delivery.cancelled",
  "delivery.failed",
];

const WITH_RIDER = new Set(["assigned", "picked_up", "rescue_requested", "delivered", "completed"]);
const AFTER_PICKUP = new Set(["picked_up", "rescue_requested", "delivered", "completed"]);
const TERMINAL = new Set(["completed", "cancelled", "failed"]);

/**
 * The events a delivery's current state calls for that haven't been created
 * yet, in the order they happened. Keys make each one happen once:
 * "assigned:<n>" and "rider_reassigned:<n>" count re-dispatches, because a
 * delivery can be assigned again after a rider cancels.
 */
export const impliedEvents = (d) => {
  const emitted = new Set(d.partner?.emitted || []);
  const rc = d.redispatchCount || 0;
  const out = [];
  // A rider who accepted and then cancelled: the merchant was told about the
  // rider, so tell it we're finding another one.
  for (let i = 1; i <= rc; i++) {
    if (emitted.has(`assigned:${i - 1}`)) out.push({ key: `rider_reassigned:${i}`, type: "delivery.rider_reassigned" });
  }
  if (d.driverId && WITH_RIDER.has(d.status)) out.push({ key: `assigned:${rc}`, type: "delivery.assigned" });
  if (d.pickedUpAt && AFTER_PICKUP.has(d.status)) out.push({ key: "picked_up", type: "delivery.picked_up" });
  if (d.status === "rescue_requested") out.push({ key: "delayed", type: "delivery.delayed" });
  if (d.status === "delivered" || d.status === "completed") out.push({ key: "delivered", type: "delivery.delivered" });
  if (d.status === "cancelled") out.push({ key: "cancelled", type: "delivery.cancelled" });
  if (d.status === "failed") out.push({ key: "failed", type: "delivery.failed" });
  return out.filter((e) => !emitted.has(e.key));
};

/** Create the missing webhook events for a delivery (either mode). */
const emitEvents = async (Model, d, mode) => {
  const events = impliedEvents(d);
  if (!events.length) return [];
  const base = d.partner?.emitted?.length || 0;
  const view = deliveryView(d, mode);
  for (const [i, e] of events.entries()) {
    const _id = new mongoose.Types.ObjectId();
    const sequence = base + i + 1;
    const payload = { id: `evt_${_id}`, type: e.type, created: new Date().toISOString(), livemode: mode === "live", sequence, data: { delivery: view } };
    try {
      await PartnerWebhookEvent.create({ _id, partnerId: d.partnerId, mode, deliveryId: d._id, key: e.key, type: e.type, sequence, payload });
    } catch (err) {
      if (err?.code !== 11000) throw err; // another server created it
    }
  }
  await Model.updateOne({ _id: d._id }, { $addToSet: { "partner.emitted": { $each: events.map((e) => e.key) } } });
  return events;
};

// ---------------------------------------------------------------------------
// Live side effects
// ---------------------------------------------------------------------------

/** Pay the rider for a finished merchant order, once. */
const payRider = async (d) => {
  const payment = await Payment.findOne({ deliveryId: d._id, paymentMethod: "merchant_billed" }).lean();
  if (!payment) {
    console.error(`Merchant order ${d.referenceId}: no merchant_billed payment found, rider not paid`);
    return;
  }
  if (payment.status !== "successful" || payment.escrowDetails?.settledToCompany || payment.metadata?.payoutStatus) return;
  const riderId = d.driverId?._id || d.driverId;
  if (!riderId) return;

  // Claim it, so two servers don't both pay out (or both count the delivery).
  const now = new Date();
  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, "metadata.merchantCompletedAt": { $exists: false } },
    {
      $set: {
        "metadata.merchantCompletedAt": now,
        "metadata.customerVerified": true,
        "metadata.customerVerifiedAt": now,
        "metadata.verifiedBy": "dropoff_code",
        ...(payment.driverId ? {} : { driverId: riderId }),
      },
    },
    { returnDocument: "after" }
  );
  if (!claimed) return;

  await Driver.updateOne({ _id: riderId }, { $inc: { totalDeliveries: 1 }, $set: { lastDeliveryDate: now } }).catch((e) =>
    console.error("Driver stats update failed:", e.message)
  );

  // Same as a customer-confirmed delivery: the company is paid, or the
  // individual rider's share goes into their Riderr balance.
  const payout = await payoutPayment(claimed._id, riderId, { companyId: d.companyId?._id || d.companyId || null });
  if (payout.held) {
    const driver = await Driver.findById(riderId).select("userId").lean();
    if (driver?.userId) {
      await sendNotification({
        userId: driver.userId,
        title: "Delivery completed",
        message: `${Number(payout.amount || 0).toLocaleString()} for delivery #${d.referenceId} is in your Riderr balance. Withdraw it any time from Earnings.`,
        data: { type: "earnings_added", deliveryId: d._id, amount: payout.amount },
      }).catch(() => {});
    }
  }
};

/** The rider checked the drop-off code: finish the delivery (no shopper confirmation step). */
const completeMerchantDelivery = async (d) => {
  const now = new Date();
  const done = await Delivery.findOneAndUpdate(
    { _id: d._id, status: "delivered", source: "partner_api" },
    { $set: { status: "completed", completedAt: now, "payment.status": "completed", updatedAt: now } },
    { returnDocument: "after" }
  ).lean();
  if (done) await payRider(done);
  return done;
};

/** Who pays a cancellation fee: the merchant, if it (or an admin) cancelled after assignment. */
const cancellationFeeOf = (d) => {
  if (d.partner?.cancellationFee != null) return d.partner.cancellationFee;
  if (!["merchant", "admin"].includes(d.cancelledBy?.role)) return 0; // rider, system: no fee
  const stageAtCancel = d.pickedUpAt ? "picked_up" : d.driverId && d.assignedAt ? "assigned" : "created";
  return cancellationFeeFor(stageAtCancel, d.fare?.totalFare);
};

/** Returns true once nothing more needs doing for this delivery. */
const applyLiveEffects = async (d) => {
  if (d.status === "delivered") {
    await completeMerchantDelivery(d);
    return false; // the next pass sees "completed" and records the fee
  }
  if (d.status === "completed") {
    await payRider(d); // in case it was completed another way (e.g. an admin)
    await recordDeliveryFee(d);
    return true;
  }
  if (d.status === "cancelled") {
    // Nothing to pay out for a cancelled order.
    await Payment.updateMany(
      { deliveryId: d._id, paymentMethod: "merchant_billed", status: "successful", "metadata.payoutStatus": { $exists: false } },
      { $set: { status: "failed", failureReason: "Merchant order cancelled", "metadata.cancelled": true } }
    );
    const fee = cancellationFeeOf(d);
    await recordCancellationFee(d, fee);
    if (d.partner?.cancellationFee == null) {
      await Delivery.updateOne({ _id: d._id }, { $set: { "partner.cancellationFee": fee } });
    }
    return true;
  }
  return d.status === "failed"; // no automatic charge for failed deliveries
};

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

const inFlight = new Set();

/** Bring one live merchant order up to date. */
export const syncLiveDelivery = async (deliveryOrId) => {
  const id = String(deliveryOrId?._id || deliveryOrId);
  if (inFlight.has(id)) return;
  inFlight.add(id);
  try {
    const d = await Delivery.findById(id).lean();
    if (!d || d.source !== "partner_api" || !d.partnerId || d.partner?.closed) return;
    await emitEvents(Delivery, d, "live");
    const closed = await applyLiveEffects(d);
    if (closed) await Delivery.updateOne({ _id: d._id }, { $set: { "partner.closed": true } });
  } catch (e) {
    console.error(`Merchant order sync failed (${id}):`, e.message);
  } finally {
    inFlight.delete(id);
  }
};

/** Test mode: only webhook events, nothing else. */
export const syncTestDelivery = async (d) => {
  await emitEvents(PartnerTestDelivery, d, "test");
  if (TERMINAL.has(d.status) && !d.partner?.closed) {
    await PartnerTestDelivery.updateOne({ _id: d._id }, { $set: { "partner.closed": true } });
  }
};

/** Every open live merchant order (run every few seconds by jobs/partnerEvents.js). */
export const syncOpenPartnerDeliveries = async ({ limit = 500 } = {}) => {
  const open = await Delivery.find({ partnerId: { $ne: null }, source: "partner_api", "partner.closed": { $ne: true } })
    .select("_id")
    .limit(limit)
    .lean();
  for (const { _id } of open) await syncLiveDelivery(_id);
  return open.length;
};

// Change stream: react within a moment instead of waiting for the next check.
const pending = new Map();
const queueSync = (id) => {
  if (!id) return;
  const key = String(id);
  clearTimeout(pending.get(key));
  pending.set(key, setTimeout(() => {
    pending.delete(key);
    syncLiveDelivery(key);
  }, 300));
};

export const watchPartnerDeliveries = () => {
  let delay = 60 * 1000;
  let warned = false;
  const start = () => {
    let stream;
    try {
      stream = Delivery.watch(
        [{ $match: { operationType: { $in: ["insert", "update", "replace"] }, "fullDocument.source": "partner_api" } }],
        { fullDocument: "updateLookup" }
      );
    } catch (e) {
      if (!warned) console.warn(" Merchant order change stream unavailable:", e.message, "(the 5-second check still runs)");
      warned = true;
      return setTimeout(start, delay);
    }
    stream.on("change", (c) => queueSync(c.documentKey?._id));
    stream.on("error", (e) => {
      if (!warned) console.warn(" Merchant order change stream stopped:", e.message, "(the 5-second check still runs)");
      warned = true;
      stream.close().catch(() => {});
      delay = Math.min(delay * 2, 30 * 60 * 1000);
      setTimeout(start, delay);
    });
  };
  start();
};
