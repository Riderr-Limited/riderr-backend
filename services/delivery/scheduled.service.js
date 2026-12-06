// services/delivery/scheduled.service.js
// Scheduled deliveries and the rider marketplace.
//
//   1. The customer books with scheduledFor (SCHEDULE_MIN_LEAD_MINUTES to
//      SCHEDULE_MAX_DAYS ahead) and pays straight away.
//   2. Paid, scheduled deliveries are "on hold" (schedule.hold) and listed in
//      the marketplace for riders in the area. They don't go out to riders
//      the normal way yet.
//   3. A rider claims one (POST /deliveries/:id/claim). The customer is told.
//      A claim doesn't take one of the rider's job slots until it's due.
//   4. SCHEDULE_RELEASE_MINUTES before the pickup time (default 30) the job
//      runs releaseDueScheduled: a claimed delivery is assigned to its rider;
//      an unclaimed one goes out to riders normally (waves). If the rider who
//      claimed it can't take it then, it goes out normally and they're told.
import mongoose from "mongoose";
import Delivery from "../../models/delivery.models.js";
import Driver from "../../models/riders.models.js";
import Payment from "../../models/payments.models.js";
import { sendNotification } from "../../utils/notification.js";
import { distanceKm } from "../rider/common.js";
import { workBlock } from "../payments/commission.service.js";
import { getActiveJobs, jobCapacityProblem } from "../rider/activeJob.service.js";

export const scheduleConfig = () => ({
  minLeadMinutes: Number(process.env.SCHEDULE_MIN_LEAD_MINUTES || 30),
  maxDays: Number(process.env.SCHEDULE_MAX_DAYS || 7),
  releaseMinutes: Number(process.env.SCHEDULE_RELEASE_MINUTES || 30),
  maxClaimsPerRider: Number(process.env.SCHEDULE_MAX_CLAIMS_PER_RIDER || 5),
  marketplaceRadiusKm: Number(process.env.SCHEDULE_MARKETPLACE_RADIUS_KM || 15),
});

export class ScheduleError extends Error {
  constructor(message, statusCode = 400, code) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Validate scheduledFor from a booking; returns the schedule fields or null. */
export const scheduleFromBooking = (scheduledFor) => {
  if (scheduledFor === undefined || scheduledFor === null || scheduledFor === "") return null;
  const at = new Date(scheduledFor);
  const cfg = scheduleConfig();
  if (isNaN(at)) throw new ScheduleError("scheduledFor must be a date and time", 400, "INVALID_SCHEDULE_TIME");
  const minutesAhead = (at - Date.now()) / 60000;
  if (minutesAhead < cfg.minLeadMinutes) {
    throw new ScheduleError(`Schedule at least ${cfg.minLeadMinutes} minutes ahead, or book now`, 400, "INVALID_SCHEDULE_TIME");
  }
  if (minutesAhead > cfg.maxDays * 24 * 60) {
    throw new ScheduleError(`You can schedule up to ${cfg.maxDays} days ahead`, 400, "INVALID_SCHEDULE_TIME");
  }
  return {
    scheduledFor: at,
    releaseAt: new Date(at.getTime() - cfg.releaseMinutes * 60000),
    hold: true,
  };
};

/** Query part: deliveries waiting for their scheduled time are not live jobs. */
export const notOnHold = () => ({ "schedule.hold": { $ne: true } });

const marketplaceView = (d, here) => ({
  deliveryId: d._id,
  referenceId: d.referenceId,
  scheduledFor: d.schedule.scheduledFor,
  pickup: { address: d.pickup?.address, lat: d.pickup?.lat, lng: d.pickup?.lng },
  dropoff: { address: d.dropoff?.address, lat: d.dropoff?.lat, lng: d.dropoff?.lng },
  item: { type: d.itemDetails?.type, description: d.itemDetails?.description, weight: d.itemDetails?.weight },
  fare: d.fare?.totalFare,
  estimatedDistanceKm: d.estimatedDistanceKm,
  distanceFromYouKm: here ? Math.round(distanceKm(here.lat, here.lng, d.pickup.lat, d.pickup.lng) * 10) / 10 : null,
  claimed: !!d.schedule.claimedBy,
});

/** Marketplace: paid scheduled deliveries in the rider's area, not yet claimed. */
export const listMarketplace = async (driver, { lat, lng, radiusKm } = {}) => {
  const here = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
    ? { lat: Number(lat), lng: Number(lng) }
    : driver.currentLocation?.lat ? { lat: driver.currentLocation.lat, lng: driver.currentLocation.lng } : null;
  if (!here) throw new ScheduleError("Send your location as lat and lng", 400, "LOCATION_REQUIRED");
  const radius = Math.min(50, Math.max(1, Number(radiusKm) || scheduleConfig().marketplaceRadiusKm));
  const rows = await Delivery.find({
    status: "created",
    "schedule.hold": true,
    "schedule.claimedBy": null,
    "payment.status": "paid",
    "schedule.scheduledFor": { $gt: new Date() },
    "rejectedByDrivers.driverId": { $ne: driver._id },
  })
    .select("referenceId schedule pickup dropoff itemDetails fare estimatedDistanceKm")
    .sort({ "schedule.scheduledFor": 1 })
    .limit(300)
    .lean();
  const items = rows
    .filter((d) => d.pickup?.lat != null && distanceKm(here.lat, here.lng, d.pickup.lat, d.pickup.lng) <= radius)
    .map((d) => marketplaceView(d, here));
  return { items, radiusKm: radius, count: items.length };
};

/** The rider's claimed upcoming scheduled deliveries. */
export const listMyScheduled = async (driver) => {
  const rows = await Delivery.find({ "schedule.claimedBy": driver._id, "schedule.hold": true, status: "created" })
    .select("referenceId schedule pickup dropoff itemDetails fare estimatedDistanceKm")
    .sort({ "schedule.scheduledFor": 1 })
    .lean();
  return { items: rows.map((d) => ({ ...marketplaceView(d), releaseAt: d.schedule.releaseAt })) };
};

const ensureCanWork = (driver) => {
  if (!driver.isKycCleared()) throw new ScheduleError("Complete identity verification first", 403, "KYC_REQUIRED");
  const block = workBlock(driver);
  if (block) throw Object.assign(new ScheduleError(block.message, 403, block.code), { body: block });
  if (driver.isSuspended || driver.approvalStatus === "rejected") throw new ScheduleError("Your account can't take jobs", 403, "ACCOUNT_BLOCKED");
};

/** A rider claims a marketplace delivery for its scheduled time. */
export const claimScheduled = async (driver, deliveryId) => {
  ensureCanWork(driver);
  const cfg = scheduleConfig();
  const mine = await Delivery.countDocuments({ "schedule.claimedBy": driver._id, "schedule.hold": true, status: "created" });
  if (mine >= cfg.maxClaimsPerRider) {
    throw new ScheduleError(`You already have ${mine} scheduled deliveries booked (the most is ${cfg.maxClaimsPerRider})`, 409, "CLAIM_LIMIT_REACHED");
  }
  const claimed = await Delivery.findOneAndUpdate(
    {
      _id: deliveryId,
      status: "created",
      "schedule.hold": true,
      "schedule.claimedBy": null,
      "payment.status": "paid",
      "schedule.releaseAt": { $gt: new Date() },
    },
    { $set: { "schedule.claimedBy": driver._id, "schedule.claimedAt": new Date() } },
    { new: true }
  );
  if (!claimed) {
    const d = await Delivery.findById(deliveryId).select("schedule status").lean();
    if (!d?.schedule?.scheduledFor) throw new ScheduleError("This isn't a scheduled delivery", 400, "NOT_SCHEDULED");
    if (d.schedule.claimedBy) throw new ScheduleError("Another rider already booked this delivery", 409, "ALREADY_CLAIMED");
    throw new ScheduleError("This delivery can no longer be booked", 400, "NOT_CLAIMABLE");
  }
  const user = await Driver.findById(driver._id).populate("userId", "name").lean();
  await sendNotification({
    userId: claimed.customerId,
    type: "delivery",
    title: "Rider booked",
    message: `${user?.userId?.name || "A rider"} will pick up your scheduled delivery ${claimed.referenceId} at ${claimed.schedule.scheduledFor.toISOString()}.`,
    data: { type: "scheduled_claimed", deliveryId: claimed._id },
  }).catch(() => {});
  return { deliveryId: claimed._id, scheduledFor: claimed.schedule.scheduledFor, releaseAt: claimed.schedule.releaseAt };
};

/** The rider gives a claimed delivery back before it's released. */
export const unclaimScheduled = async (driver, deliveryId, reason) => {
  const d = await Delivery.findOneAndUpdate(
    { _id: deliveryId, "schedule.claimedBy": driver._id, "schedule.hold": true, status: "created" },
    {
      $set: { "schedule.claimedBy": null, "schedule.claimedAt": null },
      $push: { "schedule.unclaims": { driverId: driver._id, at: new Date(), reason: reason ? String(reason).slice(0, 200) : undefined } },
    },
    { new: true }
  );
  if (!d) throw new ScheduleError("You don't have this delivery booked", 404, "NOT_CLAIMED");
  await sendNotification({
    userId: d.customerId,
    type: "delivery",
    title: "Finding another rider",
    message: `The rider booked for ${d.referenceId} had to drop it. We'll find you another rider before the pickup time.`,
    data: { type: "scheduled_unclaimed", deliveryId: d._id },
  }).catch(() => {});
  return { deliveryId: d._id, released: true };
};

/**
 * Background job: release scheduled deliveries that are due. Returns
 * { assigned, dispatched }. `startDispatch` is passed in to avoid an import cycle.
 */
export const releaseDueScheduled = async ({ startDispatch, io, now = new Date() } = {}) => {
  const due = await Delivery.find({ status: "created", "schedule.hold": true, "schedule.releaseAt": { $lte: now } }).limit(100);
  let assigned = 0;
  let dispatched = 0;
  for (const d of due) {
    // Not paid by now: leave it to the unpaid-booking expiry.
    if (d.payment?.status !== "paid") continue;
    let rider = d.schedule.claimedBy ? await Driver.findById(d.schedule.claimedBy).populate("userId", "name phone avatarUrl") : null;
    let problem = null;
    if (rider) {
      try {
        ensureCanWork(rider);
        problem = jobCapacityProblem(rider, await getActiveJobs(rider), { type: "delivery", pickup: d.pickup });
      } catch (e) {
        problem = { reason: e.message };
      }
    }
    if (rider && !problem) {
      const updated = await Delivery.findOneAndUpdate(
        { _id: d._id, status: "created", "schedule.hold": true, driverId: null },
        {
          $set: {
            "schedule.hold": false,
            "schedule.releasedAt": now,
            driverId: rider._id,
            companyId: rider.companyId?._id || rider.companyId || null,
            status: "assigned",
            assignedAt: now,
            driverDetails: {
              driverId: rider._id,
              userId: rider.userId?._id,
              name: rider.userId?.name || "Rider",
              phone: rider.userId?.phone || "",
              avatarUrl: rider.userId?.avatarUrl,
              vehicle: { type: rider.vehicleType, plateNumber: rider.plateNumber },
            },
          },
        },
        { new: true }
      );
      if (!updated) continue;
      await Driver.updateOne({ _id: rider._id }, { $set: { currentDeliveryId: d._id, isAvailable: false } });
      await Payment.updateMany(
        { deliveryId: d._id, status: "successful", "metadata.payoutStatus": { $nin: ["processing", "paid", "available"] } },
        { $set: { driverId: rider._id, companyId: rider.companyId?._id || rider.companyId || null } }
      );
      await sendNotification({ userId: rider.userId._id, type: "delivery", title: "Scheduled delivery starting", message: `Head to the pickup for ${d.referenceId}: it's due at ${d.schedule.scheduledFor.toISOString()}.`, data: { type: "scheduled_assigned", deliveryId: d._id } }).catch(() => {});
      await sendNotification({ userId: d.customerId, type: "delivery", title: "Your rider is on the way", message: `${rider.userId?.name || "Your rider"} is heading to the pickup for ${d.referenceId}.`, data: { type: "scheduled_assigned", deliveryId: d._id } }).catch(() => {});
      assigned++;
      continue;
    }
    // Nobody booked (or the rider can't take it now): go out to riders the normal way.
    const released = await Delivery.findOneAndUpdate(
      { _id: d._id, status: "created", "schedule.hold": true },
      { $set: { "schedule.hold": false, "schedule.releasedAt": now, "schedule.claimedBy": null } },
      { new: true }
    );
    if (!released) continue;
    if (rider && problem) {
      await sendNotification({ userId: rider.userId._id, type: "delivery", title: "Scheduled delivery released", message: `We gave ${d.referenceId} to another rider because you couldn't take it at the pickup time (${problem.reason}).`, data: { type: "scheduled_released", deliveryId: d._id } }).catch(() => {});
    }
    if (startDispatch) await startDispatch(released, io).catch((e) => console.error("Scheduled dispatch failed:", e.message));
    dispatched++;
  }
  return { assigned, dispatched };
};

export const isObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id));
