// services/delivery/negotiation.service.js
// Negotiated delivery prices (customer app only; not the Merchant API).
//
//   1. The customer books with negotiate: true and, optionally, their own
//      price (offerAmount; default: the recommended fare from the fare engine).
//      Riders are sent the request at that price straight away, before
//      payment.
//   2. Each rider it was offered to can accept that price or counter with
//      their own. Offers expire after NEGOTIATION_OFFER_MINUTES (default 5).
//      Riders can also decline (POST /:id/reject, as for any request).
//   3. The customer compares the offers (price, rating, distance, arrival time)
//      and picks one. The chosen rider is held while the customer pays the
//      agreed price (the usual payment window). The other riders are told.
//   4. Once paid, the chosen rider is assigned at the agreed price and told to
//      go. Not paid in time: the booking is cancelled (jobs/autoExpireDeliveries.js)
//      and the rider is released.
//
// Limits: offers and counters between
//   max(city minimum fare, recommended x minRatio)  and  recommended x maxRatio
// (minRatio 0.7 and maxRatio 2 by default; per city on its rate card).
// A booking nobody is chosen for within NEGOTIATION_WINDOW_MINUTES (default 30)
// is cancelled.
import crypto from "crypto";
import mongoose from "mongoose";
import Delivery from "../../models/delivery.models.js";
import Driver from "../../models/riders.models.js";
import Payment from "../../models/payments.models.js";
import { sendNotification } from "../../utils/notification.js";
import { isOfferedTo, driverCoords, distanceKm } from "../dispatch/dispatch.service.js";
import { stackingContext } from "../rider/activeJob.service.js";
import { riderShare, customerPriceFor } from "../rider/riderMoney.js";
import { acceptBlock } from "./openRequests.service.js";

export const offerMinutes = () => Number(process.env.NEGOTIATION_OFFER_MINUTES || 5);
export const windowMinutes = () => Number(process.env.NEGOTIATION_WINDOW_MINUTES || 30);
const payWindowMinutes = () => Number(process.env.DELIVERY_PAYMENT_WINDOW_MINUTES || 15);
const MIN_RATIO = () => Number(process.env.NEGOTIATION_MIN_RATIO || 0.7);
const MAX_RATIO = () => Number(process.env.NEGOTIATION_MAX_RATIO || 2);
const LEGACY_MINIMUM = 300; // utils/fareCalculator.js, motorcycle

export class NegotiationError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

const naira = (n) => `₦${Number(n || 0).toLocaleString()}`;
const safeNotify = (payload) => sendNotification(payload).catch((e) => console.error("Negotiation notify failed:", e.message));
const emit = (io, userId, event, data) => {
  try {
    if (io && userId) io.to(`user_${userId}`).emit(event, data);
  } catch (e) {
    console.error("Negotiation emit failed:", e.message);
  }
};

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Offer limits for a priced delivery (from priceDelivery). The card's own
 * ratios apply when the delivery is priced on a city rate card.
 */
export const limitsFor = (priced) => {
  const recommendedFare = priced.fare.totalFare;
  const b = priced.fare.breakdown;
  const cityMinimum = b ? b.minimumFare : LEGACY_MINIMUM;
  const minRatio = priced.negotiation?.minRatio ?? MIN_RATIO();
  const maxRatio = priced.negotiation?.maxRatio ?? MAX_RATIO();
  const minOffer = Math.max(cityMinimum, Math.ceil(recommendedFare * minRatio));
  const maxOffer = Math.max(minOffer, Math.floor(recommendedFare * maxRatio));
  return { recommendedFare, cityMinimum, minOffer, maxOffer, currency: "NGN" };
};

/** A naira amount within the limits. */
export const readAmount = (value, limits, field = "offerAmount") => {
  const n = Number(value);
  if (value === null || value === "" || typeof value === "boolean" || !Number.isFinite(n)) {
    throw new NegotiationError(400, "VALIDATION_FAILED", `${field} must be an amount in naira`);
  }
  const amount = Math.round(n);
  if (amount < limits.minOffer) {
    throw new NegotiationError(400, "OFFER_TOO_LOW", `The lowest price you can offer for this delivery is ${naira(limits.minOffer)}`, { minOffer: limits.minOffer, maxOffer: limits.maxOffer, recommendedFare: limits.recommendedFare });
  }
  if (amount > limits.maxOffer) {
    throw new NegotiationError(400, "OFFER_TOO_HIGH", `The highest price for this delivery is ${naira(limits.maxOffer)}`, { minOffer: limits.minOffer, maxOffer: limits.maxOffer, recommendedFare: limits.recommendedFare });
  }
  return amount;
};

/** The negotiation fields for a new booking. */
export const newNegotiation = (limits, customerOffer) => ({
  enabled: true,
  status: "open",
  recommendedFare: limits.recommendedFare,
  customerOffer,
  minOffer: limits.minOffer,
  maxOffer: limits.maxOffer,
  expiresAt: new Date(Date.now() + windowMinutes() * 60 * 1000),
  offers: [],
});

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const isLive = (o, now = new Date()) => o.status === "pending" && new Date(o.expiresAt) > now;

/** What riders see about the negotiation (never other riders' prices). */
export const riderNegotiationView = (d, driverId) => {
  const n = d.negotiation;
  if (!n?.enabled) return null;
  const mine = (n.offers || []).find((o) => String(o.driverId) === String(driverId));
  return {
    status: n.status,
    customerOffer: n.customerOffer,
    recommendedFare: n.recommendedFare,
    minOffer: n.minOffer,
    maxOffer: n.maxOffer,
    expiresAt: n.expiresAt,
    myOffer: mine ? offerView(mine, { forRider: true }) : null,
  };
};

const offerView = (o, { forRider = false } = {}) => ({
  id: String(o._id),
  type: o.type,
  amount: o.amount,
  status: o.status === "pending" && new Date(o.expiresAt) <= new Date() ? "expired" : o.status,
  expiresAt: o.expiresAt,
  createdAt: o.createdAt,
  ...(forRider ? {} : { driverId: String(o.driverId) }),
});

/** The customer's view: live offers with each rider's details. */
export const customerNegotiationView = async (d) => {
  const n = d.negotiation;
  const now = new Date();
  const live = (n.offers || []).filter((o) => isLive(o, now));
  const drivers = await Driver.find({ _id: { $in: live.map((o) => o.driverId) } })
    .select("userId vehicleType vehicleColor plateNumber rating stats currentLocation location lat lng")
    .populate("userId", "name avatarUrl phone")
    .lean();
  const byId = new Map(drivers.map((x) => [String(x._id), x]));
  const offers = live
    .map((o) => {
      const dr = byId.get(String(o.driverId));
      const c = dr ? driverCoords(dr) : null;
      const km = c ? Math.round(distanceKm(c.lat, c.lng, d.pickup.lat, d.pickup.lng) * 10) / 10 : null;
      return {
        ...offerView(o),
        differenceFromYourOffer: o.amount - n.customerOffer,
        rider: dr
          ? {
              name: dr.userId?.name || "Rider",
              avatarUrl: dr.userId?.avatarUrl || null,
              rating: dr.rating?.average ?? null,
              totalRatings: dr.rating?.totalRatings ?? 0,
              completedTrips: dr.stats?.completedTrips ?? 0,
              vehicle: { type: dr.vehicleType || "bike", color: dr.vehicleColor || null, plateNumber: dr.plateNumber || null },
              distanceToPickupKm: km,
              etaMinutes: km === null ? null : Math.max(1, Math.round(km * 3)),
            }
          : null,
      };
    })
    .sort((a, b) => a.amount - b.amount || (b.rider?.rating ?? 0) - (a.rider?.rating ?? 0));
  return {
    deliveryId: String(d._id),
    referenceId: d.referenceId,
    status: n.status,
    recommendedFare: n.recommendedFare,
    customerOffer: n.customerOffer,
    minOffer: n.minOffer,
    maxOffer: n.maxOffer,
    agreedFare: n.agreedFare ?? null,
    selectedOfferId: n.selectedOfferId ? String(n.selectedOfferId) : null,
    expiresAt: n.expiresAt,
    paymentDueBy: n.status === "awaiting_payment" ? d.paymentExpiresAt : null,
    offers,
  };
};

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

const loadForCustomer = async (customer, deliveryId) => {
  const d = await Delivery.findOne({ _id: deliveryId, customerId: customer._id }).select(OFFERS);
  if (!d) throw new NegotiationError(404, "DELIVERY_NOT_FOUND", "Delivery not found");
  if (!d.negotiation?.enabled) throw new NegotiationError(400, "NOT_NEGOTIATED", "This delivery wasn't booked with price negotiation");
  return d;
};

const loadDriver = async (user) => {
  const driver = await Driver.findOne({ userId: user._id }).populate("userId", "name phone avatarUrl rating");
  if (!driver) throw new NegotiationError(404, "DRIVER_NOT_FOUND", "Your rider profile wasn't found. Please contact support");
  return driver;
};

const OFFERS = "+negotiation.offers";

const openNegotiationFilter = (deliveryId) => ({ _id: deliveryId, status: "created", driverId: null, "negotiation.enabled": true, "negotiation.status": "open" });

// ---------------------------------------------------------------------------
// Rider
// ---------------------------------------------------------------------------

/** POST /:deliveryId/offers { action: "accept" | "counter", amount? } */
export const makeOffer = async (user, deliveryId, body = {}, io) => {
  const action = body.action;
  if (!["accept", "counter"].includes(action)) throw new NegotiationError(400, "VALIDATION_FAILED", 'action must be "accept" or "counter"');
  const driver = await loadDriver(user);
  const d = await Delivery.findById(deliveryId);
  if (!d) throw new NegotiationError(404, "DELIVERY_NOT_FOUND", "This delivery request no longer exists");
  if (!d.negotiation?.enabled) throw new NegotiationError(400, "NOT_NEGOTIATED", "This request has a fixed price: accept it with POST /api/deliveries/:id/accept");
  if (d.status !== "created" || d.driverId || d.negotiation.status !== "open") {
    throw new NegotiationError(409, "NEGOTIATION_CLOSED", "The customer has already chosen a rider, or the request has ended");
  }
  if (new Date(d.negotiation.expiresAt) <= new Date()) throw new NegotiationError(409, "NEGOTIATION_CLOSED", "This request has expired");
  if (!isOfferedTo(d, driver._id)) {
    throw new NegotiationError(403, "NOT_OFFERED_YET", "This request was offered to other riders first. It will open to you if they don't take it.");
  }
  if ((d.rejectedByDrivers || []).some((r) => String(r.driverId) === String(driver._id))) {
    throw new NegotiationError(409, "ALREADY_DECLINED", "You declined this request");
  }
  const stack = await stackingContext(driver);
  const block = acceptBlock(driver, stack) || stack.check("delivery", d.pickup);
  if (block) throw new NegotiationError(409, block.code, block.message || `You can't take this job: ${block.reason}`);

  // Riders work in what they receive (services/rider/riderMoney.js): a counter
  // is the rider's share, and the customer is shown the matching price.
  let amount = d.negotiation.customerOffer;
  if (action === "counter") {
    const n = d.negotiation;
    const share = readAmount(body.amount, { minOffer: riderShare(n.minOffer), maxOffer: riderShare(n.maxOffer), recommendedFare: riderShare(n.recommendedFare) }, "amount");
    if (share === riderShare(n.customerOffer)) {
      throw new NegotiationError(400, "VALIDATION_FAILED", "That's the customer's price: use action \"accept\" instead");
    }
    amount = Math.min(n.maxOffer, Math.max(n.minOffer, customerPriceFor(share)));
  }
  const now = new Date();
  const offer = {
    _id: new mongoose.Types.ObjectId(),
    driverId: driver._id,
    driverUserId: user._id,
    type: action,
    amount,
    status: "pending",
    createdAt: now,
    expiresAt: new Date(now.getTime() + offerMinutes() * 60 * 1000),
  };
  // One offer per rider: a new one replaces their earlier one.
  await Delivery.updateOne(openNegotiationFilter(d._id), { $pull: { "negotiation.offers": { driverId: driver._id } } });
  const updated = await Delivery.findOneAndUpdate(openNegotiationFilter(d._id), { $push: { "negotiation.offers": offer } }, { new: true }).select(OFFERS);
  if (!updated) throw new NegotiationError(409, "NEGOTIATION_CLOSED", "The customer has already chosen a rider");

  const riderName = driver.userId?.name || "A rider";
  const text = action === "accept"
    ? `${riderName} accepted your price of ${naira(amount)}.`
    : `${riderName} offered to deliver for ${naira(amount)} (you offered ${naira(d.negotiation.customerOffer)}).`;
  await safeNotify({ userId: d.customerId, type: "delivery", subType: "rider_offer", title: "New rider offer", message: `${text} Choose a rider in the app.`, data: { type: "rider_offer", deliveryId: d._id, offerId: offer._id, amount } });
  emit(io, d.customerId, "delivery:offer", { deliveryId: String(d._id), offer: offerView(offer), riderName });
  return { offer: offerView(offer, { forRider: true }), negotiation: riderNegotiationView(updated, driver._id) };
};

/** DELETE /:deliveryId/offers/mine */
export const withdrawOffer = async (user, deliveryId, io) => {
  const driver = await loadDriver(user);
  const r = await Delivery.findOneAndUpdate(
    { ...openNegotiationFilter(deliveryId), "negotiation.offers": { $elemMatch: { driverId: driver._id, status: "pending" } } },
    { $set: { "negotiation.offers.$.status": "withdrawn" } },
    { new: true }
  );
  if (!r) throw new NegotiationError(404, "OFFER_NOT_FOUND", "You have no open offer on this request");
  emit(io, r.customerId, "delivery:offer_withdrawn", { deliveryId: String(r._id), driverId: String(driver._id) });
  return { withdrawn: true };
};

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------

/** GET /:deliveryId/offers */
export const getOffers = async (customer, deliveryId) => customerNegotiationView(await loadForCustomer(customer, deliveryId));

/** PATCH /:deliveryId/negotiation { offerAmount }: the customer changes their price. */
export const changeCustomerOffer = async (customer, deliveryId, body = {}, io) => {
  const d = await loadForCustomer(customer, deliveryId);
  if (d.status !== "created" || d.negotiation.status !== "open") throw new NegotiationError(409, "NEGOTIATION_CLOSED", "You've already chosen a rider, or the request has ended");
  const amount = readAmount(body.offerAmount, { minOffer: d.negotiation.minOffer, maxOffer: d.negotiation.maxOffer, recommendedFare: d.negotiation.recommendedFare });
  const updated = await Delivery.findOneAndUpdate(openNegotiationFilter(d._id), { $set: { "negotiation.customerOffer": amount, "fare.totalFare": amount } }, { new: true }).select(OFFERS);
  if (!updated) throw new NegotiationError(409, "NEGOTIATION_CLOSED", "You've already chosen a rider");
  for (const id of updated.dispatch?.notifiedDriverIds || []) {
    const dr = await Driver.findById(id).select("userId").lean();
    emit(io, dr?.userId, "delivery:price_updated", { deliveryId: String(d._id), customerOffer: riderShare(amount), youReceive: riderShare(amount) });
  }
  return customerNegotiationView(updated);
};

/**
 * POST /:deliveryId/offers/:offerId/select: the customer picks a rider. The
 * price is agreed and the rider is held while the customer pays.
 */
export const selectOffer = async (customer, deliveryId, offerId, io) => {
  const d = await loadForCustomer(customer, deliveryId);
  if (d.status !== "created" || d.driverId || d.negotiation.status !== "open") {
    throw new NegotiationError(409, "NEGOTIATION_CLOSED", "You've already chosen a rider, or the request has ended");
  }
  const offer = (d.negotiation.offers || []).find((o) => String(o._id) === String(offerId));
  if (!offer) throw new NegotiationError(404, "OFFER_NOT_FOUND", "Offer not found");
  if (offer.status !== "pending") throw new NegotiationError(409, "OFFER_UNAVAILABLE", "This rider withdrew their offer. Choose another.");
  if (new Date(offer.expiresAt) <= new Date()) throw new NegotiationError(409, "OFFER_EXPIRED", "This offer has expired. Choose another, or wait for new offers.");

  // The rider must still be able to take it.
  const driver = await Driver.findById(offer.driverId).populate("userId", "name phone avatarUrl rating");
  const stack = driver ? await stackingContext(driver) : null;
  const block = !driver ? { code: "RIDER_UNAVAILABLE" } : acceptBlock(driver, stack) || stack.check("delivery", d.pickup);
  if (block) {
    await Delivery.updateOne({ _id: d._id, "negotiation.offers._id": offer._id }, { $set: { "negotiation.offers.$.status": "withdrawn" } });
    throw new NegotiationError(409, "RIDER_UNAVAILABLE", "This rider can't take the job any more. Choose another.");
  }

  const now = new Date();
  const amount = offer.amount;
  const payBy = new Date(now.getTime() + payWindowMinutes() * 60 * 1000);
  const updated = await Delivery.findOneAndUpdate(
    openNegotiationFilter(d._id),
    {
      $set: {
        "negotiation.status": "awaiting_payment",
        "negotiation.selectedOfferId": offer._id,
        "negotiation.selectedDriverId": offer.driverId,
        "negotiation.agreedFare": amount,
        "negotiation.selectedAt": now,
        "fare.totalFare": amount,
        "negotiation.offers.$[chosen].status": "selected",
        "negotiation.offers.$[other].status": "declined",
        paymentExpiresAt: payBy,
        // No more riders while the customer pays.
        "dispatch.nextWaveAt": null,
      },
    },
    {
      new: true,
      arrayFilters: [{ "chosen._id": offer._id }, { "other._id": { $ne: offer._id }, "other.status": "pending" }],
    }
  ).select(OFFERS);
  if (!updated) throw new NegotiationError(409, "NEGOTIATION_CLOSED", "You've already chosen a rider");

  // The payment for the agreed price (replaces any earlier unpaid one).
  const PLATFORM_FEE_PCT = parseFloat(process.env.PLATFORM_FEE_PERCENTAGE) || 10;
  const platformFee = Math.round((amount * PLATFORM_FEE_PCT) / 100);
  const reference = `RIDERR-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const payment = await Payment.create({
    deliveryId: d._id,
    customerId: customer._id,
    amount,
    currency: "NGN",
    gateway: "flutterwave",
    gatewayReference: reference,
    paystackReference: reference,
    status: "pending",
    paymentMethod: updated.payment?.method === "transfer" ? "bank_transfer" : updated.payment?.method === "card" ? "card" : "checkout",
    companyAmount: amount - platformFee,
    platformFee,
    paymentType: "escrow",
    metadata: { customerEmail: customer.email, customerName: customer.name, platform: "in-app", negotiated: true, offerId: String(offer._id), recommendedFare: updated.negotiation.recommendedFare },
  });
  await Delivery.updateOne({ _id: d._id }, { $set: { "payment.reference": reference } });

  // Tell the chosen rider, and the others.
  const riderName = driver.userId?.name || "your rider";
  await safeNotify({ userId: offer.driverUserId, type: "delivery", subType: "offer_selected", title: "Your offer was chosen", message: `The customer chose you. You'll receive ${naira(riderShare(amount))}. Wait for their payment: we'll tell you when to go.`, data: { type: "offer_selected", deliveryId: d._id, youReceive: riderShare(amount) } });
  emit(io, offer.driverUserId, "delivery:offer_selected", { deliveryId: String(d._id), amount: riderShare(amount), youReceive: riderShare(amount), paymentDueBy: payBy });
  for (const o of d.negotiation.offers) {
    if (String(o._id) === String(offer._id) || o.status !== "pending") continue;
    emit(io, o.driverUserId, "delivery:offer_declined", { deliveryId: String(d._id) });
    await safeNotify({ userId: o.driverUserId, type: "delivery", subType: "offer_declined", title: "Offer not chosen", message: `The customer chose another rider for delivery ${d.referenceId}.`, data: { type: "offer_declined", deliveryId: d._id } });
  }

  return {
    negotiation: await customerNegotiationView(updated),
    rider: { name: riderName },
    agreedFare: amount,
    nextAction: "open_checkout",
    payment: {
      paymentId: payment._id,
      reference,
      amount,
      amountFormatted: amount.toLocaleString(),
      paymentMethod: updated.payment?.method,
      payBy,
      checkout: { endpoint: "POST /api/payments/checkout", body: { deliveryId: d._id } },
    },
  };
};

// ---------------------------------------------------------------------------
// After payment
// ---------------------------------------------------------------------------

/**
 * Paid: assign the chosen rider at the agreed price. Safe to call more than
 * once (payment confirmation and the dispatch job both call it).
 */
export const assignAfterPayment = async (deliveryId, io) => {
  const d = await Delivery.findOne({
    _id: deliveryId,
    status: "created",
    driverId: null,
    "payment.status": "paid",
    "negotiation.enabled": true,
    "negotiation.status": "awaiting_payment",
  });
  if (!d) return null;
  const driver = await Driver.findById(d.negotiation.selectedDriverId)
    .populate("userId", "name phone avatarUrl rating")
    .populate("companyId", "name logo contactPhone address email rating");
  if (!driver) return null;

  const c = driverCoords(driver);
  const toPickupKm = c ? distanceKm(c.lat, c.lng, d.pickup.lat, d.pickup.lng) : 5;
  const now = new Date();
  const driverDetails = {
    driverId: driver._id,
    userId: driver.userId?._id,
    name: driver.userId?.name || "Driver",
    phone: driver.userId?.phone || "",
    avatarUrl: driver.userId?.avatarUrl,
    rating: driver.rating?.average || 0,
    vehicle: { type: driver.vehicleType || "bike", make: driver.vehicleMake || "", model: driver.vehicleModel || "", plateNumber: driver.plateNumber || "" },
    ...(c ? { currentLocation: { lat: c.lat, lng: c.lng, updatedAt: driver.currentLocation?.updatedAt || now } } : {}),
  };
  const company = driver.companyId && driver.companyId._id ? driver.companyId : null;
  const companyDetails = company
    ? { companyId: company._id, name: company.name || "Company", logo: company.logo, contactPhone: company.contactPhone || "", address: company.address || "", email: company.email || "", rating: company.rating || 0 }
    : null;

  const assigned = await Delivery.findOneAndUpdate(
    { _id: d._id, status: "created", driverId: null, "negotiation.status": "awaiting_payment" },
    {
      $set: {
        driverId: driver._id,
        companyId: companyDetails?.companyId || null,
        status: "assigned",
        assignedAt: now,
        estimatedPickupTime: new Date(now.getTime() + toPickupKm * 3 * 60000),
        driverDetails,
        ...(companyDetails ? { companyDetails } : {}),
        "negotiation.status": "agreed",
      },
    },
    { new: true }
  );
  if (!assigned) return null;

  await Driver.updateOne(
    { _id: driver._id },
    { $set: { currentDeliveryId: assigned._id, isAvailable: false }, $inc: { totalRequests: 1, acceptedRequests: 1 } }
  );
  await Payment.updateOne(
    { deliveryId: assigned._id, status: "successful", purpose: { $ne: "commission" } },
    { $set: { driverId: driver._id, companyId: company?._id || null, "metadata.driverAssignedAt": now } }
  );

  const amount = assigned.fare.totalFare;
  await safeNotify({ userId: driver.userId?._id, type: "delivery", subType: "delivery_accepted", title: "Payment received: go to pickup", message: `The customer has paid for delivery ${assigned.referenceId}. You'll receive ${naira(riderShare(amount))}. Head to the pickup location.`, data: { type: "delivery_accepted", deliveryId: assigned._id, youReceive: riderShare(amount) } });
  emit(io, driver.userId?._id, "delivery:assigned", { deliveryId: String(assigned._id), amount: riderShare(amount), youReceive: riderShare(amount) });
  await safeNotify({ userId: assigned.customerId, type: "delivery", subType: "driver_assigned", title: "Rider on the way", message: `${driverDetails.name} is heading to the pickup. Agreed price: ${naira(amount)}.`, data: { type: "driver_assigned", deliveryId: assigned._id, driverId: driver._id } });
  emit(io, assigned.customerId, "delivery:assigned", { deliveryId: String(assigned._id), driver: driverDetails });
  return assigned;
};

/** Paid negotiated deliveries still waiting for their rider (fallback for the payment hook). */
export const assignPaidNegotiations = async (io) => {
  const waiting = await Delivery.find({ status: "created", driverId: null, "payment.status": "paid", "negotiation.status": "awaiting_payment" }).select("_id").limit(50).lean();
  let n = 0;
  for (const w of waiting) if (await assignAfterPayment(w._id, io)) n++;
  return n;
};

// ---------------------------------------------------------------------------
// Expiry (jobs/autoExpireDeliveries.js, every minute)
// ---------------------------------------------------------------------------

/**
 * - Open negotiations nobody was chosen for in time: cancelled.
 * - Chosen but not paid in time (the unpaid-payment job cancels those):
 *   the held rider is released and told.
 */
export const expireNegotiations = async () => {
  const now = new Date();
  let cancelled = 0;
  const stale = await Delivery.find({ status: "created", driverId: null, "negotiation.status": "open", "negotiation.expiresAt": { $lte: now } }).select("_id").limit(100).lean();
  for (const s of stale) {
    const d = await Delivery.findOneAndUpdate(
      { _id: s._id, status: "created", driverId: null, "negotiation.status": "open" },
      { $set: { status: "cancelled", cancelledAt: now, "negotiation.status": "expired", cancelledBy: { role: "system", reason: "No rider was chosen in time" } } },
      { new: true }
    );
    if (!d) continue;
    cancelled++;
    await safeNotify({ userId: d.customerId, type: "delivery", subType: "delivery_auto_cancelled", title: "Request expired", message: `No rider was chosen for delivery ${d.referenceId} in time. Book again whenever you're ready.`, data: { type: "negotiation_expired", deliveryId: d._id } });
  }

  let released = 0;
  const lapsed = await Delivery.find({ status: "cancelled", "negotiation.status": "awaiting_payment" }).select(OFFERS).limit(100);
  for (const d of lapsed) {
    const r = await Delivery.updateOne({ _id: d._id, "negotiation.status": "awaiting_payment" }, { $set: { "negotiation.status": "expired" } });
    if (!r.modifiedCount) continue;
    released++;
    const offer = (d.negotiation.offers || []).find((o) => String(o._id) === String(d.negotiation.selectedOfferId));
    if (offer) await safeNotify({ userId: offer.driverUserId, type: "delivery", subType: "offer_cancelled", title: "Booking cancelled", message: `The customer didn't complete payment for delivery ${d.referenceId}. You're free to take other jobs.`, data: { type: "negotiation_payment_lapsed", deliveryId: d._id } });
  }
  return { cancelled, released };
};

