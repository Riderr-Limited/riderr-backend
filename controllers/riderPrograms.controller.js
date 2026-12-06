// controllers/riderPrograms.controller.js
// Rider dashboard, hotspots, schedule, incentives/rewards, referrals and
// performance, plus the admin side of incentives. See RIDERR_APP_API.md.
import Driver from "../models/riders.models.js";
import { Incentive, RiderReward, RiderWithdrawal } from "../models/riderPrograms.model.js";
import { getDashboard } from "../services/rider/dashboard.service.js";
import { getHotspots } from "../services/rider/hotspots.service.js";
import { getPerformance } from "../services/rider/performance.service.js";
import { periodRange } from "../services/payments/earnings.service.js";
import * as schedule from "../services/rider/schedule.service.js";
import * as incentives from "../services/rider/incentives.service.js";
import { RiderError } from "../services/rider/schedule.service.js";
import { listOpenRequests, radiusFromQuery } from "../services/delivery/openRequests.service.js";
import * as wallet from "../services/payments/riderWallet.service.js";

const fail = (res, error, label) => {
  if (error instanceof wallet.WalletError) {
    const { statusCode, code, message, stack, ...extra } = error;
    return res.status(statusCode || 400).json({ success: false, message, code, ...extra });
  }
  if (error instanceof RiderError || error.statusCode) {
    return res.status(error.statusCode || 400).json({ success: false, message: error.message, ...(error.code ? { code: error.code } : {}) });
  }
  if (error.name === "ValidationError" || error.name === "CastError") {
    return res.status(400).json({ success: false, message: error.message });
  }
  console.error(` ${label} error:`, error);
  return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

const loadDriver = async (req) => {
  const driver = await Driver.findOne({ userId: req.user._id });
  if (!driver) throw new RiderError("Driver profile not found", 404, "DRIVER_NOT_FOUND");
  return driver;
};

const individualOnly = (driver) => {
  if (driver.onboardingType !== "individual") {
    throw new RiderError("This is for individual riders. Company riders are paid and managed by their company.", 403, "INDIVIDUAL_ONLY");
  }
};

/** Wraps a rider handler: loads the rider, maps errors. */
const riderHandler = (label, fn) => async (req, res) => {
  try {
    const driver = await loadDriver(req);
    const data = await fn(driver, req);
    res.status(200).json({ success: true, data });
  } catch (error) {
    fail(res, error, label);
  }
};

// ---------------------------------------------------------------------------
// rider
// ---------------------------------------------------------------------------

export const getRiderDashboard = riderHandler("Dashboard", (driver) => getDashboard(driver));

export const updateGoals = riderHandler("Goals", async (driver, req) => {
  const updated = await schedule.updateGoals(driver, req.body);
  return { goals: schedule.getWorkSettings(updated).goals };
});

export const getRiderHotspots = riderHandler("Hotspots", async (driver, req) => {
  let lat = req.query.lat !== undefined ? Number(req.query.lat) : driver.currentLocation?.lat;
  let lng = req.query.lng !== undefined ? Number(req.query.lng) : driver.currentLocation?.lng;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new RiderError("Send your location as lat and lng", 400, "LOCATION_REQUIRED");
  }
  const radiusKm = radiusFromQuery(req.query.radiusKm); // default 25 km
  const [map, requests] = await Promise.all([
    getHotspots({ lat, lng, radiusKm, preferredZones: driver.work?.preferredZones || [] }),
    // Live requests on the same map, each with an accept action.
    listOpenRequests(driver, { lat, lng, radiusKm }),
  ]);
  return { ...map, requests };
});

export const getWorkSchedule = riderHandler("Schedule", (driver) => schedule.getWorkSettings(driver));

export const updateWorkSchedule = riderHandler("Schedule", async (driver, req) =>
  schedule.getWorkSettings(await schedule.updateSchedule(driver, req.body))
);

export const updateWorkZones = riderHandler("Zones", async (driver, req) =>
  schedule.getWorkSettings(await schedule.updateZones(driver, req.body))
);

export const pauseWork = riderHandler("Pause", async (driver, req) =>
  schedule.getWorkSettings(await schedule.pause(driver, req.body)).status
);

export const resumeWork = riderHandler("Resume", async (driver) =>
  schedule.getWorkSettings(await schedule.resume(driver)).status
);

export const getRiderIncentives = riderHandler("Incentives", (driver) => incentives.getIncentivesForRider(driver));

export const getRiderRewards = riderHandler("Rewards", (driver, req) => incentives.listRewards(driver, req.query));

export const withdrawRiderRewards = riderHandler("Withdraw rewards", async (driver) => {
  individualOnly(driver);
  return incentives.withdrawRewards(driver);
});

export const getRiderReferral = riderHandler("Referral", async (driver) => {
  individualOnly(driver);
  return incentives.getReferralInfo(driver);
});

export const getRiderPerformance = riderHandler("Performance", (driver, req) => {
  const range = periodRange({ period: req.query.period || "month", startDate: req.query.startDate, endDate: req.query.endDate });
  return getPerformance(driver, range);
});

// ---------------------------------------------------------------------------
// admin
// ---------------------------------------------------------------------------

const adminHandler = (label, fn) => async (req, res) => {
  try {
    const { status = 200, ...body } = await fn(req);
    res.status(status).json({ success: true, ...body });
  } catch (error) {
    fail(res, error, label);
  }
};

const incentiveStats = async (id) => {
  const rows = await RiderReward.aggregate([
    { $match: { incentiveId: id } },
    { $group: { _id: "$status", total: { $sum: "$amount" }, count: { $sum: 1 }, riders: { $addToSet: "$driverId" } } },
  ]);
  const riders = new Set();
  const byStatus = {};
  for (const r of rows) {
    byStatus[r._id] = { count: r.count, total: r.total };
    if (r._id !== "cancelled") r.riders.forEach((x) => riders.add(String(x)));
  }
  const spent = rows.filter((r) => r._id !== "cancelled").reduce((a, r) => a + r.total, 0);
  return { rewardsByStatus: byStatus, totalAwarded: spent, ridersRewarded: riders.size };
};

export const adminCreateIncentive = adminHandler("Create incentive", async (req) => {
  const data = incentives.validateIncentive(req.body);
  const inc = await Incentive.create({ ...data, createdBy: req.user._id });
  return { status: 201, message: "Incentive created", data: inc };
});

export const adminListIncentives = adminHandler("List incentives", async (req) => {
  const q = {};
  if (req.query.type) q.type = req.query.type;
  if (req.query.active !== undefined) q.active = req.query.active === "true";
  const items = await Incentive.find(q).sort({ createdAt: -1 }).limit(200).lean();
  const data = [];
  for (const inc of items) data.push({ ...inc, stats: await incentiveStats(inc._id) });
  return { data };
});

export const adminGetIncentive = adminHandler("Get incentive", async (req) => {
  const inc = await Incentive.findById(req.params.id).lean();
  if (!inc) throw new RiderError("Incentive not found", 404);
  return { data: { ...inc, stats: await incentiveStats(inc._id) } };
});

export const adminUpdateIncentive = adminHandler("Update incentive", async (req) => {
  const inc = await Incentive.findById(req.params.id);
  if (!inc) throw new RiderError("Incentive not found", 404);
  const data = incentives.validateIncentive(req.body, inc.toObject());
  inc.set(data);
  await inc.save();
  return { message: "Incentive updated", data: inc };
});

export const adminEvaluateIncentives = adminHandler("Evaluate incentives", async () => ({
  message: "Rewards worked out",
  data: await incentives.evaluateIncentives(),
}));

export const adminListRewards = adminHandler("List rewards", async (req) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const q = {};
  if (req.query.status) q.status = req.query.status;
  if (req.query.driverId) q.driverId = req.query.driverId;
  if (req.query.incentiveId) q.incentiveId = req.query.incentiveId;
  const [items, total] = await Promise.all([
    RiderReward.find(q).sort({ earnedAt: -1 }).skip((page - 1) * limit).limit(limit)
      .populate({ path: "driverId", select: "userId", populate: { path: "userId", select: "name phone" } }).lean(),
    RiderReward.countDocuments(q),
  ]);
  return { data: { items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } };
});

export const adminCancelReward = adminHandler("Cancel reward", async (req) => ({
  message: "Reward cancelled",
  data: await incentives.cancelReward(req.params.id, req.user, req.body?.reason),
}));

// Job earnings: kept in the rider's balance until they withdraw them.
export const getEarningsBalance = riderHandler("Earnings balance", (driver) => wallet.getRiderBalance(driver));

export const withdrawEarnings = async (req, res) => {
  try {
    const driver = await loadDriver(req);
    const data = await wallet.withdrawEarnings(driver);
    if (data.status === "checking") return res.status(202).json({ success: true, message: data.message, data });
    res.status(200).json({ success: true, message: `${data.amountSent.toLocaleString()} sent to your ${data.bank.bankName || "bank"} account`, data });
  } catch (error) {
    fail(res, error, "Withdraw earnings");
  }
};

export const listEarningsWithdrawals = riderHandler("Earnings withdrawals", (driver, req) => wallet.listEarningsWithdrawals(driver, req.query));

export const adminResolveWithdrawal = adminHandler("Resolve withdrawal", async (req) => {
  if (typeof req.body?.sent !== "boolean") throw new RiderError('Send { "sent": true } if Flutterwave shows the transfer went, or { "sent": false } if not', 400, "SENT_REQUIRED");
  return {
    message: req.body.sent ? "Marked as sent" : "Put back in the rider's balance",
    data: await wallet.resolveUnsureWithdrawal(req.params.id, req.body.sent, req.user._id),
  };
});

export const adminListRiderWithdrawals = adminHandler("List withdrawals", async (req) => {
  const q = { ...(req.query.status ? { status: req.query.status } : {}), ...(req.query.kind ? { kind: req.query.kind } : {}) };
  const items = await RiderWithdrawal.find(q).sort({ createdAt: -1 }).limit(200)
    .populate({ path: "driverId", select: "userId", populate: { path: "userId", select: "name phone" } }).lean();
  return { data: items };
});
