// services/delivery/openRequests.service.js
// Delivery requests a rider can see and accept. Shared by the job lists and
// the hotspots map so they always agree.
//
// A request is open to a rider when it is:
//   - waiting for a rider (status "created", no rider, not a scheduled one on hold);
//   - paid (or an older cash booking);
//   - offered to this rider (dispatch waves) or open to everyone;
//   - within RIDER_REQUEST_RADIUS_KM (default 25 km) of the rider.
import Delivery from "../../models/delivery.models.js";
import { visibleToDriverFilter } from "../dispatch/dispatch.service.js";
import { notOnHold } from "./scheduled.service.js";
import { stackingContext } from "../rider/activeJob.service.js";
import { workBlock } from "../payments/commission.service.js";
import { distanceKm } from "../rider/common.js";
import { stopsPreview } from "./stops.service.js";

/** What a rider sees of a negotiation: the customer's price and their own offer only. */
const riderNegotiationView = (d, driverId) => {
  const n = d.negotiation;
  const mine = (n.offers || []).find((o) => String(o.driverId) === String(driverId));
  return {
    customerOffer: n.customerOffer,
    recommendedFare: n.recommendedFare,
    minOffer: n.minOffer,
    maxOffer: n.maxOffer,
    expiresAt: n.expiresAt,
    myOffer: mine ? { id: String(mine._id), type: mine.type, amount: mine.amount, status: mine.status === "pending" && new Date(mine.expiresAt) <= new Date() ? "expired" : mine.status, expiresAt: mine.expiresAt } : null,
  };
};

export const requestRadiusKm = () => Number(process.env.RIDER_REQUEST_RADIUS_KM || 25);

/** Radius from the query, capped at the configured maximum. */
export const radiusFromQuery = (value) => {
  const max = requestRadiusKm();
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : max;
};

/** Paid in the app, or an older cash booking. Unpaid bookings never reach riders. */
// Negotiated bookings are shown while riders make offers (payment comes after the customer picks one),
// and only until the customer's window ends: the expiry job may not have run yet, or may be running on a
// server with older code, and an expired request can no longer take offers (NEGOTIATION_CLOSED).
export const payableFilter = () => ({
  $or: [
    { "payment.status": "paid" },
    { "payment.method": "cash" },
    { "negotiation.enabled": true, "negotiation.status": "open", "negotiation.expiresAt": { $gt: new Date() } },
  ],
});
export const negotiationOpen = (d) => !!(d?.negotiation?.enabled && d.negotiation.status === "open" && new Date(d.negotiation.expiresAt) > new Date());
export const isPayable = (d) => d?.payment?.status === "paid" || d?.payment?.method === "cash" || negotiationOpen(d);

/** The Mongo query for requests open to this rider (location is checked after). */
export const openRequestsQuery = (driverId) => ({
  status: "created",
  ...notOnHold(),
  driverId: null, // matches missing too (re-dispatched deliveries)
  $and: [visibleToDriverFilter(driverId), payableFilter()],
  "rejectedByDrivers.driverId": { $ne: driverId },
});

/** Why this rider can't accept anything right now (null when they can). */
export const acceptBlock = (driver, stack) => {
  if (!driver.isKycCleared?.()) return { code: "KYC_REQUIRED", message: "Complete identity verification first" };
  const block = workBlock(driver);
  if (block) return { code: block.code, message: block.message };
  if (stack?.blocked) return { code: stack.blocked.code, message: `You can't take more jobs: ${stack.blocked.reason}` };
  if (!driver.isOnline) return { code: "NOT_ONLINE", message: "Go online to accept jobs" };
  return null;
};

/**
 * Open delivery requests near a point, nearest first, each marked with
 * whether this rider can accept it now.
 */
export const listOpenRequests = async (driver, { lat, lng, radiusKm, limit = 50, stack } = {}) => {
  const radius = radiusFromQuery(radiusKm);
  stack = stack || (await stackingContext(driver));
  const block = acceptBlock(driver, stack);

  const rows = await Delivery.find(openRequestsQuery(driver._id))
    .select("referenceId pickup dropoff stops itemDetails fare payment estimatedDistanceKm estimatedDurationMin createdAt dispatch customerId recipientName negotiation +negotiation.offers")
    .populate("customerId", "name rating avatarUrl")
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();

  const items = [];
  for (const d of rows) {
    if (d.pickup?.lat == null || d.pickup?.lng == null) continue;
    const km = distanceKm(lat, lng, d.pickup.lat, d.pickup.lng);
    if (km > radius) continue;
    // Riders already on a job only take pickups close to their current work.
    const problem = block ? null : stack.check("delivery", d.pickup);
    items.push({
      _id: d._id,
      deliveryId: d._id,
      referenceId: d.referenceId,
      pickup: { address: d.pickup.address, lat: d.pickup.lat, lng: d.pickup.lng },
      dropoff: { address: d.dropoff?.address, lat: d.dropoff?.lat, lng: d.dropoff?.lng },
      ...stopsPreview(d),
      item: { type: d.itemDetails?.type, description: d.itemDetails?.description, weight: d.itemDetails?.weight },
      fare: d.fare?.totalFare,
      currency: d.fare?.currency || "NGN",
      tripDistanceKm: d.estimatedDistanceKm || null,
      tripMinutes: d.estimatedDurationMin || null,
      distanceFromYouKm: Math.round(km * 10) / 10,
      pickupMinutes: Math.max(1, Math.ceil(km * 3)),
      customer: d.customerId ? { name: d.customerId.name, rating: d.customerId.rating } : null,
      createdAt: d.createdAt,
      canAccept: !block && !problem,
      cannotAcceptReason: block ? block.code : problem ? problem.code : null,
      ...(d.negotiation?.enabled
        ? {
            negotiable: true,
            negotiation: riderNegotiationView(d, driver._id),
            offer: { method: "POST", url: `/api/deliveries/${d._id}/offers`, body: { action: "accept | counter", amount: "for counter" } },
          }
        : { negotiable: false, accept: { method: "POST", url: `/api/deliveries/${d._id}/accept` } }),
    });
  }
  items.sort((a, b) => a.distanceFromYouKm - b.distanceFromYouKm);
  const list = items.slice(0, Number(limit) || 50);
  return { items: list, count: list.length, radiusKm: radius, canAccept: !block, blocked: block };
};
