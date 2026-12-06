// services/rider/dashboard.service.js
// The rider's earnings dashboard: today / this week / this month, with
// earnings per job and per active hour, bonuses, goals, pending money and
// the withdrawable bonus balance.
import mongoose from "mongoose";
import { getRiderEarnings } from "../payments/earnings.service.js";
import { getRiderBalance } from "../payments/riderWallet.service.js";
import { RiderReward } from "../../models/riderPrograms.model.js";
import { activeHours } from "./onlineTime.service.js";
import { evaluateIncentives, rewardBalance, withdrawable } from "./incentives.service.js";
import { lagosDayStart, lagosWeekStart, lagosParts, addDays } from "./common.js";

const round = (n) => Math.round((n || 0) * 100) / 100;

const bonusesBetween = async (driverId, from, to) => {
  const [r] = await RiderReward.aggregate([
    { $match: { driverId: new mongoose.Types.ObjectId(String(driverId)), status: { $ne: "cancelled" }, earnedAt: { $gte: from, $lt: to } } },
    { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
  ]);
  return { total: r?.total || 0, count: r?.count || 0 };
};

const block = async (driver, name, from, to) => {
  const [e, hours, bonuses] = await Promise.all([
    getRiderEarnings(driver, { from, to, period: name }),
    activeHours(driver._id, from, to),
    bonusesBetween(driver._id, from, to),
  ]);
  const total = e.netEarnings + bonuses.total;
  return {
    from,
    to,
    jobs: e.jobs.total,
    deliveries: e.jobs.deliveries,
    rides: e.jobs.rides,
    fares: e.fares,
    commission: e.commission,
    jobEarnings: e.netEarnings,
    bonuses: bonuses.total,
    totalEarnings: round(total),
    activeHours: hours,
    earningsPerJob: e.jobs.total ? round(e.netEarnings / e.jobs.total) : 0,
    earningsPerActiveHour: hours >= 0.1 ? round(total / hours) : null,
    cash: e.cash,
    inApp: e.inApp,
    daily: e.daily,
  };
};

const goal = (target, earned) =>
  target > 0 ? { target, earned: round(earned), remaining: round(Math.max(0, target - earned)), percent: Math.min(100, Math.round((earned / target) * 100)), reached: earned >= target } : null;

export const getDashboard = async (driver, now = new Date()) => {
  if (driver.onboardingType === "individual") await evaluateIncentives({ now, driverIds: [driver._id] }).catch(() => {});
  const dayStart = lagosDayStart(now);
  const weekStart = lagosWeekStart(now);
  const { dateKey } = lagosParts(now);
  const monthStart = lagosDayStart(new Date(Date.UTC(Number(dateKey.slice(0, 4)), Number(dateKey.slice(5, 7)) - 1, 1, 12)));
  const end = now;

  const [today, week, month, rewards, w] = await Promise.all([
    block(driver, "today", dayStart, end),
    block(driver, "this_week", weekStart, end),
    block(driver, "this_month", monthStart, end),
    rewardBalance(driver._id),
    withdrawable(driver),
  ]);
  const balance = await getRiderBalance(driver);
  const goals = driver.work?.goals || {};

  return {
    currency: "NGN",
    timezone: "Africa/Lagos",
    paidTo: driver.onboardingType !== "individual" && driver.companyId ? "company" : "rider",
    today,
    thisWeek: week,
    thisMonth: month,
    goals: { daily: goal(goals.daily || 0, today.totalEarnings), weekly: goal(goals.weekly || 0, week.totalEarnings) },
    // Money not in the rider's account yet.
    pending: {
      inBalance: month.inApp.inBalance,
      payoutsBeingSent: month.inApp.beingSent,
      payoutsFailed: month.inApp.failed,
      payoutsFailedJobs: month.inApp.failedJobs,
      awaitingCustomerConfirmation: month.inApp.awaitingCustomerConfirmation,
    },
    bonuses: rewards,
    withdrawable: w,
    // Job earnings you can withdraw (POST /api/driver/earnings/withdraw).
    earningsBalance: balance,
    commissionOwedNow: round(driver.commission?.owed),
    bankAccount: driver.bankDetails?.verified
      ? { bankName: driver.bankDetails.bankName, accountLast4: String(driver.bankDetails.accountNumber || "").slice(-4) }
      : null,
    notes: {
      jobPayouts: "In-app job earnings go into your Riderr balance after each job. Withdraw them to your bank any time (see earningsBalance).",
      withdrawable: "Bonuses build up here until you withdraw them.",
    },
  };
};
