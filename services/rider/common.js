// services/rider/common.js
// Shared helpers for rider features: Nigeria time, and the rider's completed
// jobs (deliveries and rides) in one shape.
import mongoose from "mongoose";
import Delivery from "../../models/delivery.models.js";
import Ride from "../../models/ride.model.js";

// Nigeria (Africa/Lagos) is UTC+1 all year, no daylight saving.
const OFFSET_MS = 60 * 60 * 1000;
export const TIMEZONE = "Africa/Lagos";

/** Day of week (0 = Sunday), minutes since midnight and date key, in Nigeria time. */
export const lagosParts = (date = new Date()) => {
  const d = new Date(date.getTime() + OFFSET_MS);
  return {
    day: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    dateKey: d.toISOString().slice(0, 10),
  };
};

/** Midnight (Nigeria time) of the day containing `date`, as a real Date. */
export const lagosDayStart = (date = new Date()) => {
  const d = new Date(date.getTime() + OFFSET_MS);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - OFFSET_MS);
};

/** Monday 00:00 (Nigeria time) of the week containing `date`. */
export const lagosWeekStart = (date = new Date()) => {
  const start = lagosDayStart(date);
  const day = lagosParts(date).day; // 0 = Sunday
  return new Date(start.getTime() - ((day + 6) % 7) * 24 * 3600 * 1000);
};

export const addDays = (date, n) => new Date(date.getTime() + n * 24 * 3600 * 1000);

/** "HH:mm" -> minutes, or null if invalid. */
export const parseHHMM = (s) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/**
 * Is `date` inside a { days, start, end } window? A window whose end is before
 * its start runs past midnight and belongs to the day it starts on.
 */
export const inWindow = (date, w) => {
  const s = parseHHMM(w.start);
  const e = parseHHMM(w.end);
  if (s == null || e == null) return false;
  const { day, minutes } = lagosParts(date);
  const days = w.days?.length ? w.days : [0, 1, 2, 3, 4, 5, 6];
  if (s < e) return days.includes(day) && minutes >= s && minutes < e;
  // overnight
  if (days.includes(day) && minutes >= s) return true;
  return days.includes((day + 6) % 7) && minutes < e;
};

export const distanceKm = (lat1, lon1, lat2, lon2) => {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
};

const oid = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * Completed jobs: [{ jobId, type, driverId, at, pickup: { lat, lng } }].
 * A delivery counts once delivered; a ride once completed.
 * Filters: driverIds, from, to, jobTypes (["delivery","ride"]).
 */
export const completedJobs = async ({ driverIds, from, to, jobTypes = ["delivery", "ride"] } = {}) => {
  const range = (field) => ({
    ...(from || to ? { [field]: { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) } } : {}),
  });
  const drivers = driverIds ? { driverId: { $in: driverIds.map(oid) } } : { driverId: { $ne: null } };
  const out = [];
  if (jobTypes.includes("delivery")) {
    const rows = await Delivery.find({ ...drivers, status: { $in: ["delivered", "completed"] }, ...range("deliveredAt") })
      .select("driverId deliveredAt completedAt pickup.lat pickup.lng")
      .lean();
    for (const d of rows) {
      out.push({ jobId: d._id, type: "delivery", driverId: d.driverId, at: d.deliveredAt || d.completedAt, pickup: { lat: d.pickup?.lat, lng: d.pickup?.lng } });
    }
  }
  if (jobTypes.includes("ride")) {
    const rows = await Ride.find({ ...drivers, status: "completed", ...range("completedAt") })
      .select("driverId completedAt pickup.location")
      .lean();
    for (const r of rows) {
      const c = r.pickup?.location?.coordinates || [];
      out.push({ jobId: r._id, type: "ride", driverId: r.driverId, at: r.completedAt, pickup: { lat: c[1], lng: c[0] } });
    }
  }
  return out.filter((j) => j.at);
};

/** Is a job's pickup inside an optional { lat, lng, radiusKm } zone? */
export const inZone = (pickup, zone) => {
  if (!zone || zone.lat == null || zone.lng == null || !zone.radiusKm) return true;
  if (pickup?.lat == null || pickup?.lng == null) return false;
  return distanceKm(pickup.lat, pickup.lng, zone.lat, zone.lng) <= zone.radiusKm;
};
