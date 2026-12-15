// services/partner/payment.service.js
// Merchants pay Riderr online from the developer portal (Flutterwave checkout).
//
//   startPayment      opens a checkout for an amount; returns the link
//   confirmPayment    asks Flutterwave about a reference and, once it's paid
//                     in full, adds a settlement to the merchant's ledger.
//                     Called by the Flutterwave webhook, by the portal when the
//                     merchant comes back from checkout, and by a background
//                     check, so a missed webhook never leaves money unrecorded.
//                     Safe to call any number of times: the settlement is
//                     added once (ledger key "merchant_payment:<reference>").
//   checkPendingPayments  the background check (jobs/partnerEvents.js)
//
// Money paid in is live-mode money: it lowers what the merchant owes, or, for
// a prepaid merchant, becomes balance that new live orders are paid from.
import crypto from "crypto";
import Partner from "../../models/partner.model.js";
import PartnerPayment from "../../models/partnerPayment.model.js";
import { initializePayment, verifyPayment } from "../../utils/flutterwave.js";
import { sendNotification } from "../../utils/notification.js";
import { addEntry, getBillingSummary } from "./ledger.service.js";
import { applyPayments, getInvoice } from "./invoice.service.js";
import { MerchantError, pageParams, pagination } from "./common.js";

export const REFERENCE_PREFIX = "RMB-";
export const MIN_PAYMENT = 100;
export const MAX_PAYMENT = 100_000; // per online payment; pay more in several payments or by bank transfer
const EXPIRE_AFTER_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 1000;

export const isMerchantPaymentReference = (ref) => typeof ref === "string" && ref.startsWith(REFERENCE_PREFIX);

/** Where Flutterwave sends the merchant after checkout. Only the portal's own pages are allowed. */
const returnUrl = (requested) => {
  const portal = (process.env.DEVELOPER_PORTAL_URL || "").replace(/\/+$/, "");
  if (requested && typeof requested === "string") {
    let u;
    try {
      u = new URL(requested);
    } catch {
      throw new MerchantError(400, "VALIDATION_FAILED", "redirectUrl must be a full URL");
    }
    const local = ["localhost", "127.0.0.1"].includes(u.hostname) && process.env.NODE_ENV !== "production";
    const ours = portal && u.origin === new URL(portal).origin;
    if (!local && !ours) throw new MerchantError(400, "VALIDATION_FAILED", "redirectUrl must be a page of the developer portal");
    return u.toString();
  }
  return portal ? `${portal}/billing` : undefined; // undefined: Flutterwave's default page
};

export const paymentView = (p) => ({
  id: String(p._id),
  reference: p.reference,
  amount: p.amount,
  currency: p.currency || "NGN",
  status: p.status,
  checkoutUrl: p.status === "pending" ? p.checkoutUrl : null,
  channel: p.channel || null,
  paidAt: p.paidAt || null,
  failureReason: p.failureReason || null,
  createdAt: p.createdAt,
});

/** POST /api/merchant/billing/payments { amount? | invoiceId?, redirectUrl? } */
export const startPayment = async (partner, user, body = {}) => {
  const billing = await getBillingSummary(partner);
  let amount = body.amount;
  if (body.invoiceId) {
    await applyPayments(partner);
    const inv = await getInvoice(body.invoiceId, partner._id);
    if (inv.amountDue <= 0) throw new MerchantError(409, "INVOICE_PAID", `Invoice ${inv.number} is already paid`);
    amount = Math.min(inv.amountDue, MAX_PAYMENT); // larger invoices are paid in parts
  } else if (amount === undefined || amount === null || amount === "") {
    if (billing.owed <= 0) throw new MerchantError(400, "VALIDATION_FAILED", "amount is required (you don't owe anything right now)");
    amount = Math.min(billing.owed, MAX_PAYMENT);
  }
  amount = Math.ceil(Number(amount));
  if (!Number.isFinite(amount) || amount < MIN_PAYMENT || amount > MAX_PAYMENT) {
    throw new MerchantError(400, "VALIDATION_FAILED", `amount must be between ₦${MIN_PAYMENT.toLocaleString()} and ₦${MAX_PAYMENT.toLocaleString()}`);
  }
  const redirect = returnUrl(body.redirectUrl);
  const reference = `${REFERENCE_PREFIX}${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  const r = await initializePayment({
    reference,
    amount,
    currency: "NGN",
    email: partner.contactEmail,
    customerName: partner.contactName || partner.businessName,
    customerPhone: partner.contactPhone || "",
    callback_url: redirect,
    channels: ["card", "banktransfer", "ussd"],
    metadata: { kind: "merchant_payment", partnerId: String(partner._id), businessName: partner.businessName, ...(body.invoiceId ? { invoiceId: String(body.invoiceId) } : {}) },
    customizations: { title: "Riderr balance", description: `${partner.businessName}: payment to Riderr` },
  });
  if (!r.success || !r.data?.link) {
    console.error(`Merchant payment checkout failed for ${partner._id}: ${r.message}`);
    throw new MerchantError(502, "PAYMENT_UNAVAILABLE", "Online payment isn't available right now. Try again in a few minutes, or pay by bank transfer and tell Riderr.");
  }
  const payment = await PartnerPayment.create({
    partnerId: partner._id,
    reference,
    amount,
    checkoutUrl: r.data.link,
    createdBy: user?._id || null,
  });
  return paymentView(payment);
};

const tellMerchant = async (partnerId, userId, amount, billing) => {
  if (!userId) return;
  const left = billing.mode === "prepaid"
    ? `Your balance is now ₦${Math.max(0, billing.balance).toLocaleString()}.`
    : `You now owe ₦${Math.max(0, billing.owed).toLocaleString()}.`;
  await sendNotification({
    userId,
    type: "system",
    title: "Payment received",
    message: `We've received your payment of ₦${amount.toLocaleString()}. ${left}`,
    data: { type: "merchant_payment", partnerId: String(partnerId) },
  }).catch((e) => console.error("Merchant payment notification failed:", e.message));
};

/**
 * Ask Flutterwave about one payment and apply the answer.
 * Returns the payment (updated). Never throws for gateway problems.
 */
export const confirmPayment = async (reference, { source = "status_check", partner = null } = {}) => {
  const payment = await PartnerPayment.findOne({ reference });
  if (!payment) return null;
  if (payment.status === "successful") return payment;

  const v = await verifyPayment(reference);
  payment.lastCheckedAt = new Date();
  const d = v.success ? v.data : null;
  const gatewayStatus = String(d?.status || "").toLowerCase();

  if (d && gatewayStatus === "success") {
    const amount = Number(d.amount);
    const currency = String(d.currency || "NGN").toUpperCase();
    if (d.reference !== reference || currency !== "NGN" || !Number.isFinite(amount) || amount < payment.amount) {
      console.warn(`Merchant payment ${reference}: Flutterwave reports ${currency} ${amount}, expected NGN ${payment.amount}. Not credited.`);
      payment.failureReason = "Amount paid doesn't match: contact Riderr";
      await payment.save();
      return payment;
    }
    // Ledger first (added once, by key), then the payment: if we stop in
    // between, the next check finishes the job without crediting twice.
    const entry = await addEntry({
      partnerId: payment.partnerId,
      type: "settlement",
      amount: -payment.amount,
      paymentReference: reference,
      paidAt: d.raw?.created_at ? new Date(d.raw.created_at) : new Date(),
      description: "Online payment",
      note: d.channel ? `Paid online (${d.channel})` : "Paid online",
      key: `merchant_payment:${reference}`,
    });
    const updated = await PartnerPayment.findOneAndUpdate(
      { _id: payment._id, status: { $ne: "successful" } },
      {
        $set: {
          status: "successful",
          paidAt: new Date(),
          flwRef: d.flw_ref || null,
          channel: d.channel || null,
          confirmedBy: source,
          failureReason: null,
          lastCheckedAt: payment.lastCheckedAt,
          ...(entry ? { ledgerEntryId: entry._id } : {}),
        },
      },
      { returnDocument: "after" }
    );
    if (updated && entry) {
      console.log(`Merchant payment ${reference} confirmed (${source}): ₦${payment.amount}`);
      const p = partner || (await Partner.findById(payment.partnerId));
      if (p) {
        await applyPayments(p);
        await tellMerchant(p._id, p.ownerUserId, payment.amount, await getBillingSummary(p));
      }
    }
    return updated || (await PartnerPayment.findById(payment._id));
  }

  if (d && /fail|cancel/.test(gatewayStatus)) {
    payment.status = "failed";
    payment.failureReason = d.gateway_response || `Payment ${gatewayStatus}`;
  } else if (Date.now() - new Date(payment.createdAt).getTime() > EXPIRE_AFTER_MS) {
    payment.status = "expired";
  }
  await payment.save();
  return payment;
};

/** Background check: pending payments from the last 24 h (and failed ones, in case money came later). */
export const checkPendingPayments = async (limit = 20) => {
  const since = new Date(Date.now() - EXPIRE_AFTER_MS - 60 * 60 * 1000);
  const due = await PartnerPayment.find({
    status: { $in: ["pending", "failed"] },
    createdAt: { $gte: since },
    $or: [{ lastCheckedAt: null }, { lastCheckedAt: { $lte: new Date(Date.now() - CHECK_EVERY_MS) } }],
  })
    .sort({ lastCheckedAt: 1 })
    .limit(limit)
    .select("reference");
  let confirmed = 0;
  for (const p of due) {
    const r = await confirmPayment(p.reference, { source: "job" }).catch((e) => {
      console.error(`Merchant payment check ${p.reference} failed:`, e.message);
      return null;
    });
    if (r?.status === "successful") confirmed++;
  }
  return { checked: due.length, confirmed };
};

/** The merchant's online payments, newest first. */
export const listPayments = async (partnerId, query = {}) => {
  const { page, limit, skip } = pageParams(query, 100);
  const filter = { partnerId };
  if (query.status) filter.status = { $in: String(query.status).split(",") };
  const [rows, total] = await Promise.all([
    PartnerPayment.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PartnerPayment.countDocuments(filter),
  ]);
  return { payments: rows.map(paymentView), pagination: pagination(total, page, limit) };
};

/** One payment; asks Flutterwave first if it's still pending (the portal calls this after checkout). */
export const getPayment = async (partner, reference) => {
  const p = await PartnerPayment.findOne({ partnerId: partner._id, reference: String(reference || "") });
  if (!p) throw new MerchantError(404, "NOT_FOUND", "No payment with that reference");
  const fresh = p.status === "pending" || p.status === "failed" ? await confirmPayment(p.reference, { source: "status_check", partner }) : p;
  return { payment: paymentView(fresh), billing: await getBillingSummary(partner) };
};
