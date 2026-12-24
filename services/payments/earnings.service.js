// services/payments/earnings.service.js
// A rider's earnings, worked out from the Payment records (the actual money),
// for deliveries AND rides:
//
//   fare            what the customer paid
//   commission      Riderr's share (platformFee)
//   riderShare      fare - commission (Payment.companyAmount)
//
// In-app jobs: an individual rider's share goes into their Riderr balance and
// they withdraw it (riderWallet.service.js); a company rider's share is paid
// to the company. Any cash commission owed is deducted when the money is sent.
// Cash jobs: the rider collected the whole fare in cash and owes the commission.
import mongoose from "mongoose";
import Payment from "../../models/payments.models.js";
import Ride from "../../models/ride.model.js";
import Delivery from "../../models/delivery.models.js";

const OPEN_REFUND = ["pending", "processing", "refunded"];

/** { from, to, period } from ?period=today|week|month|year|all or ?startDate&endDate. */
export const periodRange = ({ period = "month", startDate, endDate } = {}) => {
  const to = endDate ? new Date(endDate) : new Date();
  if (startDate) {
    const from = new Date(startDate);
    if (!isNaN(from) && !isNaN(to)) {
      if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) to.setHours(23, 59, 59, 999); // whole end day
      return { from, to, period: "custom" };
    }
  }
  const from = new Date();
  switch (period) {
    case "today": from.setHours(0, 0, 0, 0); break;
    case "week": from.setDate(from.getDate() - 7); break;
    case "year": from.setFullYear(from.getFullYear() - 1); break;
    case "all": return { from: new Date(0), to, period: "all" };
    default: from.setMonth(from.getMonth() - 1); period = "month";
  }
  return { from, to, period };
};

// A finished, paid job belonging to this rider (not a commission payment,
// not refunded to the customer).
const jobMatch = (driverId, { from, to } = {}) => ({
  driverId: new mongoose.Types.ObjectId(String(driverId)),
  status: "successful",
  purpose: { $ne: "commission" },
  "refund.status": { $nin: OPEN_REFUND },
  ...(from || to
    ? { $expr: { $and: [
        ...(from ? [{ $gte: [{ $ifNull: ["$paidAt", "$createdAt"] }, from] }] : []),
        ...(to ? [{ $lte: [{ $ifNull: ["$paidAt", "$createdAt"] }, to] }] : []),
      ] } }
    : {}),
});

const isCash = { $eq: ["$paymentMethod", "cash"] };
const payoutIs = (s) => ({ $eq: [{ $ifNull: ["$metadata.payoutStatus", "none"] }, s] });
const sumIf = (cond, value) => ({ $sum: { $cond: [cond, value, 0] } });
// In an individual rider's balance: added after the job, or an older automatic
// payout that failed (a timed-out one is being checked instead).
const inBalance = {
  $and: [
    { $eq: [{ $ifNull: ["$companyId", null] }, null] },
    { $or: [
      payoutIs("available"),
      { $and: [payoutIs("failed"), { $ne: [{ $ifNull: ["$metadata.payoutFailureCode", ""] }, "PAYOUT_TIMEOUT"] }] },
    ] },
  ],
};
const round = (n) => Math.round((n || 0) * 100) / 100;

/** Totals, daily breakdown and payout position for one rider. */
export const getRiderEarnings = async (driver, range = {}) => {
  const [agg] = await Payment.aggregate([
    { $match: jobMatch(driver._id, range) },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              jobs: { $sum: 1 },
              deliveries: sumIf({ $eq: [{ $ifNull: ["$rideId", null] }, null] }, 1),
              rides: sumIf({ $ne: [{ $ifNull: ["$rideId", null] }, null] }, 1),
              fares: { $sum: "$amount" },
              commission: { $sum: { $ifNull: ["$platformFee", 0] } },
              riderShare: { $sum: { $ifNull: ["$companyAmount", 0] } },

              appJobs: sumIf({ $not: [isCash] }, 1),
              appShare: sumIf({ $not: [isCash] }, "$companyAmount"),
              paidOut: sumIf({ $and: [{ $not: [isCash] }, payoutIs("paid")] }, { $ifNull: ["$metadata.amountTransferred", "$companyAmount"] }),
              deductedFromPayouts: sumIf({ $and: [{ $not: [isCash] }, payoutIs("paid")] }, { $ifNull: ["$metadata.commissionDeducted", 0] }),
              payoutProcessing: sumIf({ $and: [{ $not: [isCash] }, payoutIs("processing")] }, "$companyAmount"),
              inBalance: sumIf({ $and: [{ $not: [isCash] }, inBalance] }, "$companyAmount"),
              inBalanceJobs: sumIf({ $and: [{ $not: [isCash] }, inBalance] }, 1),
              payoutFailed: sumIf({ $and: [{ $not: [isCash] }, payoutIs("failed"), { $not: [inBalance] }] }, "$companyAmount"),
              payoutFailedJobs: sumIf({ $and: [{ $not: [isCash] }, payoutIs("failed"), { $not: [inBalance] }] }, 1),
              awaitingCompletion: sumIf({ $and: [{ $not: [isCash] }, payoutIs("none")] }, "$companyAmount"),

              cashJobs: sumIf(isCash, 1),
              cashCollected: sumIf(isCash, "$amount"),
              cashCommission: sumIf(isCash, { $ifNull: ["$platformFee", 0] }),
            },
          },
        ],
        daily: [
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: { $ifNull: ["$paidAt", "$createdAt"] }, timezone: "Africa/Lagos" } },
              jobs: { $sum: 1 },
              fares: { $sum: "$amount" },
              commission: { $sum: { $ifNull: ["$platformFee", 0] } },
              earnings: { $sum: { $ifNull: ["$companyAmount", 0] } },
              cash: sumIf(isCash, "$amount"),
              inApp: sumIf({ $not: [isCash] }, "$companyAmount"),
            },
          },
          { $sort: { _id: 1 } },
        ],
      },
    },
  ]);

  const t = agg.totals[0] || {};
  const n = (k) => round(t[k]);
  const owed = round(driver.commission?.owed);
  const paysCompany = driver.onboardingType !== "individual" && !!driver.companyId;

  return {
    period: { from: range.from, to: range.to, name: range.period },
    currency: "NGN",
    paidTo: paysCompany ? "company" : "rider",
    jobs: { total: t.jobs || 0, deliveries: t.deliveries || 0, rides: t.rides || 0 },
    // Only what the rider receives (Riderr's commission is never shown).
    netEarnings: n("riderShare"),
    inApp: {
      jobs: t.appJobs || 0,
      earned: n("appShare"),
      paidToBank: n("paidOut"),
      commissionDeductedFromPayouts: n("deductedFromPayouts"),
      inBalance: n("inBalance"),
      inBalanceJobs: t.inBalanceJobs || 0,
      beingSent: n("payoutProcessing"),
      failed: n("payoutFailed"),
      failedJobs: t.payoutFailedJobs || 0,
      awaitingCustomerConfirmation: n("awaitingCompletion"),
    },
    cash: {
      jobs: t.cashJobs || 0,
      collected: n("cashCollected"),
      commissionCharged: n("cashCommission"),
    },
    // Right now, not just in this period.
    commissionOwedNow: owed,
    bankAccount: driver.bankDetails?.verified
      ? { bankName: driver.bankDetails.bankName, accountLast4: String(driver.bankDetails.accountNumber || "").slice(-4) }
      : null,
    daily: agg.daily.map((d) => ({
      date: d._id,
      jobs: d.jobs,
      earnings: round(d.earnings),
      cash: round(d.cash),
      inApp: round(d.inApp),
    })),
  };
};

const isInBalance = (p) =>
  !p.companyId && (p.metadata?.payoutStatus === "available" || (p.metadata?.payoutStatus === "failed" && p.metadata?.payoutFailureCode !== "PAYOUT_TIMEOUT"));

const payoutLabel = (p) => {
  if (p.paymentMethod === "cash") return "cash_collected";
  if (isInBalance(p)) return "in_balance";
  return p.metadata?.payoutStatus || "awaiting_customer_confirmation";
};

/** One line per job, newest first. */
export const getRiderEarningsHistory = async (driver, { page = 1, limit = 20, type, method, ...range } = {}) => {
  page = Math.max(1, parseInt(page) || 1);
  limit = Math.min(100, Math.max(1, parseInt(limit) || 20));
  const match = jobMatch(driver._id, range.from ? range : {});
  if (type === "ride") match.rideId = { $ne: null };
  if (type === "delivery") match.rideId = null;
  if (method === "cash") match.paymentMethod = "cash";
  if (method === "app") match.paymentMethod = { $ne: "cash" };

  const [items, total] = await Promise.all([
    Payment.find(match)
      .sort({ paidAt: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("amount platformFee companyAmount companyId paymentMethod paidAt createdAt deliveryId rideId metadata.payoutStatus metadata.payoutError metadata.payoutRequiresAction metadata.payoutFailureCode metadata.payoutFailureMessage metadata.payoutNextRetryAt metadata.amountTransferred metadata.commissionDeducted metadata.settlementReference metadata.commissionStatus metadata.commissionOwed metadata.commissionPaid metadata.payee escrowDetails.settlementDate")
      .lean(),
    Payment.countDocuments(match),
  ]);

  // Job details looked up separately, so a missing job never changes the type.
  const fields = "referenceId pickup.address dropoff.address";
  const ids = (k) => items.map((p) => p[k]).filter(Boolean);
  const [rides, deliveries] = await Promise.all([
    Ride.find({ _id: { $in: ids("rideId") } }).select(fields).lean(),
    Delivery.find({ _id: { $in: ids("deliveryId") } }).select(fields).lean(),
  ]);
  const byId = new Map([...rides, ...deliveries].map((j) => [String(j._id), j]));

  return {
    items: items.map((p) => {
      const job = byId.get(String(p.rideId || p.deliveryId));
      const cash = p.paymentMethod === "cash";
      return {
        paymentId: p._id,
        type: p.rideId ? "ride" : "delivery",
        jobId: job?._id || p.rideId || p.deliveryId || null,
        referenceId: job?.referenceId || null,
        from: job?.pickup?.address || null,
        to: job?.dropoff?.address || null,
        date: p.paidAt || p.createdAt,
        method: cash ? "cash" : "app",
        earnings: p.companyAmount || 0,
        // Cash: the rider collected the full amount and owes the commission.
        ...(cash ? { collectedInCash: p.amount, commissionOwed: p.platformFee || 0 } : {}),
        payout: cash
          ? {
              status: "cash_collected",
              commissionStatus: p.metadata?.commissionStatus || null,
              commissionStillOwed: Math.max(0, (p.metadata?.commissionOwed || 0) - (p.metadata?.commissionPaid || 0)),
            }
          : {
              status: payoutLabel(p),
              paidTo: p.metadata?.payee?.type || null,
              amountSent: p.metadata?.amountTransferred ?? null,
              commissionDeducted: p.metadata?.commissionDeducted || 0,
              sentAt: p.escrowDetails?.settlementDate || null,
              reference: p.metadata?.settlementReference || null,
              withdraw: isInBalance(p) ? "POST /api/driver/earnings/withdraw" : null,
              problem: p.metadata?.payoutStatus === "failed" && !isInBalance(p)
                ? (p.metadata?.payoutFailureMessage ||
                   (p.metadata?.payoutRequiresAction === "rider_add_bank_account" ? "Add your bank account to receive this payout" : "This payout didn't go through. We'll try again automatically."))
                : null,
              problemCode: p.metadata?.payoutStatus === "failed" && !isInBalance(p) ? p.metadata?.payoutFailureCode || "PAYOUT_FAILED" : null,
              action: p.metadata?.payoutStatus === "failed" && !isInBalance(p) ? p.metadata?.payoutRequiresAction || null : null,
              nextRetryAt: p.metadata?.payoutStatus === "failed" && !isInBalance(p) ? p.metadata?.payoutNextRetryAt || null : null,
            },
      };
    }),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
};
