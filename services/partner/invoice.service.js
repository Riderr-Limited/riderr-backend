// services/partner/invoice.service.js
// Postpaid merchants: Riderr records each charge as it happens (ledger), and
// at the end of each billing period (weekly: Monday-Sunday; monthly: calendar
// month; Lagos time) issues an invoice for the period's charges, due
// billing.paymentTermsDays later.
//
// Payments (online from the portal, or recorded by an admin) are applied to
// the oldest invoices first. An invoice past its due date and not fully paid
// is overdue: the merchant can't send new live orders until it's paid.
//
//   generateInvoice   one invoice for a merchant's uninvoiced charges
//   applyPayments     recompute what each invoice has been paid
//   runInvoicing      the daily job: issue due invoices, tell merchants
import mongoose from "mongoose";
import crypto from "crypto";
import Partner from "../../models/partner.model.js";
import PartnerInvoice from "../../models/partnerInvoice.model.js";
import PartnerLedgerEntry from "../../models/partnerLedger.model.js";
import { sendNotification } from "../../utils/notification.js";
import { sendEmail } from "../email.service.js";
import { getBalance, entryView } from "./ledger.service.js";
import { MerchantError, pageParams, pagination, isObjectId } from "./common.js";
import { lastPeriodEnd, LAGOS_OFFSET_MS, DAY } from "./billingPeriods.js";

export const CHARGE_TYPES = ["delivery_fee", "cancellation_fee", "adjustment"];
const round2 = (n) => Math.round(n * 100) / 100;
const naira = (n) => `₦${Math.round(n).toLocaleString()}`;

const oid = (id) => new mongoose.Types.ObjectId(String(id));

export const invoiceView = (inv) => {
  const amountDue = round2(Math.max(0, inv.total - (inv.amountPaid || 0)));
  const overdue = inv.status === "open" && amountDue > 0 && new Date(inv.dueDate) < new Date();
  return {
    id: String(inv._id),
    partnerId: String(inv.partnerId),
    number: inv.number,
    periodStart: inv.periodStart,
    periodEnd: inv.periodEnd,
    issuedAt: inv.issuedAt,
    dueDate: inv.dueDate,
    totals: inv.totals,
    total: inv.total,
    amountPaid: inv.amountPaid || 0,
    amountDue,
    status: overdue ? "overdue" : inv.status,
    paidAt: inv.paidAt || null,
    currency: "NGN",
  };
};

/** Charges from the postpaid start that aren't on an invoice yet. */
const uninvoicedFilter = (partner, before = null) => ({
  partnerId: partner._id,
  invoiceId: null,
  type: { $in: CHARGE_TYPES },
  createdAt: { $gte: partner.billing?.postpaidSince || new Date(0), ...(before ? { $lt: before } : {}) },
});

/** Sum of the charges not invoiced yet (the current period so far). */
export const uninvoicedCharges = async (partner) => {
  const [r] = await PartnerLedgerEntry.aggregate([{ $match: { ...uninvoicedFilter(partner), partnerId: oid(partner._id) } }, { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }]);
  return { amount: round2(r?.total || 0), count: r?.count || 0 };
};

/**
 * Apply payments to invoices, oldest first. What the merchant owes overall,
 * minus the charges not invoiced yet, is what its invoices still owe: that
 * amount sits on the newest invoices.
 */
export const applyPayments = async (partnerOrId) => {
  const partner = partnerOrId?.billing ? partnerOrId : await Partner.findById(partnerOrId);
  if (!partner) return;
  const invoices = await PartnerInvoice.find({ partnerId: partner._id }).sort({ issuedAt: -1, _id: -1 });
  if (!invoices.length) return;
  const [{ owed }, pending] = await Promise.all([getBalance(partner._id), uninvoicedCharges(partner)]);
  let unpaid = Math.max(0, round2(owed - pending.amount));
  const now = new Date();
  for (const inv of invoices) {
    const due = Math.max(0, inv.total);
    const stillOwed = Math.min(due, unpaid);
    unpaid = round2(unpaid - stillOwed);
    const amountPaid = round2(due - stillOwed);
    const status = stillOwed > 0.005 ? "open" : "paid";
    if (inv.amountPaid !== amountPaid || inv.status !== status) {
      inv.amountPaid = amountPaid;
      if (status === "paid" && inv.status !== "paid") inv.paidAt = now;
      if (status === "open") inv.paidAt = null;
      inv.status = status;
      await inv.save();
    }
  }
};

const tellMerchant = async (partner, title, message) => {
  try {
    if (partner.ownerUserId) await sendNotification({ userId: partner.ownerUserId, type: "system", title, message, data: { type: "merchant_invoice" } });
    if (partner.contactEmail) {
      await sendEmail(partner.contactEmail, `Riderr: ${title}`, `<p>Hello ${partner.contactName || ""},</p><p>${message}</p><p>The Riderr team</p>`, `Hello ${partner.contactName || ""},\n\n${message}\n\nThe Riderr team`);
    }
  } catch (e) {
    console.error("Merchant invoice notification failed:", e.message);
  }
};

const fmtDate = (d) => new Date(new Date(d).getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);

/**
 * Invoice a merchant's uninvoiced charges up to periodEnd.
 * Returns the invoice, or null when there was nothing to invoice.
 */
export const generateInvoice = async (partner, { periodEnd = new Date(), adminUserId = null } = {}) => {
  const entries = await PartnerLedgerEntry.find(uninvoicedFilter(partner, periodEnd)).sort({ createdAt: 1 }).select("_id type amount createdAt").lean();
  const markThrough = () => Partner.updateOne({ _id: partner._id }, { $max: { "billing.lastInvoicedThrough": periodEnd } });
  if (!entries.length) {
    await markThrough();
    return null;
  }
  const sum = (t) => round2(entries.filter((e) => e.type === t).reduce((s, e) => s + e.amount, 0));
  const totals = {
    deliveries: entries.filter((e) => e.type === "delivery_fee").length,
    deliveryFees: sum("delivery_fee"),
    cancellationFees: sum("cancellation_fee"),
    adjustments: sum("adjustment"),
  };
  const total = round2(totals.deliveryFees + totals.cancellationFees + totals.adjustments);
  const last = partner.billing?.lastInvoicedThrough;
  const periodStart = last && last < entries[0].createdAt ? last : entries[0].createdAt;
  const terms = partner.billing?.paymentTermsDays ?? 7;
  const issuedAt = new Date();
  const number = `INV-${fmtDate(issuedAt).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

  let invoice;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      [invoice] = await PartnerInvoice.create(
        [{ partnerId: partner._id, number, periodStart, periodEnd, issuedAt, dueDate: new Date(issuedAt.getTime() + terms * DAY), totals, total, amountPaid: 0, status: total > 0 ? "open" : "paid", paidAt: total > 0 ? null : issuedAt, createdBy: adminUserId }],
        { session }
      );
      const r = await PartnerLedgerEntry.updateMany({ _id: { $in: entries.map((e) => e._id) }, invoiceId: null }, { $set: { invoiceId: invoice._id } }, { session });
      // Another run invoiced some of these at the same time: start again later.
      if (r.modifiedCount !== entries.length) throw new MerchantError(409, "INVOICE_CONFLICT", "These charges were invoiced at the same time by another request");
    });
  } finally {
    await session.endSession();
  }
  await markThrough();
  await applyPayments(partner);
  invoice = await PartnerInvoice.findById(invoice._id);

  const v = invoiceView(invoice);
  if (v.amountDue > 0) {
    await tellMerchant(partner, `Invoice ${v.number}`,
      `Your Riderr invoice ${v.number} for ${fmtDate(periodStart)} to ${fmtDate(new Date(periodEnd.getTime() - 1))} is ready: ${totals.deliveries} deliveries, ${naira(total)}. ` +
      `${v.amountPaid > 0 ? `${naira(v.amountPaid)} is already covered by your payments; ` : ""}${naira(v.amountDue)} is due by ${fmtDate(v.dueDate)}. ` +
      "See it and pay in the Riderr developer portal (Billing).");
  }
  return invoice;
};

/** Refuse new live orders while an invoice is overdue. */
export const assertNoOverdueInvoice = async (partner) => {
  const inv = await PartnerInvoice.findOne({ partnerId: partner._id, status: "open", dueDate: { $lt: new Date() } }).sort({ dueDate: 1 }).lean();
  if (!inv) return;
  const v = invoiceView(inv);
  if (v.amountDue <= 0) return;
  throw new MerchantError(402, "INVOICE_OVERDUE", `Invoice ${v.number} (${naira(v.amountDue)}) was due on ${fmtDate(v.dueDate)}. Pay it in the Riderr developer portal to send more deliveries.`, {
    invoiceId: v.id,
    invoiceNumber: v.number,
    amountDue: v.amountDue,
    dueDate: v.dueDate,
  });
};

const listFilter = (query = {}, partnerId = null) => {
  const filter = {};
  if (partnerId) filter.partnerId = partnerId;
  else if (query.partnerId) {
    if (!isObjectId(String(query.partnerId))) throw new MerchantError(400, "INVALID_ID", "Invalid partnerId");
    filter.partnerId = query.partnerId;
  }
  if (query.status) {
    const wanted = String(query.status).split(",");
    const bad = wanted.find((s) => !["open", "overdue", "paid"].includes(s));
    if (bad) throw new MerchantError(400, "VALIDATION_FAILED", "status must be open, overdue or paid");
    const or = [];
    if (wanted.includes("paid")) or.push({ status: "paid" });
    if (wanted.includes("open")) or.push({ status: "open", dueDate: { $gte: new Date() } });
    if (wanted.includes("overdue")) or.push({ status: "open", dueDate: { $lt: new Date() } });
    filter.$or = or;
  }
  return filter;
};

export const listInvoices = async (query = {}, partnerId = null) => {
  const { page, limit, skip } = pageParams(query, 100);
  const filter = listFilter(query, partnerId);
  const [rows, total] = await Promise.all([
    PartnerInvoice.find(filter).sort({ issuedAt: -1 }).skip(skip).limit(limit).lean(),
    PartnerInvoice.countDocuments(filter),
  ]);
  return { invoices: rows.map(invoiceView), pagination: pagination(total, page, limit) };
};

/** One invoice with its charges. partnerId limits it to that merchant (portal). */
export const getInvoice = async (invoiceId, partnerId = null) => {
  if (!isObjectId(String(invoiceId || ""))) throw new MerchantError(400, "INVALID_ID", "Invalid invoiceId");
  const inv = await PartnerInvoice.findOne({ _id: invoiceId, ...(partnerId ? { partnerId } : {}) }).lean();
  if (!inv) throw new MerchantError(404, "INVOICE_NOT_FOUND", "Invoice not found");
  const entries = await PartnerLedgerEntry.find({ invoiceId: inv._id }).sort({ createdAt: 1 }).lean();
  return { ...invoiceView(inv), charges: entries.map(entryView) };
};

/** The daily job: invoice postpaid merchants whose period ended; remind about overdue invoices. */
export const runInvoicing = async (now = new Date()) => {
  let issued = 0;
  let failed = 0;
  const partners = await Partner.find({ "billing.mode": "postpaid", status: { $in: ["active", "suspended"] } });
  for (const p of partners) {
    const end = lastPeriodEnd(p.billing?.period || "monthly", now);
    if (p.billing?.lastInvoicedThrough && p.billing.lastInvoicedThrough >= end) continue;
    try {
      if (await generateInvoice(p, { periodEnd: end })) issued++;
    } catch (e) {
      failed++;
      console.error(`Invoicing merchant ${p._id} failed:`, e.message);
    }
  }
  // Overdue: tell each merchant once per invoice.
  const overdue = await PartnerInvoice.find({ status: "open", dueDate: { $lt: now }, overdueNotifiedAt: null }).limit(200);
  for (const inv of overdue) {
    const p = await Partner.findById(inv.partnerId);
    const v = invoiceView(inv);
    if (p && v.amountDue > 0) {
      await tellMerchant(p, `Invoice ${v.number} is overdue`, `${naira(v.amountDue)} of invoice ${v.number} was due on ${fmtDate(v.dueDate)}. New deliveries are paused until it's paid. Pay it in the Riderr developer portal (Billing).`);
    }
    inv.overdueNotifiedAt = now;
    await inv.save();
  }
  return { merchants: partners.length, issued, failed, overdueNotified: overdue.length };
};
