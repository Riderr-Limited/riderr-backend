// services/partner/order.service.js
// Merchant orders: the shopper has paid on the merchant's site, and the
// merchant sends us the delivery (POST /api/partner/v1/deliveries).
//
// Live orders become normal Riderr deliveries: offered to the best riders
// nearby (company or individual) in dispatch waves, with pickup and drop-off
// codes, exactly as app deliveries. The differences:
//   - the fee and both addresses come from the quote, so nothing can change;
//   - Riderr's fee was paid by splitting the shopper's payment on the
//     merchant's gateway, checked before anything is dispatched
//     (services/partner/settlement.service.js); or, for merchants Riderr
//     agreed to bill, the merchant owes the fee (ledger.service.js). Either
//     way the delivery is marked paid ("merchant_billed") for dispatch;
//   - riders are paid from Riderr's payout system as for any delivery;
//   - the shopper gets the drop-off code by SMS.
// Test orders live in their own collection and never reach riders.
import crypto from "crypto";
import mongoose from "mongoose";
import Delivery from "../../models/delivery.models.js";
import PartnerTestDelivery from "../../models/partnerTestDelivery.model.js";
import PartnerQuote from "../../models/partnerQuote.model.js";
import Payment from "../../models/payments.models.js";
import Driver from "../../models/riders.models.js";
import User from "../../models/user.models.js";
import { newHandoverCodes, getHandoverCodes } from "../delivery/handover.service.js";
import { startDispatch, dispatchConfig, driverCoords } from "../dispatch/dispatch.service.js";
import { splitAmount } from "../payments/payout.service.js";
import { sendNotification } from "../../utils/notification.js";
import { sendSms } from "../../utils/sms.js";
import { cancellationFeeFor } from "./ledger.service.js";
import { securePayment, attachClaim, releaseClaim } from "./settlement.service.js";
import { syncLiveDelivery, syncTestDelivery } from "./events.service.js";
import {
  MerchantError, deliveryView, requirePhone, requireString, optionalString, isObjectId, pageParams, pagination, PUBLIC_STATUS,
} from "./common.js";

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_\-:.]{1,100}$/;
const CANCELLABLE = ["created", "assigned", "picked_up"];

const modelFor = (mode) => (mode === "live" ? Delivery : PartnerTestDelivery);

const smsDropoffCode = () => process.env.MERCHANT_SMS_DROPOFF_CODE !== "false";

const notifyAdmins = async (title, message, data) => {
  try {
    const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
    await Promise.all(admins.map((a) => sendNotification({ userId: a._id, type: "delivery", subType: "alert", title, message, data, priority: "high" })));
  } catch (e) {
    console.error("notifyAdmins error:", e.message);
  }
};

const referenceFor = (mode) => `${mode === "live" ? "RID" : "TST"}-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

const codesView = (deliveryId, codes) => ({
  pickup: { code: codes.pickup.code, qr: `RIDERR|${deliveryId}|P|${codes.pickup.code}`, who: "Your staff give this to the rider at pickup" },
  dropoff: { code: codes.dropoff.code, qr: `RIDERR|${deliveryId}|D|${codes.dropoff.code}`, who: "The recipient gives this to the rider on arrival (we text it to them)" },
});

/** Turn the request body into the order's own fields (addresses come from the quote). */
const readOrderBody = (body = {}) => {
  if (!body.quoteId) throw new MerchantError(400, "QUOTE_REQUIRED", "quoteId is required: get one from POST /quotes at checkout");
  if (!isObjectId(String(body.quoteId))) throw new MerchantError(400, "INVALID_ID", "Invalid quoteId");
  const r = body.recipient || {};
  return {
    quoteId: String(body.quoteId),
    merchantOrderRef: optionalString(body.merchantOrderRef, "merchantOrderRef", 100),
    recipient: { name: requireString(r.name, "recipient.name", 120), phone: requirePhone(r.phone, "recipient.phone") },
    item: {
      description: optionalString(body.item?.description, "item.description", 500),
      value: body.item?.value === undefined || body.item?.value === null || body.item?.value === "" ? 0 : Number(body.item.value),
    },
    dropoffInstructions: optionalString(body.dropoff?.instructions, "dropoff.instructions", 500),
    pickupInstructions: optionalString(body.pickup?.instructions, "pickup.instructions", 500),
  };
};

/** The same order sent again (network retry): give back the first one. */
const findReplay = async (partner, mode, idempotencyKey, quoteId) => {
  const existing = await modelFor(mode).findOne({ partnerId: partner._id, "partner.idempotencyKey": idempotencyKey }).lean();
  if (!existing) return null;
  if (String(existing.partner?.quoteId) !== String(quoteId)) {
    throw new MerchantError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different order. Use a new key for each order.");
  }
  return existing;
};

const respondWith = async (d, mode, { replay = false } = {}) => {
  const codes = mode === "live" ? await getHandoverCodes(d._id) : d.handover?.pickup?.code ? { pickup: d.handover.pickup, dropoff: d.handover.dropoff } : null;
  return {
    replay,
    delivery: deliveryView(d, mode, { codes: codes ? codesView(d._id, codes) : null }),
  };
};

/** POST /deliveries */
export const createOrder = async (partner, mode, body, { idempotencyKey, io } = {}) => {
  if (!idempotencyKey) throw new MerchantError(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (e.g. your order ID) so a retried request can't create two deliveries");
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new MerchantError(400, "IDEMPOTENCY_KEY_INVALID", "Idempotency-Key: 1-100 letters, digits, - _ : .");

  const input = readOrderBody(body);
  if (!Number.isFinite(input.item.value) || input.item.value < 0) throw new MerchantError(400, "VALIDATION_FAILED", "item.value must be 0 or more (naira)");

  const replay = await findReplay(partner, mode, idempotencyKey, input.quoteId);
  if (replay) return respondWith(replay, mode, { replay: true });

  const quote = await PartnerQuote.findOne({ _id: input.quoteId, partnerId: partner._id }).lean();
  if (!quote) throw new MerchantError(404, "QUOTE_NOT_FOUND", "Quote not found");
  if (quote.mode !== mode) throw new MerchantError(400, "QUOTE_MODE_MISMATCH", `This quote was made with your ${quote.mode} key; use the same key for the order`);
  if (quote.usedAt) throw new MerchantError(409, "QUOTE_ALREADY_USED", "This quote has already been used for an order", { deliveryId: quote.deliveryId ? String(quote.deliveryId) : null });
  if (new Date(quote.expiresAt) < new Date()) throw new MerchantError(410, "QUOTE_EXPIRED", "This quote has expired. Get a new quote.");

  // Live: Riderr must be paid (gateway split checked now, or billing allowed).
  const secured = mode === "live" ? await securePayment(partner, quote, body) : null;

  // Claim the quote so it can be used once. Released again if the order fails.
  const claimed = await PartnerQuote.findOneAndUpdate({ _id: quote._id, usedAt: null }, { $set: { usedAt: new Date() } }, { returnDocument: "after" });
  if (!claimed) {
    await releaseClaim(secured);
    const again = await findReplay(partner, mode, idempotencyKey, input.quoteId);
    if (again) return respondWith(again, mode, { replay: true });
    throw new MerchantError(409, "QUOTE_ALREADY_USED", "This quote has already been used for an order");
  }

  let delivery;
  try {
    delivery = mode === "live" ? await createLive(partner, quote, input, idempotencyKey, secured) : await createTest(partner, quote, input, idempotencyKey);
  } catch (e) {
    await releaseClaim(secured);
    await PartnerQuote.updateOne({ _id: quote._id, deliveryId: null }, { $set: { usedAt: null } });
    if (e?.code === 11000 && String(e.message).includes("idempotencyKey")) {
      const again = await findReplay(partner, mode, idempotencyKey, input.quoteId);
      if (again) return respondWith(again, mode, { replay: true });
    }
    throw e;
  }
  await PartnerQuote.updateOne({ _id: quote._id }, { $set: { deliveryId: delivery._id } });
  if (mode === "live") await attachClaim(secured, delivery);

  if (mode === "live") await afterLiveCreated(partner, delivery, input, io);
  return respondWith(delivery, mode);
};

const createLive = async (partner, quote, input, idempotencyKey, secured) => {
  const owner = await User.findById(partner.ownerUserId).select("_id name phone email").lean();
  if (!owner) throw new MerchantError(500, "MERCHANT_ACCOUNT_BROKEN", "This merchant account has no owner login. Contact Riderr.");
  const fee = quote.fare.totalFare;
  const now = new Date();
  const reference = `MRC-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  const session = await mongoose.startSession();
  let delivery;
  try {
    await session.withTransaction(async () => {
      [delivery] = await Delivery.create(
        [
          {
            referenceId: referenceFor("live"),
            source: "partner_api",
            partnerId: partner._id,
            partnerOrderRef: input.merchantOrderRef,
            // The merchant is the customer of record; its shopper is the recipient.
            customerId: owner._id,
            customerName: partner.businessName,
            customerPhone: quote.pickup?.phone || partner.contactPhone,
            companyId: null,
            pickup: {
              address: quote.pickup.address,
              lat: quote.pickup.lat,
              lng: quote.pickup.lng,
              name: quote.pickup.name || partner.businessName,
              phone: quote.pickup.phone || partner.contactPhone,
              instructions: input.pickupInstructions || quote.pickup.instructions || undefined,
            },
            dropoff: {
              address: quote.dropoff.address,
              lat: quote.dropoff.lat,
              lng: quote.dropoff.lng,
              name: input.recipient.name,
              phone: input.recipient.phone,
              instructions: input.dropoffInstructions || undefined,
            },
            recipientName: input.recipient.name,
            recipientPhone: input.recipient.phone,
            itemDetails: { type: quote.item?.type || "parcel", description: input.item.description || undefined, weight: quote.item?.weight || 1, value: input.item.value },
            fare: { baseFare: quote.fare.baseFare, distanceFare: quote.fare.distanceFare, totalFare: fee, currency: quote.fare.currency || "NGN" },
            estimatedDistanceKm: quote.distanceKm,
            estimatedDurationMin: quote.durationMin,
            // Paid for dispatch purposes: the merchant owes the fee instead.
            payment: { method: "merchant_billed", status: "paid", reference, paidAt: now },
            status: "created",
            handover: newHandoverCodes(),
            dispatch: { enabled: dispatchConfig().enabled },
            partner: { quoteId: quote._id, idempotencyKey, emitted: [], closed: false },
          },
        ],
        { session }
      );

      // Riders are paid from Payment records (and pickup needs one).
      await Payment.create(
        [
          {
            deliveryId: delivery._id,
            customerId: owner._id,
            amount: fee,
            currency: "NGN",
            gateway: "merchant",
            gatewayReference: reference,
            paystackReference: reference,
            status: "successful",
            paidAt: now,
            paymentMethod: "merchant_billed",
            paymentType: "escrow",
            ...splitAmount(fee, "delivery"),
            metadata: {
              kind: "merchant",
              partnerId: String(partner._id),
              billing: secured?.method === "split" ? "gateway_split" : "postpaid",
              ...(secured?.method === "split" ? { splitGateway: secured.claim.gateway, splitReference: secured.claim.paymentReference } : {}),
              merchantOrderRef: input.merchantOrderRef,
            },
            auditLog: [{ action: "merchant_order_created", timestamp: now, details: { partnerId: partner._id, quoteId: quote._id } }],
          },
        ],
        { session }
      );
    });
  } finally {
    await session.endSession();
  }
  return delivery.toObject();
};

const afterLiveCreated = async (partner, delivery, input, io) => {
  // The shopper gets the drop-off code to give the rider.
  if (smsDropoffCode()) {
    const codes = await getHandoverCodes(delivery._id);
    if (codes?.dropoff?.code) {
      const ref = input.merchantOrderRef ? ` ${input.merchantOrderRef}` : "";
      sendSms(
        input.recipient.phone,
        `${partner.businessName}: your order${ref} is coming with Riderr. Give the rider this code when it arrives: ${codes.dropoff.code}. Don't share it before then.`
      ).catch(() => {});
    }
  }

  await notifyAdmins(
    "New Delivery Request",
    `New merchant delivery #${delivery.referenceId} from ${partner.businessName}. Pickup: ${delivery.pickup?.address || "N/A"}. Fare: ${delivery.fare.totalFare.toLocaleString()}`,
    { type: "new_delivery", deliveryId: delivery._id, referenceId: delivery.referenceId, status: "created", partnerId: partner._id }
  );

  // Best-ranked riders nearby first, then wider waves (as for app deliveries).
  try {
    await startDispatch(await Delivery.findById(delivery._id), io);
  } catch (e) {
    // The dispatch job picks it up within 10 seconds anyway.
    console.error(`Dispatch of merchant order ${delivery.referenceId} failed:`, e.message);
  }
};

const createTest = async (partner, quote, input, idempotencyKey) => {
  const codes = newHandoverCodes();
  const d = await PartnerTestDelivery.create({
    partnerId: partner._id,
    referenceId: referenceFor("test"),
    partnerOrderRef: input.merchantOrderRef,
    customerName: partner.businessName,
    recipientName: input.recipient.name,
    recipientPhone: input.recipient.phone,
    pickup: {
      address: quote.pickup.address, lat: quote.pickup.lat, lng: quote.pickup.lng,
      name: quote.pickup.name || partner.businessName, phone: quote.pickup.phone || partner.contactPhone,
      instructions: input.pickupInstructions || quote.pickup.instructions || undefined,
    },
    dropoff: {
      address: quote.dropoff.address, lat: quote.dropoff.lat, lng: quote.dropoff.lng,
      name: input.recipient.name, phone: input.recipient.phone, instructions: input.dropoffInstructions || undefined,
    },
    itemDetails: { type: quote.item?.type || "parcel", description: input.item.description || undefined, weight: quote.item?.weight || 1, value: input.item.value },
    fare: { baseFare: quote.fare.baseFare, distanceFare: quote.fare.distanceFare, totalFare: quote.fare.totalFare, currency: quote.fare.currency || "NGN" },
    estimatedDistanceKm: quote.distanceKm,
    estimatedDurationMin: quote.durationMin,
    handover: { pickup: { code: codes.pickup.code }, dropoff: { code: codes.dropoff.code } },
    partner: { quoteId: quote._id, idempotencyKey, emitted: [], closed: false },
  });
  return d.toObject();
};

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const loadOwn = async (partner, mode, deliveryId, select) => {
  if (!isObjectId(String(deliveryId || ""))) throw new MerchantError(400, "INVALID_ID", "Invalid deliveryId");
  const q = modelFor(mode).findOne({ _id: deliveryId, partnerId: partner._id });
  if (select) q.select(select);
  const d = await q.lean();
  if (!d) throw new MerchantError(404, "DELIVERY_NOT_FOUND", `Delivery not found in ${mode} mode`);
  return d;
};

/** The rider's latest position, for live deliveries on the way. */
const riderLocationOf = async (d) => {
  if (!d.driverId || !["assigned", "picked_up", "rescue_requested"].includes(d.status)) return null;
  const driver = await Driver.findById(d.driverId).select("location currentLocation lat lng lastLocationUpdate").lean();
  const c = driver ? driverCoords(driver) : null;
  return c ? { ...c, updatedAt: driver.lastLocationUpdate || null } : null;
};

export const getOrder = async (partner, mode, deliveryId) => {
  const d = await loadOwn(partner, mode, deliveryId);
  return deliveryView(d, mode, { riderLocation: mode === "live" ? await riderLocationOf(d) : null });
};

/** Pickup and drop-off codes, e.g. for the merchant's packing staff. */
export const getOrderCodes = async (partner, mode, deliveryId) => {
  const d = await loadOwn(partner, mode, deliveryId, "+handover.pickup.code +handover.dropoff.code");
  if (mode === "test") return codesView(d._id, { pickup: d.handover.pickup, dropoff: d.handover.dropoff });
  const codes = await getHandoverCodes(d._id);
  if (!codes) throw new MerchantError(404, "NO_CODES", "This delivery has no handover codes");
  return {
    ...codesView(d._id, { pickup: { code: codes.pickup.code }, dropoff: { code: codes.dropoff.code } }),
    pickupVerified: codes.pickup.verified,
    dropoffVerified: codes.dropoff.verified,
  };
};

const INTERNAL_FOR = Object.entries(PUBLIC_STATUS).reduce((acc, [internal, pub]) => {
  (acc[pub] ||= []).push(internal);
  return acc;
}, {});

export const listOrders = async (partner, mode, query = {}) => {
  const { page, limit, skip } = pageParams(query, 100);
  const filter = { partnerId: partner._id };
  if (query.status) {
    const wanted = String(query.status).split(",").flatMap((s) => INTERNAL_FOR[s] || []);
    if (!wanted.length) throw new MerchantError(400, "VALIDATION_FAILED", `status must be one of: ${Object.keys(INTERNAL_FOR).join(", ")}`);
    filter.status = { $in: wanted };
  }
  if (query.merchantOrderRef) filter.partnerOrderRef = String(query.merchantOrderRef);
  if (query.from || query.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = new Date(query.from);
    if (query.to) filter.createdAt.$lte = new Date(query.to);
  }
  const Model = modelFor(mode);
  const [rows, total] = await Promise.all([
    Model.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Model.countDocuments(filter),
  ]);
  return { deliveries: rows.map((d) => deliveryView(d, mode)), pagination: pagination(total, page, limit) };
};

// ---------------------------------------------------------------------------
// Cancelling
// ---------------------------------------------------------------------------

/**
 * The merchant cancels. Same rule as customers in the app: free while Riderr
 * is still looking for a rider, 10% of the fee once a rider is assigned, 20%
 * once the item is picked up. The fee is added to what the merchant owes.
 */
export const cancelOrder = async (partner, mode, deliveryId, { reason } = {}) => {
  const why = optionalString(reason, "reason", 300) || "Cancelled by merchant";
  const d = await loadOwn(partner, mode, deliveryId);
  if (!CANCELLABLE.includes(d.status)) {
    throw new MerchantError(409, "CANNOT_CANCEL", `A delivery that is ${PUBLIC_STATUS[d.status] || d.status} can't be cancelled`, { status: PUBLIC_STATUS[d.status] || d.status });
  }
  const fee = cancellationFeeFor(d.status, d.fare?.totalFare);
  const now = new Date();
  const Model = modelFor(mode);
  const set = {
    status: "cancelled",
    cancelledAt: now,
    cancelledBy: { ...(mode === "live" ? { userId: partner.ownerUserId } : {}), role: "merchant", reason: why },
    "partner.cancellationFee": fee,
    updatedAt: now,
  };
  if (mode === "live") set["payment.status"] = "cancelled";

  // Only if nothing changed meanwhile (e.g. the rider just picked it up).
  const updated = await Model.findOneAndUpdate({ _id: d._id, status: d.status }, { $set: set }, { returnDocument: "after" }).lean();
  if (!updated) throw new MerchantError(409, "STATUS_CHANGED", "The delivery changed while you were cancelling. Get it again and retry.");

  if (mode === "live") {
    if (updated.driverId) {
      await Driver.updateOne({ _id: updated.driverId, currentDeliveryId: updated._id }, { $set: { currentDeliveryId: null, isAvailable: true } });
      const driver = await Driver.findById(updated.driverId).select("userId").lean();
      if (driver?.userId) {
        await sendNotification({
          userId: driver.userId,
          title: "Delivery Cancelled",
          message: `Delivery #${updated.referenceId} was cancelled by ${partner.businessName}. Reason: ${why}`,
          data: { type: "delivery_cancelled", deliveryId: updated._id, reason: why, cancelledBy: "merchant" },
        }).catch(() => {});
      }
    }
    await syncLiveDelivery(updated._id); // webhook + cancellation fee now
  } else {
    await syncTestDelivery(updated);
  }
  return deliveryView(updated, mode);
};

// ---------------------------------------------------------------------------
// Test mode: move a test delivery along, to try out webhooks
// ---------------------------------------------------------------------------

const TEST_RIDER = {
  name: "Test Rider",
  phone: "08000000000",
  vehicle: { type: "bike", make: "Test", model: "Bike", plateNumber: "TEST-001" },
};

const SIMULATIONS = {
  assigned: { from: ["created"] },
  rider_reassigned: { from: ["assigned"] },
  picked_up: { from: ["assigned"] },
  delayed: { from: ["picked_up"] },
  delivered: { from: ["picked_up", "rescue_requested"] },
  failed: { from: ["created", "assigned", "picked_up", "rescue_requested"] },
};

export const simulateTestOrder = async (partner, mode, deliveryId, { status } = {}) => {
  if (mode !== "test") throw new MerchantError(403, "TEST_MODE_ONLY", "Simulating is only for test deliveries: use your sk_test_ key");
  const step = SIMULATIONS[status];
  if (!step) throw new MerchantError(400, "VALIDATION_FAILED", `status must be one of: ${Object.keys(SIMULATIONS).join(", ")}`);
  const d = await loadOwn(partner, mode, deliveryId);
  if (!step.from.includes(d.status)) {
    throw new MerchantError(409, "INVALID_TRANSITION", `Can't go to ${status} from ${PUBLIC_STATUS[d.status] || d.status}`, {
      allowedFrom: step.from.map((s) => PUBLIC_STATUS[s]),
    });
  }
  const now = new Date();
  const update = { $set: { updatedAt: now } };
  if (status === "assigned") {
    const loc = { lat: d.pickup.lat + 0.01, lng: d.pickup.lng + 0.01, updatedAt: now };
    Object.assign(update.$set, { status: "assigned", driverId: new mongoose.Types.ObjectId(), driverDetails: { ...TEST_RIDER, currentLocation: loc }, assignedAt: now });
  } else if (status === "rider_reassigned") {
    Object.assign(update.$set, { status: "created", driverId: null, assignedAt: null });
    update.$unset = { driverDetails: 1 };
    update.$inc = { redispatchCount: 1 };
  } else if (status === "picked_up") {
    Object.assign(update.$set, { status: "picked_up", pickedUpAt: now });
  } else if (status === "delayed") {
    Object.assign(update.$set, { status: "rescue_requested" });
  } else if (status === "delivered") {
    Object.assign(update.$set, { status: "completed", deliveredAt: now, completedAt: now });
  } else if (status === "failed") {
    Object.assign(update.$set, { status: "failed" });
  }
  const updated = await PartnerTestDelivery.findOneAndUpdate({ _id: d._id, status: d.status }, update, { returnDocument: "after" }).lean();
  if (!updated) throw new MerchantError(409, "STATUS_CHANGED", "The delivery changed meanwhile. Try again.");
  await syncTestDelivery(updated);
  return deliveryView(updated, mode);
};
