// services/rider/performance.service.js
// How a rider is doing, over a period, across deliveries and rides:
//
//   acceptance rate    jobs accepted / jobs offered to them
//   completion rate    jobs completed / (completed + cancelled by them + failed)
//   cancellation rate  jobs they cancelled after accepting / jobs accepted
//   on-time rate       jobs finished within the expected time (see onTime)
//   rating             customer ratings in the period, and overall
//
// "Offered" = sent to them by dispatch, or declined/accepted by them.
import mongoose from "mongoose";
import Delivery from "../../models/delivery.models.js";
import Ride from "../../models/ride.model.js";
import { lagosWeekStart, addDays, lagosParts } from "./common.js";

const GRACE_MIN = 10; // minutes of slack before a job counts as late
const SLACK = 1.25; // and 25% over the estimate

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

// Delivery: assigned -> delivered within (time to pickup + trip estimate).
const deliveryOnTime = (d) => {
  if (!d.assignedAt || !d.deliveredAt || !d.estimatedDurationMin) return null;
  const toPickupMin = d.estimatedPickupTime ? Math.max(0, (d.estimatedPickupTime - d.assignedAt) / 60000) : 15;
  const expected = (toPickupMin + d.estimatedDurationMin) * SLACK + GRACE_MIN;
  return (d.deliveredAt - d.assignedAt) / 60000 <= expected;
};

// Ride: pickup -> drop-off within the trip estimate (estimatedDuration is seconds).
const rideOnTime = (r) => {
  const start = r.pickedUpAt || r.startedAt;
  if (!start || !r.completedAt || !r.estimatedDuration) return null;
  const expected = (r.estimatedDuration / 60) * SLACK + GRACE_MIN;
  return (r.completedAt - start) / 60000 <= expected;
};

const DELIVERY_FIELDS = "status driverId assignedAt deliveredAt estimatedPickupTime estimatedDurationMin rating review ratedAt createdAt cancelledBy driverCancellations rejectedByDrivers dispatch.notifiedDriverIds";
const RIDE_FIELDS = "status driverId pickedUpAt startedAt completedAt estimatedDuration rating.byCustomer createdAt cancellation driverCancellations rejectedByDrivers dispatch.notifiedDriverIds";

/** Every job this rider was involved in, created in [from, to). */
const jobsInvolving = async (driverId, from, to) => {
  const id = new mongoose.Types.ObjectId(String(driverId));
  const involve = {
    $or: [
      { driverId: id },
      { "dispatch.notifiedDriverIds": id },
      { "rejectedByDrivers.driverId": id },
      { "driverCancellations.driverId": id },
    ],
    createdAt: { $gte: from, $lt: to },
  };
  const [deliveries, rides] = await Promise.all([
    Delivery.find(involve).select(DELIVERY_FIELDS).lean(),
    Ride.find(involve).select(RIDE_FIELDS).lean(),
  ]);
  return { id, deliveries, rides };
};

const has = (list, id, key = "driverId") => (list || []).some((x) => String(x?.[key] ?? x) === String(id));

const summarise = ({ id, deliveries, rides }) => {
  let offered = 0, accepted = 0, declined = 0, completed = 0, cancelledByRider = 0, failed = 0;
  let onTime = 0, timed = 0;
  const ratings = [];
  const reviews = [];

  const tally = (job, kind) => {
    const mine = String(job.driverId) === String(id);
    const cancelledAfterAccept = (job.driverCancellations || []).filter((c) => String(c.driverId) === String(id)).length;
    const declinedIt = (job.rejectedByDrivers || []).some((r) => String(r.driverId) === String(id) && !/^Cancelled after accepting/.test(r.reason || ""));
    const acceptedIt = mine || cancelledAfterAccept > 0;
    if (acceptedIt || declinedIt || has(job.dispatch?.notifiedDriverIds, id, "_")) offered++;
    if (acceptedIt) accepted++;
    if (declinedIt && !acceptedIt) declined++;
    cancelledByRider += cancelledAfterAccept;

    if (!mine) return;
    const done = kind === "delivery" ? ["delivered", "completed"].includes(job.status) : job.status === "completed";
    if (done) {
      completed++;
      const ok = kind === "delivery" ? deliveryOnTime(job) : rideOnTime(job);
      if (ok !== null) { timed++; if (ok) onTime++; }
    }
    if (job.status === "failed") failed++;
    // Older cancellations recorded only on the job itself.
    const legacyCancel = kind === "delivery"
      ? job.status === "cancelled" && job.cancelledBy?.role === "driver"
      : job.status === "cancelled" && job.cancellation?.cancelledBy === "driver";
    if (legacyCancel && !cancelledAfterAccept) cancelledByRider++;

    const score = kind === "delivery" ? job.rating : job.rating?.byCustomer?.score;
    if (score >= 1) {
      ratings.push(score);
      const text = kind === "delivery" ? job.review : job.rating?.byCustomer?.feedback;
      if (text && String(text).trim()) {
        reviews.push({ type: kind, rating: score, comment: String(text).trim().slice(0, 300), date: (kind === "delivery" ? job.ratedAt : job.rating?.byCustomer?.ratedAt) || job.createdAt });
      }
    }
  };
  deliveries.forEach((d) => tally(d, "delivery"));
  rides.forEach((r) => tally(r, "ride"));

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  ratings.forEach((r) => { distribution[Math.min(5, Math.max(1, Math.round(r)))]++; });
  return {
    jobs: { offered, accepted, declined, completed, cancelledByRider, failed },
    acceptanceRate: pct(accepted, offered),
    completionRate: pct(completed, completed + cancelledByRider + failed),
    cancellationRate: pct(cancelledByRider, accepted),
    onTimeRate: pct(onTime, timed),
    onTime: { onTime, late: timed - onTime, measured: timed },
    rating: {
      average: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 100) / 100 : null,
      count: ratings.length,
      distribution,
    },
    reviews: reviews.sort((a, b) => new Date(b.date) - new Date(a.date)),
  };
};

// Simple standing, so the app can show a badge and tips.
const standing = (s, overallRating) => {
  const tips = [];
  if (s.acceptanceRate != null && s.acceptanceRate < 70) tips.push("Accept more of the orders you're offered. Riders who accept more get offered first.");
  if (s.cancellationRate != null && s.cancellationRate > 10) tips.push("Avoid cancelling after you accept. Cancellations lower your place in the queue.");
  if (s.onTimeRate != null && s.onTimeRate < 85) tips.push("Head to pickups straight away and keep customers updated to stay on time.");
  if (overallRating != null && overallRating < 4.5) tips.push("Be polite, handle items with care and confirm the drop-off with the customer to improve your rating.");
  const good = (v, min) => v == null || v >= min;
  let level = "needs_improvement";
  if (good(s.acceptanceRate, 85) && good(s.completionRate, 95) && good(s.onTimeRate, 90) && (overallRating == null || overallRating >= 4.7)) level = "top_rider";
  else if (good(s.acceptanceRate, 65) && good(s.completionRate, 85) && good(s.onTimeRate, 75) && (overallRating == null || overallRating >= 4.3)) level = "good";
  return { level, tips };
};

export const getPerformance = async (driver, { from, to, period } = {}) => {
  const now = new Date();
  const range = { from: from || addDays(now, -30), to: to || now };
  const current = summarise(await jobsInvolving(driver._id, range.from, range.to));

  // All-time totals the app shows on the profile.
  const [allDeliveries, allRides] = await Promise.all([
    Delivery.countDocuments({ driverId: driver._id, status: { $in: ["delivered", "completed"] } }),
    Ride.countDocuments({ driverId: driver._id, status: "completed" }),
  ]);
  const overall = driver.rating?.totalRatings ? driver.rating.average : null;

  // Weekly history: last 8 weeks (Monday-Sunday, Nigeria time).
  const history = [];
  const thisWeek = lagosWeekStart(now);
  for (let i = 7; i >= 0; i--) {
    const wFrom = addDays(thisWeek, -7 * i);
    const wTo = addDays(wFrom, 7);
    const s = summarise(await jobsInvolving(driver._id, wFrom, wTo));
    history.push({
      weekStarting: lagosParts(wFrom).dateKey,
      completed: s.jobs.completed,
      acceptanceRate: s.acceptanceRate,
      completionRate: s.completionRate,
      cancellationRate: s.cancellationRate,
      onTimeRate: s.onTimeRate,
      rating: s.rating.average,
    });
  }

  const { reviews, ...stats } = current;
  return {
    period: { from: range.from, to: range.to, name: period || "custom" },
    ...stats,
    overall: {
      rating: overall,
      ratingCount: driver.rating?.totalRatings || 0,
      totalCompleted: allDeliveries + allRides,
      deliveriesCompleted: allDeliveries,
      ridesCompleted: allRides,
      memberSince: driver.createdAt,
    },
    standing: standing(current, overall),
    recentReviews: reviews.slice(0, 10),
    history,
    definitions: {
      acceptanceRate: "Jobs you accepted out of the jobs offered to you",
      completionRate: "Jobs you completed out of those you completed, cancelled after accepting, or failed",
      cancellationRate: "Jobs you cancelled after accepting, out of the jobs you accepted",
      onTimeRate: `Jobs finished within the estimated time plus 25% and ${GRACE_MIN} minutes`,
    },
  };
};
