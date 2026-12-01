// services/rider/schedule.service.js
// Rider work schedule, preferred zones, pause/resume and earnings goals.
//
// - Schedule: weekly shifts in Nigeria time. Riders get a reminder before a
//   shift starts, and can choose to be taken offline when it ends.
// - Preferred zones: areas the rider wants to work in. With
//   onlyPreferredZones, dispatch only offers them jobs picked up there.
// - Pause: stay online but get no new offers for a while (5 min - 8 h).
import Driver from "../../models/riders.models.js";
import { sendNotification } from "../../utils/notification.js";
import { lagosParts, parseHHMM, inWindow, TIMEZONE, addDays, lagosDayStart, distanceKm } from "./common.js";

export class RiderError extends Error {
  constructor(message, statusCode = 400, code) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const MAX_ZONES = 5;
export const REMINDER_MINUTES = Number(process.env.RIDER_SHIFT_REMINDER_MINUTES || 15);

const validateSchedule = (schedule) => {
  if (!Array.isArray(schedule)) throw new RiderError("schedule must be a list of shifts", 400, "INVALID_SCHEDULE");
  if (schedule.length > 21) throw new RiderError("At most 21 shifts a week", 400, "INVALID_SCHEDULE");
  return schedule.map((s, i) => {
    const day = Number(s?.day);
    const start = parseHHMM(s?.start);
    const end = parseHHMM(s?.end);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new RiderError(`Shift ${i + 1}: day must be 0 (Sunday) to 6 (Saturday)`, 400, "INVALID_SCHEDULE");
    if (start == null || end == null) throw new RiderError(`Shift ${i + 1}: start and end must be "HH:mm" (24-hour)`, 400, "INVALID_SCHEDULE");
    if (start === end) throw new RiderError(`Shift ${i + 1}: start and end can't be the same`, 400, "INVALID_SCHEDULE");
    return { day, start: s.start.trim(), end: s.end.trim() };
  });
};

const validateZones = (zones) => {
  if (!Array.isArray(zones)) throw new RiderError("preferredZones must be a list", 400, "INVALID_ZONES");
  if (zones.length > MAX_ZONES) throw new RiderError(`At most ${MAX_ZONES} preferred zones`, 400, "INVALID_ZONES");
  return zones.map((z, i) => {
    const lat = Number(z?.lat);
    const lng = Number(z?.lng);
    const radiusKm = Number(z?.radiusKm ?? 3);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw new RiderError(`Zone ${i + 1}: valid lat and lng are required`, 400, "INVALID_ZONES");
    }
    if (!(radiusKm >= 0.5 && radiusKm <= 20)) throw new RiderError(`Zone ${i + 1}: radiusKm must be 0.5 to 20`, 400, "INVALID_ZONES");
    return { name: String(z.name || `Zone ${i + 1}`).trim().slice(0, 60), lat, lng, radiusKm };
  });
};

const shiftWindow = (s) => ({ days: [s.day], start: s.start, end: s.end });

/** The current shift, or null. */
export const currentShift = (schedule = [], now = new Date()) => schedule.find((s) => inWindow(now, shiftWindow(s))) || null;

/** The next shift start after `now` (within 8 days), as { shift, startsAt }. */
export const nextShift = (schedule = [], now = new Date()) => {
  let best = null;
  const today = lagosDayStart(now);
  for (let offset = 0; offset <= 7; offset++) {
    const dayStart = addDays(today, offset);
    const { day } = lagosParts(new Date(dayStart.getTime() + 3600000));
    for (const s of schedule.filter((x) => x.day === day)) {
      const startsAt = new Date(dayStart.getTime() + parseHHMM(s.start) * 60000);
      if (startsAt > now && (!best || startsAt < best.startsAt)) best = { shift: s, startsAt };
    }
    if (best) break;
  }
  return best;
};

const describe = (s) => s && { ...s, dayName: DAY_NAMES[s.day], overnight: parseHHMM(s.end) < parseHHMM(s.start) };

export const isPaused = (driver, now = new Date()) => !!(driver.work?.pausedUntil && driver.work.pausedUntil > now);

export const getWorkSettings = (driver, now = new Date()) => {
  const w = driver.work || {};
  const schedule = (w.schedule || []).map((s) => ({ day: s.day, start: s.start, end: s.end }));
  const cur = currentShift(schedule, now);
  const next = nextShift(schedule, now);
  return {
    timezone: TIMEZONE,
    status: {
      isOnline: !!driver.isOnline,
      isAvailable: !!driver.isAvailable,
      paused: isPaused(driver, now),
      pausedUntil: isPaused(driver, now) ? w.pausedUntil : null,
      pauseReason: isPaused(driver, now) ? w.pauseReason || null : null,
      inShift: !!cur,
      currentShift: describe(cur),
      nextShift: next ? { ...describe(next.shift), startsAt: next.startsAt } : null,
    },
    schedule: schedule.map(describe),
    shiftReminders: w.shiftReminders !== false,
    autoOfflineAtShiftEnd: !!w.autoOfflineAtShiftEnd,
    preferredZones: (w.preferredZones || []).map((z) => ({ name: z.name, lat: z.lat, lng: z.lng, radiusKm: z.radiusKm })),
    onlyPreferredZones: !!w.onlyPreferredZones,
    goals: { daily: w.goals?.daily || 0, weekly: w.goals?.weekly || 0 },
  };
};

export const updateSchedule = async (driver, body = {}) => {
  const set = {};
  if (body.schedule !== undefined) set["work.schedule"] = validateSchedule(body.schedule);
  if (body.shiftReminders !== undefined) set["work.shiftReminders"] = !!body.shiftReminders;
  if (body.autoOfflineAtShiftEnd !== undefined) set["work.autoOfflineAtShiftEnd"] = !!body.autoOfflineAtShiftEnd;
  if (!Object.keys(set).length) throw new RiderError("Nothing to update. Send schedule, shiftReminders or autoOfflineAtShiftEnd", 400, "NOTHING_TO_UPDATE");
  return Driver.findByIdAndUpdate(driver._id, { $set: set }, { new: true });
};

export const updateZones = async (driver, body = {}) => {
  const set = {};
  if (body.preferredZones !== undefined) set["work.preferredZones"] = validateZones(body.preferredZones);
  if (body.onlyPreferredZones !== undefined) set["work.onlyPreferredZones"] = !!body.onlyPreferredZones;
  const zones = set["work.preferredZones"] ?? driver.work?.preferredZones ?? [];
  if ((set["work.onlyPreferredZones"] ?? driver.work?.onlyPreferredZones) && !zones.length) {
    throw new RiderError("Add at least one preferred zone before limiting jobs to your zones", 400, "NO_ZONES");
  }
  if (!Object.keys(set).length) throw new RiderError("Nothing to update. Send preferredZones or onlyPreferredZones", 400, "NOTHING_TO_UPDATE");
  return Driver.findByIdAndUpdate(driver._id, { $set: set }, { new: true });
};

export const updateGoals = async (driver, body = {}) => {
  const set = {};
  for (const k of ["daily", "weekly"]) {
    if (body[k] === undefined) continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < 0 || v > 10000000) throw new RiderError(`${k} goal must be 0 to 10,000,000`, 400, "INVALID_GOAL");
    set[`work.goals.${k}`] = Math.round(v);
  }
  if (!Object.keys(set).length) throw new RiderError("Send daily and/or weekly (NGN). 0 removes a goal", 400, "NOTHING_TO_UPDATE");
  return Driver.findByIdAndUpdate(driver._id, { $set: set }, { new: true });
};

export const pause = async (driver, { minutes, reason } = {}) => {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m < 5 || m > 480) throw new RiderError("minutes must be 5 to 480", 400, "INVALID_PAUSE");
  if (!driver.isOnline) throw new RiderError("Go online first. Pausing is for taking a break while online.", 400, "NOT_ONLINE");
  const until = new Date(Date.now() + m * 60000);
  return Driver.findByIdAndUpdate(
    driver._id,
    { $set: { "work.pausedUntil": until, "work.pauseReason": reason ? String(reason).slice(0, 100) : null } },
    { new: true }
  );
};

export const resume = async (driver) =>
  Driver.findByIdAndUpdate(driver._id, { $set: { "work.pausedUntil": null, "work.pauseReason": null } }, { new: true });

/** Dispatch filter: riders who aren't paused right now. */
export const notPausedFilter = (now = new Date()) => ({
  $or: [{ "work.pausedUntil": null }, { "work.pausedUntil": { $exists: false } }, { "work.pausedUntil": { $lte: now } }],
});

/** Does this rider want jobs picked up here? */
export const acceptsPickup = (driver, pickup) => {
  const w = driver.work;
  if (!w?.onlyPreferredZones || !w.preferredZones?.length) return true;
  if (pickup?.lat == null || pickup?.lng == null) return true;
  return w.preferredZones.some((z) => distanceKm(pickup.lat, pickup.lng, z.lat, z.lng) <= (z.radiusKm || 3));
};

const notify = async (payload) => {
  try {
    await sendNotification(payload);
  } catch (e) {
    console.error("Schedule notify failed:", e.message);
  }
};

/**
 * Every minute: remind riders before a shift starts, take riders who chose
 * it offline when their shift ends, and tell riders when a pause has ended.
 */
export const processSchedules = async (now = new Date()) => {
  let reminded = 0;
  let wentOffline = 0;
  let resumed = 0;

  const withSchedule = await Driver.find({ "work.schedule.0": { $exists: true }, isActive: true })
    .select("userId isOnline currentTripId currentDeliveryId work")
    .lean();

  for (const d of withSchedule) {
    const schedule = d.work.schedule;
    // Reminder before a shift starts (once per shift).
    if (d.work.shiftReminders !== false && !d.isOnline) {
      const next = nextShift(schedule, now);
      const mins = next ? (next.startsAt - now) / 60000 : Infinity;
      const last = d.work.lastShiftReminderAt;
      if (mins <= REMINDER_MINUTES && (!last || now - last > 60 * 60000)) {
        const r = await Driver.updateOne(
          { _id: d._id, $or: [{ "work.lastShiftReminderAt": null }, { "work.lastShiftReminderAt": { $exists: false } }, { "work.lastShiftReminderAt": { $lt: new Date(now - 60 * 60000) } }] },
          { $set: { "work.lastShiftReminderAt": now } }
        );
        if (r.modifiedCount) {
          await notify({
            userId: d.userId,
            type: "system",
            title: "Your shift starts soon",
            message: `Your shift starts at ${next.shift.start}. Go online to start getting orders.`,
            data: { type: "shift_reminder", startsAt: next.startsAt },
          });
          reminded++;
        }
      }
    }
    // Shift just ended: take them offline if they asked for it.
    if (d.work.autoOfflineAtShiftEnd && d.isOnline && !d.currentTripId && !d.currentDeliveryId && !currentShift(schedule, now)) {
      const justEnded = schedule.some((s) => inWindow(new Date(now.getTime() - 5 * 60000), shiftWindow(s)));
      if (justEnded) {
        const r = await Driver.updateOne(
          { _id: d._id, isOnline: true, currentTripId: null, currentDeliveryId: null },
          { $set: { isOnline: false, isAvailable: false, currentStatus: "offline", "work.pausedUntil": null } }
        );
        if (r.modifiedCount) {
          await notify({
            userId: d.userId,
            type: "system",
            title: "Shift ended",
            message: "Your shift has ended, so you've been taken offline. Go online again any time.",
            data: { type: "shift_ended" },
          });
          wentOffline++;
        }
      }
    }
  }

  // Pauses that ended in the last minute.
  const ended = await Driver.find({ isOnline: true, "work.pausedUntil": { $lte: now, $gt: new Date(now - 60000) } })
    .select("userId")
    .lean();
  for (const d of ended) {
    const r = await Driver.updateOne({ _id: d._id, "work.pausedUntil": { $lte: now } }, { $set: { "work.pausedUntil": null, "work.pauseReason": null } });
    if (r.modifiedCount) {
      await notify({ userId: d.userId, type: "system", title: "You're back", message: "Your break is over. You'll get new orders again.", data: { type: "pause_ended" } });
      resumed++;
    }
  }
  return { reminded, wentOffline, resumed };
};
