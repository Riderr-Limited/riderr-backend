// services/rider/activeJob.service.js
// One job at a time. A rider with an active job stays online (so the customer
// can track them) but can't see, be offered or accept another job until it's
// finished. "Active" is read from the jobs themselves, not only the rider's
// currentDeliveryId/currentTripId, which can be stale or missing (errands and
// pay-on-delivery never set them).
import Driver from "../../models/riders.models.js";
import Delivery from "../../models/delivery.models.js";
import Ride from "../../models/ride.model.js";
import Errand from "../../models/errand.model.js";
import POD from "../../models/pod.model.js";

export const ACTIVE = {
  delivery: ["assigned", "picked_up", "rescue_requested"],
  ride: ["assigned", "accepted", "arrived", "picked_up", "started", "ongoing"],
  errand: ["RIDER_ASSIGNED", "ACCEPTED", "IN_PROGRESS", "AT_PICKUP"],
  pod: ["OUT_FOR_DELIVERY", "AWAITING_CUSTOMER"],
};

const LABEL = { delivery: "delivery", ride: "ride", errand: "errand", pod: "pay-on-delivery job" };

/** The rider's active job ({ type, id, referenceId, status }) or null. Clears stale links. */
export const getActiveJob = async (driver, { exceptId } = {}) => {
  const id = driver._id;
  const not = exceptId ? { _id: { $ne: exceptId } } : {};
  const [delivery, ride, errand, pod] = await Promise.all([
    Delivery.findOne({ driverId: id, status: { $in: ACTIVE.delivery }, ...not }).select("referenceId status").lean(),
    Ride.findOne({ driverId: id, status: { $in: ACTIVE.ride }, ...not }).select("referenceId status").lean(),
    Errand.findOne({ driverId: id, status: { $in: ACTIVE.errand }, ...not }).select("status").lean(),
    POD.findOne({ driverId: id, status: { $in: ACTIVE.pod }, ...not }).select("status").lean(),
  ]);

  // A finished job that never cleared its link would block the rider forever.
  const unset = {};
  if (!exceptId && driver.currentDeliveryId && !delivery) unset.currentDeliveryId = null;
  if (!exceptId && driver.currentTripId && !ride) unset.currentTripId = null;
  if (Object.keys(unset).length) await Driver.updateOne({ _id: id }, { $set: unset });
  // ...and on the record the caller holds, so its own checks see it too.
  for (const k of Object.keys(unset)) driver[k] = null;

  const pick = delivery ? ["delivery", delivery] : ride ? ["ride", ride] : errand ? ["errand", errand] : pod ? ["pod", pod] : null;
  if (!pick) return null;
  const [type, job] = pick;
  return { type, id: job._id, referenceId: job.referenceId || null, status: job.status };
};

/** 409 body for "finish your current job first". */
export const activeJobBlock = (job) => ({
  success: false,
  code: "ACTIVE_JOB",
  message: `Finish your current ${LABEL[job.type]} before taking another job.`,
  activeJob: job,
});

/** Riders with an active job of any kind (dispatch skips them). */
export const busyDriverIds = async () => {
  const lists = await Promise.all([
    Delivery.distinct("driverId", { status: { $in: ACTIVE.delivery }, driverId: { $ne: null } }),
    Ride.distinct("driverId", { status: { $in: ACTIVE.ride }, driverId: { $ne: null } }),
    Errand.distinct("driverId", { status: { $in: ACTIVE.errand }, driverId: { $ne: null } }),
    POD.distinct("driverId", { status: { $in: ACTIVE.pod }, driverId: { $ne: null } }),
  ]);
  return new Set(lists.flat().map(String));
};

/** For admins and companies assigning a job to a rider who's busy. */
export const riderBusyBlock = (job) => ({
  success: false,
  code: "RIDER_BUSY",
  message: `This rider is busy with a ${LABEL[job.type]}${job.referenceId ? ` (${job.referenceId})` : ""}. Pick another rider or wait until they finish.`,
  activeJob: job,
});
