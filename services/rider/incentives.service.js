// services/rider/incentives.service.js
// Bonuses for INDIVIDUAL riders (company riders are paid by their company):
//
//   challenge  complete `target` jobs in a day / week / campaign -> `reward`
//              (daysOfWeek makes it e.g. a weekend challenge)
//   peak_pay   `perJobBonus` for every job completed inside the peak windows
//   referral   the referrer gets `reward` once the rider they referred
//              completes `referralJobsRequired` jobs
//
// Rewards are worked out from completed jobs by evaluateIncentives (a job runs
// it every few minutes; riders' own requests also trigger it for them). Each
// reward is unique per (rider, incentive, periodKey), so nothing is paid twice.
// Earned rewards build a balance the rider can withdraw to their bank; any
// cash commission they owe is taken out first, as with job payouts.
import crypto from "crypto";
import mongoose from "mongoose";
import Driver from "../../models/riders.models.js";
import { Incentive, RiderReward, RiderWithdrawal } from "../../models/riderPrograms.model.js";
import { initiateTransfer } from "../../utils/flutterwave.js";
import { reserveCommission, releaseCommission, allocateRecovered } from "../payments/commission.service.js";
import { sendNotification } from "../../utils/notification.js";
import { completedJobs, inZone, inWindow, lagosParts, lagosDayStart, lagosWeekStart, addDays, parseHHMM } from "./common.js";
import { RiderError } from "./schedule.service.js";
import { inviteUrl } from "../../utils/referral.js";

export const MIN_WITHDRAWAL = () => Number(process.env.RIDER_REWARD_MIN_WITHDRAWAL || 500);
const MAX_AMOUNT = 1000000;

// ---------------------------------------------------------------------------
// periods
// ---------------------------------------------------------------------------

/** { key, from, to } of the period containing `date`, clipped to the campaign. */
export const periodOf = (inc, date = new Date()) => {
  let from;
  let to;
  let key;
  if (inc.period === "daily") {
    from = lagosDayStart(date);
    to = addDays(from, 1);
    key = lagosParts(date).dateKey;
  } else if (inc.period === "weekly") {
    from = lagosWeekStart(date);
    to = addDays(from, 7);
    key = `W${lagosParts(from).dateKey}`;
  } else {
    from = inc.startsAt;
    to = inc.endsAt || new Date(8640000000000000);
    key = "campaign";
  }
  if (inc.startsAt > from) from = inc.startsAt;
  if (inc.endsAt && inc.endsAt < to) to = inc.endsAt;
  return { key, from, to };
};

const jobCounts = (inc, job) =>
  (inc.jobTypes?.length ? inc.jobTypes : ["delivery", "ride"]).includes(job.type) &&
  inZone(job.pickup, inc.zone) &&
  (!inc.daysOfWeek?.length || inc.daysOfWeek.includes(lagosParts(job.at).day));

const individualIds = async (ids) => {
  const rows = await Driver.find({ _id: { $in: ids }, onboardingType: "individual" }).select("_id").lean();
  return new Set(rows.map((r) => String(r._id)));
};

const notify = async (payload) => {
  try {
    await sendNotification(payload);
  } catch (e) {
    console.error("Incentive notify failed:", e.message);
  }
};

/** Create a reward unless it already exists. Returns the new reward or null. */
const award = async (driverId, inc, periodKey, amount, extra = {}) => {
  try {
    const reward = await RiderReward.create({
      driverId,
      incentiveId: inc._id,
      type: inc.type,
      periodKey,
      title: inc.title,
      description: extra.description || inc.description,
      amount: Math.round(amount),
      ...extra,
    });
    const d = await Driver.findById(driverId).select("userId").lean();
    if (d) {
      await notify({
        userId: d.userId,
        type: "payment",
        title: "Bonus earned",
        message: `You earned a ₦${reward.amount.toLocaleString()} bonus: ${inc.title}.`,
        data: { type: "reward_earned", rewardId: reward._id, amount: reward.amount },
      });
    }
    return reward;
  } catch (e) {
    if (e.code === 11000) return null; // already awarded
    throw e;
  }
};

// ---------------------------------------------------------------------------
// evaluation
// ---------------------------------------------------------------------------

const evaluateChallenge = async (inc, now, driverIds) => {
  let created = 0;
  // Current period, and the previous one (jobs finished just before midnight).
  const periods = [periodOf(inc, now)];
  if (inc.period !== "campaign") {
    const prev = periodOf(inc, new Date(periods[0].from.getTime() - 1000));
    if (prev.key !== periods[0].key && prev.to > inc.startsAt) periods.push(prev);
  }
  for (const p of periods) {
    if (p.from >= p.to) continue;
    const jobs = (await completedJobs({ driverIds, from: p.from, to: p.to, jobTypes: inc.jobTypes })).filter((j) => jobCounts(inc, j));
    const byDriver = new Map();
    for (const j of jobs) {
      const k = String(j.driverId);
      if (!byDriver.has(k)) byDriver.set(k, []);
      byDriver.get(k).push(j.jobId);
    }
    const eligible = await individualIds([...byDriver.keys()]);
    for (const [driverId, ids] of byDriver) {
      if (!eligible.has(driverId) || ids.length < inc.target) continue;
      if (await award(driverId, inc, p.key, inc.reward, { jobs: ids.slice(0, inc.target) })) created++;
    }
  }
  return created;
};

const evaluatePeakPay = async (inc, now, driverIds) => {
  let created = 0;
  const from = new Date(Math.max(inc.startsAt.getTime(), now.getTime() - 2 * 24 * 3600 * 1000));
  const to = inc.endsAt && inc.endsAt < now ? inc.endsAt : now;
  if (from >= to) return 0;
  const jobs = (await completedJobs({ driverIds, from, to, jobTypes: inc.jobTypes }))
    .filter((j) => inZone(j.pickup, inc.zone) && (inc.windows || []).some((w) => inWindow(j.at, w)))
    .sort((a, b) => a.at - b.at);
  const eligible = await individualIds([...new Set(jobs.map((j) => String(j.driverId)))]);
  for (const j of jobs) {
    if (!eligible.has(String(j.driverId))) continue;
    if (inc.dailyCapPerRider) {
      const dayStart = lagosDayStart(j.at);
      const today = await RiderReward.countDocuments({
        driverId: j.driverId,
        incentiveId: inc._id,
        earnedAt: { $gte: dayStart, $lt: addDays(dayStart, 1) },
      });
      if (today >= inc.dailyCapPerRider) continue;
    }
    const r = await award(j.driverId, inc, String(j.jobId), inc.perJobBonus, {
      jobId: j.jobId,
      jobs: [j.jobId],
      earnedAt: j.at,
      description: `Peak pay for a ${j.type} completed at peak time`,
    });
    if (r) created++;
  }
  return created;
};

const evaluateReferral = async (inc, now, driverIds) => {
  let created = 0;
  const referred = await Driver.find({
    referredBy: driverIds ? { $in: driverIds.map((id) => new mongoose.Types.ObjectId(String(id))) } : { $ne: null },
    onboardingType: "individual",
    createdAt: { $gte: inc.startsAt, ...(inc.endsAt ? { $lte: inc.endsAt } : {}) },
  })
    .select("_id referredBy createdAt")
    .lean();
  for (const r of referred) {
    // One referral bonus per referred rider, whichever programme it came from.
    if (await RiderReward.exists({ type: "referral", referredDriverId: r._id, status: { $ne: "cancelled" } })) continue;
    const jobs = (await completedJobs({ driverIds: [r._id], from: r.createdAt, jobTypes: inc.jobTypes })).filter((j) => inZone(j.pickup, inc.zone));
    if (jobs.length < inc.referralJobsRequired) continue;
    const referrer = await Driver.findOne({ _id: r.referredBy, onboardingType: "individual", isActive: true }).select("_id").lean();
    if (!referrer) continue;
    const reward = await award(referrer._id, inc, String(r._id), inc.reward, {
      referredDriverId: r._id,
      description: "A rider you referred completed their first jobs",
    });
    if (reward) created++;
  }
  return created;
};

/**
 * Award everything earned so far. `driverIds` limits it to some riders (for a
 * rider's own request); omit it for everyone (the background job).
 */
export const evaluateIncentives = async ({ now = new Date(), driverIds } = {}) => {
  const incentives = await Incentive.find({
    active: true,
    startsAt: { $lte: now },
    // Keep checking for 2 days after the end, for jobs finished at the end.
    $or: [{ endsAt: null }, { endsAt: { $gte: new Date(now.getTime() - 2 * 24 * 3600 * 1000) } }],
  }).lean();
  const totals = { challenge: 0, peak_pay: 0, referral: 0 };
  for (const inc of incentives) {
    try {
      if (inc.type === "challenge") totals.challenge += await evaluateChallenge(inc, now, driverIds);
      else if (inc.type === "peak_pay") totals.peak_pay += await evaluatePeakPay(inc, now, driverIds);
      else if (inc.type === "referral") totals.referral += await evaluateReferral(inc, now, driverIds); // riders they referred
    } catch (e) {
      console.error(`Incentive ${inc._id} evaluation failed:`, e.message);
    }
  }
  return totals;
};

// ---------------------------------------------------------------------------
// rider views
// ---------------------------------------------------------------------------

const nextWindowStart = (windows = [], now = new Date()) => {
  let best = null;
  const today = lagosDayStart(now);
  for (let offset = 0; offset <= 7 && !best; offset++) {
    const dayStart = addDays(today, offset);
    const { day } = lagosParts(new Date(dayStart.getTime() + 3600000));
    for (const w of windows) {
      const days = w.days?.length ? w.days : [0, 1, 2, 3, 4, 5, 6];
      if (!days.includes(day)) continue;
      const at = new Date(dayStart.getTime() + parseHHMM(w.start) * 60000);
      if (at > now && (!best || at < best.startsAt)) best = { startsAt: at, start: w.start, end: w.end };
    }
  }
  return best;
};

const publicIncentive = (inc) => ({
  id: inc._id,
  type: inc.type,
  title: inc.title,
  description: inc.description || null,
  jobTypes: inc.jobTypes,
  zone: inc.zone?.lat != null ? inc.zone : null,
  startsAt: inc.startsAt,
  endsAt: inc.endsAt,
});

export const getIncentivesForRider = async (driver, now = new Date()) => {
  if (driver.onboardingType === "individual") await evaluateIncentives({ now, driverIds: [driver._id] });
  const incentives = await Incentive.find({
    active: true,
    startsAt: { $lte: addDays(now, 7) },
    $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
  })
    .sort({ startsAt: 1 })
    .lean();

  const out = [];
  for (const inc of incentives) {
    const base = { ...publicIncentive(inc), upcoming: inc.startsAt > now };
    if (inc.type === "challenge") {
      const p = periodOf(inc, inc.startsAt > now ? inc.startsAt : now);
      const done = inc.startsAt > now ? 0 : (await completedJobs({ driverIds: [driver._id], from: p.from, to: p.to, jobTypes: inc.jobTypes })).filter((j) => jobCounts(inc, j)).length;
      const reward = await RiderReward.findOne({ driverId: driver._id, incentiveId: inc._id, periodKey: p.key }).select("amount status earnedAt").lean();
      out.push({
        ...base,
        reward: inc.reward,
        period: inc.period,
        daysOfWeek: inc.daysOfWeek?.length ? inc.daysOfWeek : null,
        progress: {
          completed: Math.min(done, inc.target),
          target: inc.target,
          remaining: Math.max(0, inc.target - done),
          percent: Math.min(100, Math.round((done / inc.target) * 100)),
          periodStartsAt: p.from,
          periodEndsAt: p.to.getTime() > 8.6e15 ? null : p.to,
          earned: !!reward,
          rewardStatus: reward?.status || null,
        },
      });
    } else if (inc.type === "peak_pay") {
      const dayStart = lagosDayStart(now);
      const today = await RiderReward.find({ driverId: driver._id, incentiveId: inc._id, earnedAt: { $gte: dayStart } }).select("amount").lean();
      out.push({
        ...base,
        perJobBonus: inc.perJobBonus,
        windows: inc.windows,
        dailyCapPerRider: inc.dailyCapPerRider || null,
        progress: {
          activeNow: inc.startsAt <= now && (inc.windows || []).some((w) => inWindow(now, w)),
          nextWindow: nextWindowStart(inc.windows, now),
          jobsToday: today.length,
          earnedToday: today.reduce((a, r) => a + r.amount, 0),
        },
      });
    } else if (inc.type === "referral") {
      const referred = await Driver.find({ referredBy: driver._id, createdAt: { $gte: inc.startsAt } }).select("_id createdAt userId").populate("userId", "name").lean();
      const rows = [];
      for (const r of referred) {
        const jobs = (await completedJobs({ driverIds: [r._id], from: r.createdAt, jobTypes: inc.jobTypes })).length;
        const reward = await RiderReward.findOne({ driverId: driver._id, type: "referral", referredDriverId: r._id }).select("amount status").lean();
        rows.push({
          name: r.userId?.name ? r.userId.name.split(" ")[0] : "Rider",
          joinedAt: r.createdAt,
          jobsCompleted: Math.min(jobs, inc.referralJobsRequired),
          jobsRequired: inc.referralJobsRequired,
          rewarded: !!reward,
        });
      }
      out.push({ ...base, reward: inc.reward, referralJobsRequired: inc.referralJobsRequired, progress: { referred: rows } });
    }
  }
  return { incentives: out, eligible: driver.onboardingType === "individual" };
};

export const rewardBalance = async (driverId) => {
  const rows = await RiderReward.aggregate([
    { $match: { driverId: new mongoose.Types.ObjectId(String(driverId)) } },
    { $group: { _id: "$status", total: { $sum: "$amount" }, count: { $sum: 1 } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  return {
    available: by.available?.total || 0,
    withdrawing: by.withdrawing?.total || 0,
    paid: by.paid?.total || 0,
    totalEarned: (by.available?.total || 0) + (by.withdrawing?.total || 0) + (by.paid?.total || 0),
  };
};

/** The withdrawable amount after any commission the rider owes. */
export const withdrawable = async (driver) => {
  const b = await rewardBalance(driver._id);
  const owed = Math.max(0, Math.round(driver.commission?.owed || 0));
  const commissionToDeduct = Math.min(owed, b.available);
  return {
    rewardsAvailable: b.available,
    commissionToDeduct,
    amount: b.available - commissionToDeduct,
    minimum: MIN_WITHDRAWAL(),
    canWithdraw: driver.onboardingType === "individual" && !!driver.bankDetails?.verified && b.available >= MIN_WITHDRAWAL(),
  };
};

export const listRewards = async (driver, { page = 1, limit = 20, status } = {}) => {
  page = Math.max(1, parseInt(page) || 1);
  limit = Math.min(100, Math.max(1, parseInt(limit) || 20));
  const match = { driverId: driver._id, ...(status ? { status } : {}) };
  const [items, total, balance, w, withdrawals] = await Promise.all([
    RiderReward.find(match).sort({ earnedAt: -1 }).skip((page - 1) * limit).limit(limit)
      .select("type title description amount status earnedAt periodKey withdrawalId").lean(),
    RiderReward.countDocuments(match),
    rewardBalance(driver._id),
    withdrawable(driver),
    RiderWithdrawal.find({ driverId: driver._id }).sort({ createdAt: -1 }).limit(10)
      .select("amount commissionDeducted amountSent status reference bank error createdAt completedAt").lean(),
  ]);
  return {
    balance,
    withdrawable: w,
    items: items.map((r) => ({ id: r._id, type: r.type, title: r.title, description: r.description, amount: r.amount, status: r.status, earnedAt: r.earnedAt })),
    recentWithdrawals: withdrawals.map((x) => ({ id: x._id, amount: x.amount, commissionDeducted: x.commissionDeducted, amountSent: x.amountSent, status: x.status, bank: x.bank, error: x.status === "failed" ? "The transfer failed. Your bonus is back in your balance; try again." : null, createdAt: x.createdAt, completedAt: x.completedAt })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
};

/** Withdraw all available rewards to the rider's verified bank account. */
export const withdrawRewards = async (driver) => {
  if (driver.onboardingType !== "individual") {
    throw new RiderError("Bonuses are for individual riders. Company riders are paid by their company.", 403, "INDIVIDUAL_ONLY");
  }
  const b = driver.bankDetails || {};
  if (!b.verified || !b.accountNumber || !b.bankCode) {
    throw new RiderError("Add and verify your bank account first", 400, "BANK_ACCOUNT_REQUIRED");
  }
  const { available } = await rewardBalance(driver._id);
  if (available < MIN_WITHDRAWAL()) {
    throw new RiderError(`You need at least ₦${MIN_WITHDRAWAL().toLocaleString()} in bonuses to withdraw`, 400, "BELOW_MINIMUM");
  }

  // Claim the rewards atomically: two requests can never take the same one.
  const withdrawal = await RiderWithdrawal.create({
    driverId: driver._id,
    amount: 0,
    status: "processing",
    bank: { bankName: b.bankName, accountLast4: String(b.accountNumber).slice(-4) },
  });
  await RiderReward.updateMany({ driverId: driver._id, status: "available" }, { $set: { status: "withdrawing", withdrawalId: withdrawal._id } });
  const claimed = await RiderReward.find({ withdrawalId: withdrawal._id, status: "withdrawing" }).select("amount").lean();
  const amount = claimed.reduce((a, r) => a + r.amount, 0);
  if (amount < MIN_WITHDRAWAL()) {
    await RiderReward.updateMany({ withdrawalId: withdrawal._id, status: "withdrawing" }, { $set: { status: "available", withdrawalId: null } });
    await RiderWithdrawal.deleteOne({ _id: withdrawal._id });
    throw new RiderError("Another withdrawal is already in progress", 409, "WITHDRAWAL_IN_PROGRESS");
  }

  // Cash commission the rider owes comes out first, as with job payouts.
  const deducted = await reserveCommission(driver._id, amount);
  const send = amount - deducted;
  const reference = `RIDERR-BONUS-${withdrawal._id}`;
  let result = { success: true, data: { transferCode: null, reference: null, status: "not_needed" } };
  if (send > 0) {
    result = await initiateTransfer({
      accountBank: b.bankCode,
      accountNumber: b.accountNumber,
      amount: send,
      beneficiaryName: b.accountName,
      reference,
      reason: "Riderr rider bonus",
    });
  }

  if (!result.success) {
    if (deducted) await releaseCommission(driver._id, deducted);
    await RiderReward.updateMany({ withdrawalId: withdrawal._id, status: "withdrawing" }, { $set: { status: "available", withdrawalId: null } });
    await RiderWithdrawal.updateOne({ _id: withdrawal._id }, { $set: { amount, status: "failed", error: result.message || "Transfer failed", completedAt: new Date() } });
    throw new RiderError("The transfer didn't go through. Your bonus is still in your balance; please try again later.", 502, "WITHDRAWAL_FAILED");
  }

  if (deducted) await allocateRecovered(driver._id, deducted, "payout", { rewardWithdrawalId: withdrawal._id });
  await RiderReward.updateMany({ withdrawalId: withdrawal._id, status: "withdrawing" }, { $set: { status: "paid" } });
  await RiderWithdrawal.updateOne(
    { _id: withdrawal._id },
    { $set: { amount, commissionDeducted: deducted, amountSent: send, status: "paid", reference: result.data.reference || reference, transferId: result.data.transferCode, completedAt: new Date() } }
  );
  return {
    withdrawalId: withdrawal._id,
    rewardsWithdrawn: amount,
    commissionDeducted: deducted,
    amountSent: send,
    bank: { bankName: b.bankName, accountLast4: String(b.accountNumber).slice(-4) },
    status: "paid",
  };
};

// ---------------------------------------------------------------------------
// referrals
// ---------------------------------------------------------------------------

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export const ensureReferralCode = async (driver) => {
  if (driver.referralCode) return driver.referralCode;
  for (let i = 0; i < 6; i++) {
    const code = "RDR" + Array.from(crypto.randomBytes(5), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
    try {
      const r = await Driver.updateOne({ _id: driver._id, referralCode: { $exists: false } }, { $set: { referralCode: code } });
      if (r.modifiedCount) return code;
      const d = await Driver.findById(driver._id).select("referralCode").lean();
      if (d?.referralCode) return d.referralCode;
    } catch (e) {
      if (e.code !== 11000) throw e; // code taken: try another
    }
  }
  throw new RiderError("Couldn't create a referral code. Please try again.", 500);
};

/** Link a new individual rider to whoever referred them. Returns the referrer id or null. */
export const findReferrer = async (code) => {
  const c = String(code || "").trim().toUpperCase();
  if (!/^RDR[A-Z0-9]{5}$/.test(c)) return null;
  const d = await Driver.findOne({ referralCode: c, onboardingType: "individual" }).select("_id").lean();
  return d?._id || null;
};

export const getReferralInfo = async (driver) => {
  const code = await ensureReferralCode(driver);
  const [referred, rewards, programme] = await Promise.all([
    Driver.countDocuments({ referredBy: driver._id }),
    RiderReward.aggregate([
      { $match: { driverId: driver._id, type: "referral", status: { $ne: "cancelled" } } },
      { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]),
    Incentive.findOne({ type: "referral", active: true, startsAt: { $lte: new Date() }, $or: [{ endsAt: null }, { endsAt: { $gt: new Date() } }] })
      .select("reward referralJobsRequired title endsAt").lean(),
  ]);
  const shareUrl = inviteUrl(code);
  return {
    code,
    shareUrl,
    shareMessage: `Ride with Riderr and earn on your own schedule. Sign up as a rider with my code ${code}: ${shareUrl}`,
    ridersReferred: referred,
    rewardsEarned: rewards[0]?.total || 0,
    rewardedReferrals: rewards[0]?.count || 0,
    currentProgramme: programme ? { title: programme.title, reward: programme.reward, jobsRequired: programme.referralJobsRequired, endsAt: programme.endsAt } : null,
  };
};

// ---------------------------------------------------------------------------
// admin
// ---------------------------------------------------------------------------

const validWindow = (w) => parseHHMM(w?.start) != null && parseHHMM(w?.end) != null && parseHHMM(w.start) !== parseHHMM(w.end) &&
  (!w.days || (Array.isArray(w.days) && w.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)));

const money = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) throw new RiderError(`${name} must be between 1 and ${MAX_AMOUNT.toLocaleString()}`, 400, "INVALID_INCENTIVE");
  return Math.round(n);
};

export const validateIncentive = (body = {}, existing = null) => {
  const merged = { ...(existing || {}), ...body };
  const out = {};
  const type = merged.type;
  if (!["challenge", "peak_pay", "referral"].includes(type)) throw new RiderError("type must be challenge, peak_pay or referral", 400, "INVALID_INCENTIVE");
  if (existing && body.type && body.type !== existing.type) throw new RiderError("type can't be changed", 400, "INVALID_INCENTIVE");
  if (!merged.title || String(merged.title).trim().length < 3) throw new RiderError("title is required", 400, "INVALID_INCENTIVE");
  out.type = type;
  out.title = String(merged.title).trim().slice(0, 100);
  out.description = merged.description ? String(merged.description).trim().slice(0, 500) : undefined;
  out.startsAt = merged.startsAt ? new Date(merged.startsAt) : new Date();
  out.endsAt = merged.endsAt ? new Date(merged.endsAt) : null;
  if (isNaN(out.startsAt) || (out.endsAt && isNaN(out.endsAt))) throw new RiderError("startsAt/endsAt must be dates", 400, "INVALID_INCENTIVE");
  if (out.endsAt && out.endsAt <= out.startsAt) throw new RiderError("endsAt must be after startsAt", 400, "INVALID_INCENTIVE");
  out.jobTypes = merged.jobTypes?.length ? merged.jobTypes : ["delivery", "ride"];
  if (!out.jobTypes.every((t) => ["delivery", "ride"].includes(t))) throw new RiderError("jobTypes can contain delivery and ride", 400, "INVALID_INCENTIVE");
  if (merged.zone && merged.zone.lat != null) {
    const z = merged.zone;
    if (!Number.isFinite(Number(z.lat)) || !Number.isFinite(Number(z.lng)) || !(Number(z.radiusKm) > 0 && Number(z.radiusKm) <= 50)) {
      throw new RiderError("zone needs lat, lng and radiusKm (up to 50)", 400, "INVALID_INCENTIVE");
    }
    out.zone = { name: z.name ? String(z.name).slice(0, 60) : undefined, lat: Number(z.lat), lng: Number(z.lng), radiusKm: Number(z.radiusKm) };
  } else out.zone = undefined;
  if (merged.active !== undefined) out.active = !!merged.active;

  if (type === "challenge") {
    out.target = Number(merged.target);
    if (!Number.isInteger(out.target) || out.target < 1 || out.target > 1000) throw new RiderError("target must be a whole number of jobs (1-1000)", 400, "INVALID_INCENTIVE");
    out.period = merged.period;
    if (!["daily", "weekly", "campaign"].includes(out.period)) throw new RiderError("period must be daily, weekly or campaign", 400, "INVALID_INCENTIVE");
    if (out.period === "campaign" && !out.endsAt) throw new RiderError("A campaign challenge needs endsAt", 400, "INVALID_INCENTIVE");
    out.daysOfWeek = Array.isArray(merged.daysOfWeek) ? merged.daysOfWeek : [];
    if (!out.daysOfWeek.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new RiderError("daysOfWeek must be 0 (Sunday) to 6", 400, "INVALID_INCENTIVE");
    out.reward = money(merged.reward, "reward");
  } else if (type === "peak_pay") {
    out.perJobBonus = money(merged.perJobBonus, "perJobBonus");
    if (!Array.isArray(merged.windows) || !merged.windows.length || !merged.windows.every(validWindow)) {
      throw new RiderError('windows must be a list like [{ "days": [5,6], "start": "17:00", "end": "21:00" }]', 400, "INVALID_INCENTIVE");
    }
    out.windows = merged.windows.map((w) => ({ days: w.days || [], start: w.start, end: w.end }));
    if (merged.dailyCapPerRider != null) {
      out.dailyCapPerRider = Number(merged.dailyCapPerRider);
      if (!Number.isInteger(out.dailyCapPerRider) || out.dailyCapPerRider < 1) throw new RiderError("dailyCapPerRider must be a whole number", 400, "INVALID_INCENTIVE");
    }
  } else {
    out.referralJobsRequired = Number(merged.referralJobsRequired);
    if (!Number.isInteger(out.referralJobsRequired) || out.referralJobsRequired < 1 || out.referralJobsRequired > 500) {
      throw new RiderError("referralJobsRequired must be a whole number (1-500)", 400, "INVALID_INCENTIVE");
    }
    out.reward = money(merged.reward, "reward");
  }
  return out;
};

export const cancelReward = async (rewardId, admin, reason) => {
  if (!reason || String(reason).trim().length < 3) throw new RiderError("A reason is required", 400, "REASON_REQUIRED");
  const r = await RiderReward.findOneAndUpdate(
    { _id: rewardId, status: "available" },
    { $set: { status: "cancelled", cancelledBy: admin._id, cancelReason: String(reason).trim() } },
    { new: true }
  );
  if (!r) throw new RiderError("Only rewards that haven't been withdrawn can be cancelled", 400, "NOT_CANCELLABLE");
  return r;
};
