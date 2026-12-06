// models/riderPrograms.model.js
// Rider incentives (challenges, peak pay, referrals), the rewards riders earn
// from them, reward withdrawals, and online sessions (for earnings per hour).
// See services/rider/*.js and RIDERR_APP_API.md.
import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

const timeWindow = new mongoose.Schema(
  {
    days: [{ type: Number, min: 0, max: 6 }], // 0 = Sunday; empty = every day
    start: { type: String, required: true }, // "HH:mm", Nigeria time
    end: { type: String, required: true },
  },
  { _id: false }
);

// A programme an admin sets up.
const incentiveSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    type: { type: String, enum: ["challenge", "peak_pay", "referral"], required: true },
    jobTypes: { type: [String], enum: ["delivery", "ride"], default: ["delivery", "ride"] },

    // challenge: complete `target` jobs in each `period` and earn `reward`
    target: Number,
    period: { type: String, enum: ["daily", "weekly", "campaign"] },
    daysOfWeek: [{ type: Number, min: 0, max: 6 }], // e.g. [0, 6] = weekend only

    // peak_pay: `perJobBonus` for each job completed inside `windows`
    perJobBonus: Number,
    windows: [timeWindow],
    dailyCapPerRider: Number, // max peak-pay rewards per rider per day

    // referral: the referrer earns `reward` once the new rider completes `referralJobsRequired` jobs
    referralJobsRequired: Number,

    reward: Number, // challenge and referral reward (NGN)

    // Optional area: only jobs picked up inside it count.
    zone: { name: String, lat: Number, lng: Number, radiusKm: Number },

    startsAt: { type: Date, required: true },
    endsAt: { type: Date, default: null },
    active: { type: Boolean, default: true },
    createdBy: { type: ObjectId, ref: "User" },
  },
  { timestamps: true }
);
incentiveSchema.index({ active: 1, startsAt: 1, endsAt: 1 });

// A reward a rider has earned. Unique per (rider, incentive, periodKey), so
// re-running the evaluation never pays twice. periodKey is the day ("2026-12-01"),
// week ("W2026-11-30"), "campaign", a job id (peak pay) or a referred rider id.
const riderRewardSchema = new mongoose.Schema(
  {
    driverId: { type: ObjectId, ref: "Driver", required: true, index: true },
    incentiveId: { type: ObjectId, ref: "Incentive", required: true },
    type: { type: String, enum: ["challenge", "peak_pay", "referral"], required: true },
    periodKey: { type: String, required: true },
    title: String,
    description: String,
    amount: { type: Number, required: true, min: 0 },
    jobs: [{ type: ObjectId }],
    jobId: ObjectId,
    referredDriverId: { type: ObjectId, ref: "Driver" },
    // available -> withdrawing -> paid; or cancelled by an admin
    status: { type: String, enum: ["available", "withdrawing", "paid", "cancelled"], default: "available", index: true },
    withdrawalId: { type: ObjectId, ref: "RiderWithdrawal", default: null },
    earnedAt: { type: Date, default: Date.now },
    cancelledBy: { type: ObjectId, ref: "User" },
    cancelReason: String,
  },
  { timestamps: true }
);
riderRewardSchema.index({ driverId: 1, incentiveId: 1, periodKey: 1 }, { unique: true });

const riderWithdrawalSchema = new mongoose.Schema(
  {
    driverId: { type: ObjectId, ref: "Driver", required: true, index: true },
    // "bonus": rewards (POST /driver/rewards/withdraw); "earnings": job
    // earnings the rider asked for (POST /driver/earnings/withdraw).
    kind: { type: String, enum: ["bonus", "earnings"], default: "bonus", index: true },
    amount: { type: Number, required: true }, // rewards or earnings claimed
    jobs: { type: Number, default: 0 }, // earnings: how many jobs it covers
    paymentIds: [{ type: ObjectId, ref: "Payment" }], // earnings: the jobs' payments
    commissionDeducted: { type: Number, default: 0 },
    amountSent: { type: Number, default: 0 },
    // unsure: the transfer timed out and may have gone; an admin checks Flutterwave.
    status: { type: String, enum: ["processing", "paid", "failed", "unsure"], default: "processing" },
    failureCode: String,
    confirmedAt: Date, // Flutterwave's webhook confirmed the transfer
    resolvedBy: { type: ObjectId, ref: "User" }, // admin who settled an "unsure" one
    reference: String,
    transferId: String,
    error: String,
    bank: { bankName: String, accountLast4: String },
    completedAt: Date,
  },
  { timestamps: true }
);

// Time a rider was online and taking offers (not paused, app active).
const onlineSessionSchema = new mongoose.Schema(
  {
    driverId: { type: ObjectId, ref: "Driver", required: true },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
onlineSessionSchema.index({ driverId: 1, startedAt: -1 });
onlineSessionSchema.index({ endedAt: 1 });

export const Incentive = mongoose.models.Incentive || mongoose.model("Incentive", incentiveSchema);
export const RiderReward = mongoose.models.RiderReward || mongoose.model("RiderReward", riderRewardSchema);
export const RiderWithdrawal = mongoose.models.RiderWithdrawal || mongoose.model("RiderWithdrawal", riderWithdrawalSchema);
export const RiderOnlineSession = mongoose.models.RiderOnlineSession || mongoose.model("RiderOnlineSession", onlineSessionSchema);
