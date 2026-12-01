// services/rider/onlineTime.service.js
// Tracks when riders are actively available, for "earnings per active hour".
//
// A rider counts as active while they are online, not paused, and their app
// is still sending locations (within ACTIVE_LOCATION_MINUTES). Time on a job
// counts. Sessions are opened/closed by a job every minute (syncOnlineSessions)
// from the rider's actual state, so it works whichever endpoint changed it.
import Driver from "../../models/riders.models.js";
import { RiderOnlineSession } from "../../models/riderPrograms.model.js";

export const ACTIVE_LOCATION_MINUTES = Number(process.env.RIDER_ACTIVE_LOCATION_MINUTES || 30);

const activeFilter = (now) => ({
  isOnline: true,
  $and: [
    { $or: [{ "work.pausedUntil": null }, { "work.pausedUntil": { $lte: now } }] },
    { "currentLocation.updatedAt": { $gte: new Date(now.getTime() - ACTIVE_LOCATION_MINUTES * 60000) } },
  ],
});

export const syncOnlineSessions = async (now = new Date()) => {
  const active = await Driver.find(activeFilter(now)).select("_id").lean();
  const activeIds = new Set(active.map((d) => String(d._id)));

  // Close sessions of riders who are no longer active.
  const open = await RiderOnlineSession.find({ endedAt: null }).select("driverId startedAt").lean();
  const openIds = new Set();
  let closed = 0;
  for (const s of open) {
    openIds.add(String(s.driverId));
    if (activeIds.has(String(s.driverId))) continue;
    // If their app went quiet, end the session when it last reported in.
    const d = await Driver.findById(s.driverId).select("currentLocation.updatedAt isOnline").lean();
    const lastSeen = d?.currentLocation?.updatedAt;
    let end = now;
    if (d?.isOnline && lastSeen && lastSeen < now) end = lastSeen;
    if (end < s.startedAt) end = s.startedAt;
    await RiderOnlineSession.updateOne({ _id: s._id, endedAt: null }, { $set: { endedAt: end } });
    closed++;
  }

  // Open sessions for newly active riders.
  let opened = 0;
  for (const id of activeIds) {
    if (openIds.has(id)) continue;
    await RiderOnlineSession.create({ driverId: id, startedAt: now });
    opened++;
  }
  return { opened, closed };
};

/** Active hours between from and to (open sessions count up to now). */
export const activeHours = async (driverId, from, to = new Date()) => {
  const sessions = await RiderOnlineSession.find({
    driverId,
    startedAt: { $lt: to },
    $or: [{ endedAt: null }, { endedAt: { $gt: from } }],
  })
    .select("startedAt endedAt")
    .lean();
  const now = new Date();
  let ms = 0;
  for (const s of sessions) {
    const start = Math.max(s.startedAt.getTime(), from.getTime());
    const end = Math.min((s.endedAt || now).getTime(), to.getTime());
    if (end > start) ms += end - start;
  }
  return Math.round((ms / 3600000) * 100) / 100;
};
