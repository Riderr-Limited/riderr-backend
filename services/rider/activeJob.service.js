// services/rider/activeJob.service.js
// How many jobs a rider can hold at once.
//
//   - Deliveries, errands and pay-on-delivery jobs can be stacked: up to
//     RIDER_MAX_ACTIVE_JOBS (default 3) at a time, if each new pickup is within
//     RIDER_STACK_RADIUS_KM (default 3 km) of the rider or of a pickup/drop-off
//     they already have.
//   - Rides are exclusive: a rider carrying a passenger takes nothing else, and
//     a rider with parcels on board can't take a passenger.
//
// "Active" is read from the jobs themselves, not only the rider's
// currentDeliveryId/currentTripId (which can be stale, and errands and
// pay-on-delivery never set them). A busy rider stays online so the customer
// can keep tracking them.
import mongoose from "mongoose";
import Driver from "../../models/riders.models.js";
import Delivery from "../../models/delivery.models.js";
import Ride from "../../models/ride.model.js";
import Errand from "../../models/errand.model.js";
import POD from "../../models/pod.model.js";
import { distanceKm } from "../rider/common.js";
import { pendingStops } from "../delivery/stops.service.js";

export const ACTIVE = {
  delivery: ["assigned", "picked_up", "rescue_requested"],
  ride: ["assigned", "accepted", "arrived", "picked_up", "started", "ongoing"],
  errand: ["RIDER_ASSIGNED", "ACCEPTED", "IN_PROGRESS", "AT_PICKUP"],
  pod: ["OUT_FOR_DELIVERY", "AWAITING_CUSTOMER"],
};

export const maxActiveJobs = () => Math.max(1, Number(process.env.RIDER_MAX_ACTIVE_JOBS || 3));
export const stackRadiusKm = () => Number(process.env.RIDER_STACK_RADIUS_KM || 3);

const LABEL = { delivery: "delivery", ride: "ride", errand: "errand", pod: "pay-on-delivery job" };
const pt = (lat, lng) => (Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null);

const SOURCES = [
  { type: "delivery", Model: Delivery, select: "referenceId status driverId pickup.lat pickup.lng dropoff.lat dropoff.lng stops.lat stops.lng stops.status stops.order", points: (d) => [pt(d.pickup?.lat, d.pickup?.lng), pt(d.dropoff?.lat, d.dropoff?.lng), ...pendingStops(d).map((s) => pt(s.lat, s.lng))] },
  { type: "ride", Model: Ride, select: "referenceId status driverId pickup.location dropoff.location", points: (r) => [pt(r.pickup?.location?.coordinates?.[1], r.pickup?.location?.coordinates?.[0]), pt(r.dropoff?.location?.coordinates?.[1], r.dropoff?.location?.coordinates?.[0])] },
  { type: "errand", Model: Errand, select: "referenceId status driverId pickupLocation.lat pickupLocation.lng destination.lat destination.lng", points: (e) => [pt(e.pickupLocation?.lat, e.pickupLocation?.lng), pt(e.destination?.lat, e.destination?.lng)] },
  { type: "pod", Model: POD, select: "referenceId status driverId pickup.lat pickup.lng dropoff.lat dropoff.lng", points: (p) => [pt(p.pickup?.lat, p.pickup?.lng), pt(p.dropoff?.lat, p.dropoff?.lng)] },
];

const toJob = (type, doc, points) => ({ type, id: doc._id, referenceId: doc.referenceId || null, status: doc.status, points: points(doc).filter(Boolean) });
const publicJob = (j) => ({ type: j.type, id: j.id, referenceId: j.referenceId, status: j.status });

/** Active jobs for many riders at once: Map(driverId -> [job]). */
export const activeJobsByDriver = async (driverIds, { exceptId } = {}) => {
  const ids = driverIds.map((id) => new mongoose.Types.ObjectId(String(id)));
  const not = exceptId ? { _id: { $ne: exceptId } } : {};
  const map = new Map();
  const lists = await Promise.all(
    SOURCES.map((s) =>
      s.Model.find({ driverId: { $in: ids }, status: { $in: ACTIVE[s.type] }, ...not })
        .select(s.select)
        .lean()
        .then((rows) => rows.map((r) => [String(r.driverId), toJob(s.type, r, s.points)]))
    )
  );
  for (const [driverId, job] of lists.flat()) {
    if (!map.has(driverId)) map.set(driverId, []);
    map.get(driverId).push(job);
  }
  return map;
};

/** This rider's active jobs. Also fixes links to jobs that have ended. */
export const getActiveJobs = async (driver, { exceptId } = {}) => {
  const jobs = (await activeJobsByDriver([driver._id], { exceptId })).get(String(driver._id)) || [];
  if (!exceptId) {
    const fix = {};
    if (driver.currentDeliveryId && !jobs.some((j) => j.type === "delivery" && String(j.id) === String(driver.currentDeliveryId))) {
      const other = jobs.find((j) => j.type === "delivery");
      fix.currentDeliveryId = other ? other.id : null; // point at a delivery that's still on
    }
    if (driver.currentTripId && !jobs.some((j) => j.type === "ride")) fix.currentTripId = null;
    if (Object.keys(fix).length) {
      await Driver.updateOne({ _id: driver._id }, { $set: fix });
      for (const k of Object.keys(fix)) driver[k] = fix[k]; // the caller's copy too
    }
  }
  return jobs;
};

/** First active job, or null. */
export const getActiveJob = async (driver, opts) => {
  const jobs = await getActiveJobs(driver, opts);
  return jobs.length ? publicJob(jobs[0]) : null;
};

const isNearAny = (driver, jobs, pickup) => {
  if (!pickup || !Number.isFinite(pickup.lat) || !Number.isFinite(pickup.lng)) return true;
  const here = pt(driver.currentLocation?.lat, driver.currentLocation?.lng);
  const anchors = [here, ...jobs.flatMap((j) => j.points)].filter(Boolean);
  if (!anchors.length) return true;
  return anchors.some((a) => distanceKm(a.lat, a.lng, pickup.lat, pickup.lng) <= stackRadiusKm());
};

/**
 * Can a rider holding `jobs` take one more job of `type` picked up at
 * `pickup`? null if yes, otherwise { code, reason, activeJob, activeJobs }.
 */
export const jobCapacityProblem = (driver, jobs, { type, pickup } = {}) => {
  if (!jobs.length) return null;
  const list = jobs.map(publicJob);
  const base = { activeJobs: list, activeJob: list[0] };
  if (type === "ride" || jobs.some((j) => j.type === "ride")) {
    const current = jobs.find((j) => j.type === "ride") || jobs[0];
    return { ...base, code: "ACTIVE_JOB", reason: `finish your current ${LABEL[current.type]} first (rides can't be combined with other jobs)` };
  }
  if (jobs.length >= maxActiveJobs()) {
    return { ...base, code: "JOB_LIMIT_REACHED", reason: `you already have ${jobs.length} jobs, the most at once is ${maxActiveJobs()}` };
  }
  if (!isNearAny(driver, jobs, pickup)) {
    return { ...base, code: "JOB_TOO_FAR", reason: `this pickup is more than ${stackRadiusKm()} km from you and your current jobs` };
  }
  return null;
};

/** For a rider's list/accept: what they hold, whether they're full, which pickups are close. */
export const stackingContext = async (driver, { exceptId } = {}) => {
  const jobs = await getActiveJobs(driver, { exceptId });
  const onRide = jobs.some((j) => j.type === "ride");
  const full = jobs.length >= maxActiveJobs();
  return {
    jobs,
    busy: jobs.length > 0,
    blocked: jobs.length && (onRide || full) ? jobCapacityProblem(driver, jobs, { type: "delivery" }) : null,
    canTakeRides: jobs.length === 0,
    isNear: (pickup) => !jobs.length || isNearAny(driver, jobs, pickup),
    check: (type, pickup) => jobCapacityProblem(driver, jobs, { type, pickup }),
  };
};

/** 409 body for the rider. */
export const capacityBlock = (p) => ({
  success: false,
  code: p.code,
  message: `You can't take this job: ${p.reason}.`,
  activeJob: p.activeJob,
  activeJobs: p.activeJobs,
});

/** 409 body for admins and companies assigning a job. */
export const riderBusyBlock = (p) => ({
  success: false,
  code: "RIDER_BUSY",
  message: `This rider can't take this job: ${p.reason}. Pick another rider.`,
  reason: p.code,
  activeJob: p.activeJob,
  activeJobs: p.activeJobs,
});

/** Kept for older callers. */
export const activeJobBlock = (job) => ({
  success: false,
  code: "ACTIVE_JOB",
  message: `Finish your current ${LABEL[job.type]} before taking another job.`,
  activeJob: job,
});

/**
 * Dispatch: keep the candidate riders who can take a job at `pickup` now.
 * Free riders need isAvailable; busy riders need room and to be close.
 * Returns [{ driver, busy }].
 */
export const filterForStacking = async (drivers, { type, pickup }) => {
  const held = await activeJobsByDriver(drivers.map((d) => d._id));
  return drivers
    .map((d) => {
      const jobs = held.get(String(d._id)) || [];
      if (!jobs.length) return d.isAvailable === false ? null : { driver: d, busy: false };
      return jobCapacityProblem(d, jobs, { type, pickup }) ? null : { driver: d, busy: true };
    })
    .filter(Boolean);
};
