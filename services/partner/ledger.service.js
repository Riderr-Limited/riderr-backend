// services/partner/ledger.service.js
// What each merchant owes Riderr (live mode only).
//
// The merchant collects the delivery fee from its shopper together with the
// goods, then pays Riderr. So Riderr records:
//   + the delivery fee, when a delivery is delivered
//   + a cancellation fee, when the merchant (or an admin) cancels after a rider
//     was assigned: 10% of the fee, or 20% after pickup (the customer app's rule)
//   - each payment the merchant makes (an admin records it)
//   +/- admin adjustments
// The balance is always the sum of the entries, so it can't drift.
//
// Two ways to pay (partner.billing.mode, set by an admin):
//   prepaid  (default) the merchant tops up first (online in the portal,
//            services/partner/payment.service.js). Each new live order must
//            fit in the balance left after the fees of orders in progress,
//            else 402 INSUFFICIENT_BALANCE. Riderr is never owed money.
//   postpaid the merchant pays afterwards, up to billing.creditLimit
//            (0 = no limit), else 402 CREDIT_LIMIT_REACHED.
// Either way the fee is entered when the delivery is delivered, and online
// payments are entered automatically as settlements.
// Failed deliveries are not charged automatically (no rule decided yet); an
// admin can add an adjustment.
import mongoose from "mongoose";
import PartnerLedgerEntry from "../../models/partnerLedger.model.js";
import PartnerInvoice from "../../models/partnerInvoice.model.js";
import { nextPeriodEnd } from "./billingPeriods.js";
import Delivery from "../../models/delivery.models.js";
import { MerchantError, pageParams, pagination } from "./common.js";

export const OPEN_STATUSES = ["created", "assigned", "picked_up", "rescue_requested", "delivered"];

/** The customer app's cancellation fee rule, applied to merchant orders. */
export const cancellationFeeFor = (status, fee) => {
  if (status === "picked_up" || status === "rescue_requested") return Math.round((fee || 0) * 0.2);
  if (status === "assigned") return Math.round((fee || 0) * 0.1);
  return 0;
};

const oid = (id) => new mongoose.Types.ObjectId(String(id));

/** Add an entry. Entries with a key are added once: returns null if it already exists. */
export const addEntry = async (entry) => {
  try {
    return await PartnerLedgerEntry.create(entry);
  } catch (e) {
    if (e?.code === 11000 && entry.key) return null;
    throw e;
  }
};

/** The merchant's balance and totals. owed > 0: the merchant owes Riderr. */
export const getBalance = async (partnerId) => {
  const rows = await PartnerLedgerEntry.aggregate([
    { $match: { partnerId: oid(partnerId) } },
    { $group: { _id: "$type", total: { $sum: "$amount" }, count: { $sum: 1 } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  const total = (t) => by[t]?.total || 0;
  const owed = rows.reduce((s, r) => s + r.total, 0);
  return {
    owed: Math.round(owed * 100) / 100,
    currency: "NGN",
    totals: {
      deliveryFees: total("delivery_fee"),
      deliveriesCharged: by.delivery_fee?.count || 0,
      cancellationFees: total("cancellation_fee"),
      settled: -total("settlement"),
      adjustments: total("adjustment"),
    },
  };
};

/** Fees of the merchant's live orders that are still in progress (charged once delivered). */
export const getOpenExposure = async (partnerId) => {
  const [r] = await Delivery.aggregate([
    { $match: { partnerId: oid(partnerId), source: "partner_api", status: { $in: OPEN_STATUSES } } },
    { $group: { _id: null, total: { $sum: "$fare.totalFare" }, count: { $sum: 1 } } },
  ]);
  return { amount: r?.total || 0, count: r?.count || 0 };
};

export const billingMode = (partner) => (partner.billing?.mode === "postpaid" ? "postpaid" : "prepaid");

const round2 = (n) => Math.round(n * 100) / 100;

/** Postpaid: invoices still to pay, and the current period so far. */
const postpaidSummary = async (partner) => {
  const period = partner.billing?.period || "monthly";
  const [openInvoices, [current]] = await Promise.all([
    PartnerInvoice.find({ partnerId: partner._id, status: "open" }).select("total amountPaid dueDate").lean(),
    PartnerLedgerEntry.aggregate([
      { $match: { partnerId: oid(partner._id), invoiceId: null, type: { $in: ["delivery_fee", "cancellation_fee", "adjustment"] }, createdAt: { $gte: partner.billing?.postpaidSince || new Date(0) } } },
      { $group: { _id: null, total: { $sum: "$amount" }, deliveries: { $sum: { $cond: [{ $eq: ["$type", "delivery_fee"] }, 1, 0] } } } },
    ]),
  ]);
  const due = (i) => Math.max(0, i.total - (i.amountPaid || 0));
  const now = new Date();
  return {
    period,
    paymentTermsDays: partner.billing?.paymentTermsDays ?? 7,
    currentPeriod: { charges: round2(current?.total || 0), deliveries: current?.deliveries || 0, invoiceOn: nextPeriodEnd(period) },
    invoicesDue: round2(openInvoices.reduce((s, i) => s + due(i), 0)),
    overdue: round2(openInvoices.filter((i) => new Date(i.dueDate) < now).reduce((s, i) => s + due(i), 0)),
    openInvoices: openInvoices.length,
  };
};

/** Everything the portal and admins show about a merchant's money. */
export const getBillingSummary = async (partner) => {
  const [balance, open] = await Promise.all([getBalance(partner._id), getOpenExposure(partner._id)]);
  const creditLimit = partner.billing?.creditLimit || 0;
  const mode = billingMode(partner);
  return {
    ...(mode === "postpaid" ? { postpaid: await postpaidSummary(partner) } : {}),
    mode,
    ...balance,
    // Prepaid: money paid in and not yet used (negative = the merchant owes).
    balance: round2(-balance.owed),
    // Prepaid: what new orders can still use, after reserving the fees of orders in progress.
    available: mode === "prepaid" ? round2(Math.max(0, -balance.owed - open.amount)) : null,
    inProgress: { orders: open.count, fees: open.amount },
    creditLimit: mode === "postpaid" ? creditLimit : 0,
    creditAvailable: mode === "postpaid" && creditLimit > 0 ? Math.max(0, creditLimit - balance.owed - open.amount) : null,
  };
};

/** Refuse a new live order the merchant can't pay for (prepaid balance or credit limit). */
export const assertCanPay = async (partner, newFee) => {
  if (billingMode(partner) === "prepaid") {
    const [{ owed }, open] = await Promise.all([getBalance(partner._id), getOpenExposure(partner._id)]);
    const available = round2(-owed - open.amount);
    if (available < newFee) {
      throw new MerchantError(402, "INSUFFICIENT_BALANCE", "Your Riderr balance is too low for this delivery. Top up in the developer portal, then try again.", {
        balance: round2(-owed),
        inProgressFees: open.amount,
        available: Math.max(0, available),
        fee: newFee,
        topUpNeeded: Math.ceil(newFee - Math.max(0, available)),
      });
    }
    return;
  }
  return assertWithinCreditLimit(partner, newFee);
};

/** Refuse a new live order that would go past the merchant's credit limit. */
export const assertWithinCreditLimit = async (partner, newFee) => {
  const limit = partner.billing?.creditLimit || 0;
  if (!limit) return;
  const [{ owed }, open] = await Promise.all([getBalance(partner._id), getOpenExposure(partner._id)]);
  if (owed + open.amount + newFee > limit) {
    throw new MerchantError(402, "CREDIT_LIMIT_REACHED", "Your Riderr balance has reached its limit. Pay what you owe to send more deliveries.", {
      owed,
      inProgressFees: open.amount,
      creditLimit: limit,
    });
  }
};

export const recordDeliveryFee = (d) =>
  addEntry({
    partnerId: d.partnerId,
    type: "delivery_fee",
    amount: d.fare?.totalFare || 0,
    deliveryId: d._id,
    referenceId: d.referenceId,
    merchantOrderRef: d.partnerOrderRef || null,
    key: `delivery_fee:${d._id}`,
    description: `Delivery ${d.referenceId}${d.partnerOrderRef ? ` (order ${d.partnerOrderRef})` : ""}`,
  });

export const recordCancellationFee = (d, fee) =>
  fee > 0
    ? addEntry({
        partnerId: d.partnerId,
        type: "cancellation_fee",
        amount: fee,
        deliveryId: d._id,
        referenceId: d.referenceId,
        merchantOrderRef: d.partnerOrderRef || null,
        key: `cancellation_fee:${d._id}`,
        description: `Cancelled delivery ${d.referenceId}${d.partnerOrderRef ? ` (order ${d.partnerOrderRef})` : ""}`,
      })
    : Promise.resolve(null);

/** An admin records money the merchant paid Riderr. */
export const recordSettlement = async (partnerId, { amount, paymentReference, paidAt, note }, adminUserId) => {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) throw new MerchantError(400, "VALIDATION_FAILED", "amount must be more than 0");
  const when = paidAt ? new Date(paidAt) : new Date();
  if (Number.isNaN(when.getTime())) throw new MerchantError(400, "VALIDATION_FAILED", "paidAt must be a date");
  return PartnerLedgerEntry.create({
    partnerId,
    type: "settlement",
    amount: -Math.round(n * 100) / 100,
    paymentReference: paymentReference ? String(paymentReference).slice(0, 120) : null,
    paidAt: when,
    note: note ? String(note).slice(0, 500) : null,
    description: "Payment received",
    createdBy: adminUserId,
  });
};

/** An admin corrects the balance: positive adds to what the merchant owes, negative takes away. */
export const recordAdjustment = async (partnerId, { amount, note, deliveryId }, adminUserId) => {
  const n = Number(amount);
  if (!Number.isFinite(n) || n === 0) throw new MerchantError(400, "VALIDATION_FAILED", "amount must be a non-zero number (negative to reduce what the merchant owes)");
  if (!note || !String(note).trim()) throw new MerchantError(400, "VALIDATION_FAILED", "note is required: say why");
  let delivery = null;
  if (deliveryId) {
    delivery = await Delivery.findOne({ _id: deliveryId, partnerId }).select("referenceId partnerOrderRef").lean();
    if (!delivery) throw new MerchantError(404, "DELIVERY_NOT_FOUND", "That delivery isn't one of this merchant's");
  }
  return PartnerLedgerEntry.create({
    partnerId,
    type: "adjustment",
    amount: Math.round(n * 100) / 100,
    deliveryId: delivery?._id || null,
    referenceId: delivery?.referenceId || null,
    merchantOrderRef: delivery?.partnerOrderRef || null,
    note: String(note).slice(0, 500),
    description: "Adjustment by Riderr",
    createdBy: adminUserId,
  });
};

export const entryView = (e) => ({
  id: String(e._id),
  type: e.type,
  amount: e.amount,
  currency: e.currency || "NGN",
  description: e.description,
  deliveryId: e.deliveryId ? String(e.deliveryId) : null,
  referenceId: e.referenceId || null,
  merchantOrderRef: e.merchantOrderRef || null,
  paymentReference: e.paymentReference || null,
  paidAt: e.paidAt || null,
  note: e.note || null,
  createdAt: e.createdAt,
});

/** The statement: entries newest first, with filters. */
export const listEntries = async (partnerId, query = {}) => {
  const { page, limit, skip } = pageParams(query, 200);
  const filter = { partnerId };
  if (query.type) filter.type = { $in: String(query.type).split(",") };
  if (query.from || query.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = new Date(query.from);
    if (query.to) filter.createdAt.$lte = new Date(query.to);
    if (Object.values(filter.createdAt).some((d) => Number.isNaN(d.getTime()))) {
      throw new MerchantError(400, "VALIDATION_FAILED", "from and to must be dates (YYYY-MM-DD)");
    }
  }
  const [rows, total] = await Promise.all([
    PartnerLedgerEntry.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PartnerLedgerEntry.countDocuments(filter),
  ]);
  return { entries: rows.map(entryView), pagination: pagination(total, page, limit) };
};

/** Every merchant's balance, most owed first (admin). */
export const listBalances = async () => {
  const rows = await PartnerLedgerEntry.aggregate([
    { $group: { _id: "$partnerId", owed: { $sum: "$amount" }, lastEntryAt: { $max: "$createdAt" } } },
    { $sort: { owed: -1 } },
  ]);
  return rows.map((r) => ({ partnerId: String(r._id), owed: Math.round(r.owed * 100) / 100, lastEntryAt: r.lastEntryAt }));
};
