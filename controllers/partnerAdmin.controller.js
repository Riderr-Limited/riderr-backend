// controllers/partnerAdmin.controller.js
// Admin management of merchants (/api/admin/partners): approve them for live
// mode, set their credit limit, follow what they owe and record their
// payments. Merchants sign themselves up in the developer portal.
// Guide: ADMIN_API.md, section "Merchants".
import Partner from "../models/partner.model.js";
import User from "../models/user.models.js";
import { sendNotification } from "../utils/notification.js";
import { sendEmail } from "../services/email.service.js";
import {
  getBillingSummary, listEntries, recordSettlement, recordAdjustment, listBalances, entryView,
} from "../services/partner/ledger.service.js";
import { listEvents } from "../services/partner/webhook.service.js";
import { listPayments } from "../services/partner/payment.service.js";
import { listInvoices, getInvoice, generateInvoice, applyPayments } from "../services/partner/invoice.service.js";
import { getRates, ratesView, updateRates, feeFor } from "../services/partner/pricing.service.js";
import { MerchantError, pageParams, pagination, parseMode } from "../services/partner/common.js";

const ok = (res, data, status = 200, extra = {}) => res.status(status).json({ success: true, ...extra, data });

const loadPartner = async (id) => {
  const p = await Partner.findById(id);
  if (!p) throw new MerchantError(404, "MERCHANT_NOT_FOUND", "Merchant not found");
  return p;
};

const adminView = async (p, { withBilling = false } = {}) => {
  const owner = p.ownerUserId ? await User.findById(p.ownerUserId).select("name email phone isVerified lastLoginAt").lean() : null;
  return {
    ...p.toPortalJSON(),
    owner: owner ? { id: String(owner._id), name: owner.name, email: owner.email, phone: owner.phone, emailVerified: !!owner.isVerified, lastLoginAt: owner.lastLoginAt } : null,
    reviewedBy: p.review?.reviewedBy ? String(p.review.reviewedBy) : null,
    lastUsedAt: p.lastUsedAt,
    requestCount: p.requestCount,
    ...(withBilling ? { billing: await getBillingSummary(p) } : {}),
  };
};

/** Tell the merchant (in-app notification and email); never fails the request. */
const tellMerchant = async (p, title, message) => {
  try {
    if (p.ownerUserId) await sendNotification({ userId: p.ownerUserId, type: "system", title, message, data: { type: "merchant_account", status: p.status } });
    await sendEmail(p.contactEmail, `Riderr: ${title}`, `<p>Hello ${p.contactName},</p><p>${message}</p><p>The Riderr team</p>`, `Hello ${p.contactName},\n\n${message}\n\nThe Riderr team`);
  } catch (e) {
    console.error("Merchant notification failed:", e.message);
  }
};

const readBillingMode = (value) => {
  if (!["prepaid", "postpaid"].includes(value)) throw new MerchantError(400, "VALIDATION_FAILED", "billingMode must be prepaid or postpaid");
  return value;
};

/** "You now owe ₦x" or "Your balance is now ₦x", depending on how the merchant pays. */
const balanceLine = (billing) =>
  billing.mode === "prepaid"
    ? `Your balance is now ₦${Math.max(0, billing.balance).toLocaleString()}.`
    : `You now owe ₦${Math.max(0, billing.owed).toLocaleString()}.`;

/**
 * Apply billing settings from a request body (approve, PATCH billing).
 * Switching to postpaid starts invoicing from now.
 */
const applyBillingSettings = (p, b) => {
  if (b.billingMode !== undefined) {
    const mode = readBillingMode(b.billingMode);
    if (mode === "postpaid" && p.billing.mode !== "postpaid") {
      p.billing.postpaidSince = new Date();
      p.billing.lastInvoicedThrough = new Date();
    }
    p.billing.mode = mode;
  }
  if (b.creditLimit !== undefined) p.billing.creditLimit = readCreditLimit(b.creditLimit);
  if (b.billingPeriod !== undefined) {
    if (!["weekly", "monthly"].includes(b.billingPeriod)) throw new MerchantError(400, "VALIDATION_FAILED", "billingPeriod must be weekly or monthly");
    p.billing.period = b.billingPeriod;
  }
  if (b.paymentTermsDays !== undefined) {
    const n = Number(b.paymentTermsDays);
    if (!Number.isInteger(n) || n < 0 || n > 90) throw new MerchantError(400, "VALIDATION_FAILED", "paymentTermsDays must be a whole number of days from 0 to 90");
    p.billing.paymentTermsDays = n;
  }
};

const readCreditLimit = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new MerchantError(400, "VALIDATION_FAILED", "creditLimit must be 0 (no limit) or more, in naira");
  return Math.round(n);
};

/** GET /api/admin/partners?status=&search=&page= */
export const listPartners = async (req, res) => {
  const { page, limit, skip } = pageParams(req.query, 100);
  const filter = {};
  if (req.query.status) filter.status = { $in: String(req.query.status).split(",") };
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ businessName: rx }, { contactEmail: rx }, { contactName: rx }];
  }
  const [rows, total] = await Promise.all([
    Partner.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Partner.countDocuments(filter),
  ]);
  const balances = new Map((await listBalances()).map((b) => [b.partnerId, b.owed]));
  ok(res, rows.map((p) => ({ ...p.toPortalJSON(), owed: balances.get(String(p._id)) || 0 })), 200, { pagination: pagination(total, page, limit) });
};

/** GET /api/admin/partners/billing/summary: who owes what, most first. */
export const getBillingOverview = async (req, res) => {
  const balances = await listBalances();
  const partners = await Partner.find({ _id: { $in: balances.map((b) => b.partnerId) } }).select("businessName status contactEmail billing").lean();
  const byId = new Map(partners.map((p) => [String(p._id), p]));
  const rows = balances.map((b) => ({
    ...b,
    businessName: byId.get(b.partnerId)?.businessName || null,
    status: byId.get(b.partnerId)?.status || null,
    contactEmail: byId.get(b.partnerId)?.contactEmail || null,
    billingMode: byId.get(b.partnerId)?.billing?.mode === "postpaid" ? "postpaid" : "prepaid",
    creditLimit: byId.get(b.partnerId)?.billing?.creditLimit || 0,
  }));
  ok(res, {
    totalOwed: Math.round(rows.filter((r) => r.owed > 0).reduce((s, r) => s + r.owed, 0) * 100) / 100,
    merchantsOwing: rows.filter((r) => r.owed > 0).length,
    merchants: rows,
  });
};

/** GET /api/admin/partners/:partnerId */
export const getPartner = async (req, res) => {
  ok(res, await adminView(await loadPartner(req.params.partnerId), { withBilling: true }));
};

/** PATCH /:partnerId/approve { billingMode?, billingPeriod?, paymentTermsDays?, creditLimit?, note? }: live mode opens. */
export const approvePartner = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  if (p.status === "active") throw new MerchantError(409, "ALREADY_ACTIVE", "This merchant is already approved");
  applyBillingSettings(p, req.body || {});
  p.status = "active";
  p.suspendedReason = null;
  p.review = { reviewedBy: req.user._id, reviewedAt: new Date(), note: req.body?.note ? String(req.body.note).slice(0, 500) : null };
  await p.save();
  const how = p.billing?.mode === "postpaid"
    ? `Riderr records your delivery charges and sends you an invoice every ${p.billing.period === "weekly" ? "week" : "month"}, due ${p.billing.paymentTermsDays ?? 7} days after it's issued.`
    : "Top up your Riderr balance in the developer portal (Billing): each live delivery is paid from it.";
  await tellMerchant(p, "Your business is approved", `You can now create your live API key in the developer portal and start sending real deliveries. ${how}`);
  ok(res, await adminView(p, { withBilling: true }), 200, { message: "Merchant approved: live mode is open" });
};

/** PATCH /:partnerId/reject { reason } */
export const rejectPartner = async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (!reason) throw new MerchantError(400, "VALIDATION_FAILED", "reason is required (the merchant sees it)");
  const p = await loadPartner(req.params.partnerId);
  p.status = "rejected";
  p.review = { reviewedBy: req.user._id, reviewedAt: new Date(), note: reason.slice(0, 500) };
  await p.save();
  await tellMerchant(p, "Your application wasn't approved", `Reason: ${reason}. Reply to this email or contact Riderr if you have questions.`);
  ok(res, await adminView(p), 200, { message: "Merchant rejected" });
};

/** PATCH /:partnerId/suspend { reason }: both modes stop working at once. */
export const suspendPartner = async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (!reason) throw new MerchantError(400, "VALIDATION_FAILED", "reason is required (the merchant sees it)");
  const p = await loadPartner(req.params.partnerId);
  p.status = "suspended";
  p.suspendedReason = reason.slice(0, 500);
  await p.save();
  await tellMerchant(p, "Your Riderr API access is suspended", `Reason: ${reason}. Deliveries already sent continue as normal. Contact Riderr to restore access.`);
  ok(res, await adminView(p), 200, { message: "Merchant suspended: its API keys stop working now" });
};

/** PATCH /:partnerId/activate: undo a suspension (or a rejection). */
export const activatePartner = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  if (p.status === "active") throw new MerchantError(409, "ALREADY_ACTIVE", "This merchant is already active");
  p.status = "active";
  p.suspendedReason = null;
  p.review = { reviewedBy: req.user._id, reviewedAt: new Date(), note: req.body?.note ? String(req.body.note).slice(0, 500) : p.review?.note || null };
  await p.save();
  await tellMerchant(p, "Your Riderr API access is active", "Your API keys work again.");
  ok(res, await adminView(p), 200, { message: "Merchant active" });
};

/** PATCH /:partnerId/credit-limit { creditLimit } (0 = no limit) */
export const setCreditLimit = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  p.billing.creditLimit = readCreditLimit(req.body?.creditLimit);
  await p.save();
  ok(res, await getBillingSummary(p));
};

/** PATCH /:partnerId/billing { billingMode?, billingPeriod?, paymentTermsDays?, creditLimit? } */
export const setBilling = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const b = req.body || {};
  if (["billingMode", "billingPeriod", "paymentTermsDays", "creditLimit"].every((k) => b[k] === undefined)) {
    throw new MerchantError(400, "VALIDATION_FAILED", "Send billingMode, billingPeriod, paymentTermsDays and/or creditLimit");
  }
  applyBillingSettings(p, b);
  await p.save();
  ok(res, {
    billingMode: p.billing.mode,
    billingPeriod: p.billing.period,
    paymentTermsDays: p.billing.paymentTermsDays,
    ...(await getBillingSummary(p)),
  });
};

// ---------------------------------------------------------------------------
// Postpaid invoices
// ---------------------------------------------------------------------------

/** GET /invoices?partnerId=&status=open|overdue|paid&page= */
export const getInvoices = async (req, res) => {
  const { invoices, pagination: pg } = await listInvoices(req.query);
  const names = new Map((await Partner.find({ _id: { $in: [...new Set(invoices.map((i) => i.partnerId).filter(Boolean))] } }).select("businessName").lean()).map((p) => [String(p._id), p.businessName]));
  ok(res, invoices.map((i) => ({ ...i, businessName: names.get(i.partnerId) || null })), 200, { pagination: pg });
};

/** GET /invoices/:invoiceId : with its charges. */
export const getInvoiceById = async (req, res) => {
  ok(res, await getInvoice(req.params.invoiceId));
};

/** GET /:partnerId/invoices?status=&page= */
export const getPartnerInvoices = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const { invoices, pagination: pg } = await listInvoices(req.query, p._id);
  ok(res, invoices, 200, { pagination: pg });
};

/** POST /:partnerId/invoices : invoice everything not invoiced yet, now (e.g. when ending an agreement). */
export const postPartnerInvoice = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  if (p.billing?.mode !== "postpaid") throw new MerchantError(409, "NOT_POSTPAID", "This merchant is prepaid: there's nothing to invoice");
  const inv = await generateInvoice(p, { periodEnd: new Date(), adminUserId: req.user._id });
  if (!inv) throw new MerchantError(409, "NOTHING_TO_INVOICE", "This merchant has no charges that aren't invoiced yet");
  ok(res, await getInvoice(inv._id), 201);
};

// ---------------------------------------------------------------------------
// Merchant pricing (Merchant API quotes)
// ---------------------------------------------------------------------------

/** GET /pricing */
export const getPricing = async (req, res) => {
  ok(res, ratesView(await getRates({ fresh: true })));
};

/** PATCH /pricing { baseFare?, pricePerKm?, minimumFare?, pricePerKg?, ... } */
export const patchPricing = async (req, res) => {
  ok(res, await updateRates(req.body || {}, req.user._id));
};

/** GET /pricing/preview?km=&weight=&itemType= : what a delivery would cost with the current rates. */
export const getPricingPreview = async (req, res) => {
  const km = Number(req.query.km);
  const weight = req.query.weight === undefined ? 1 : Number(req.query.weight);
  if (!Number.isFinite(km) || km < 0 || km > 2000) throw new MerchantError(400, "VALIDATION_FAILED", "km must be a number of kilometres (straight line)");
  if (!Number.isFinite(weight) || weight <= 0 || weight > 1000) throw new MerchantError(400, "VALIDATION_FAILED", "weight must be kilograms, more than 0");
  const rates = await getRates({ fresh: true });
  const chargedKm = Math.round(km * rates.distanceMultiplier * 100) / 100;
  ok(res, { straightLineKm: km, chargedKm, weight, itemType: req.query.itemType || "parcel", fee: feeFor(rates, { km: chargedKm, weightKg: weight, itemType: req.query.itemType || "parcel" }) });
};

/** GET /:partnerId/payments?status=&page= : the merchant's online payments. */
export const getPartnerPayments = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const { payments, pagination: pg } = await listPayments(p._id, req.query);
  ok(res, payments, 200, { pagination: pg });
};

/** GET /:partnerId/ledger?type=&from=&to=&page= */
export const getPartnerLedger = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const { entries, pagination: pg } = await listEntries(p._id, req.query);
  ok(res, { billing: await getBillingSummary(p), entries }, 200, { pagination: pg });
};

/** POST /:partnerId/settlements { amount, paymentReference?, paidAt?, note? }: the merchant paid us. */
export const addSettlement = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const entry = await recordSettlement(p._id, req.body || {}, req.user._id);
  await applyPayments(p);
  const billing = await getBillingSummary(p);
  await tellMerchant(p, "Payment received", `We've recorded your payment of ₦${Math.abs(entry.amount).toLocaleString()}. ${balanceLine(billing)}`);
  ok(res, { entry: entryView(entry), billing }, 201);
};

/** POST /:partnerId/adjustments { amount, note, deliveryId? }: correct the balance. */
export const addAdjustment = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const entry = await recordAdjustment(p._id, req.body || {}, req.user._id);
  await applyPayments(p);
  ok(res, { entry: entryView(entry), billing: await getBillingSummary(p) }, 201);
};

/** GET /:partnerId/webhook-events?mode=&status= : to help a merchant whose webhooks fail. */
export const getPartnerWebhookEvents = async (req, res) => {
  const p = await loadPartner(req.params.partnerId);
  const { events, pagination: pg } = await listEvents(p._id, parseMode(req.query.mode, "live"), req.query);
  ok(res, events, 200, { pagination: pg });
};
