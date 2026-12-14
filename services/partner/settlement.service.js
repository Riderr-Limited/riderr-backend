// services/partner/settlement.service.js
// How Riderr gets its delivery fee for live merchant orders: split payments.
//
// 1. Set up (once): in its own Paystack or Flutterwave dashboard, the merchant
//    adds a subaccount with Riderr's bank account (shown in the portal), then
//    saves that subaccount's code in the portal. Riderr never needs the
//    merchant's gateway keys.
// 2. Quote: each quote says how to split the shopper's payment so that exactly
//    the delivery fee goes to Riderr's subaccount.
// 3. Payment: the shopper pays once on the merchant's checkout; the gateway
//    sends the fee straight to Riderr's bank account and the rest to the merchant.
// 4. Order: the merchant sends the order (with the payment's reference, to
//    trace it). Riderr records the fee as paid by split and dispatches.
// 5. Reconcile: the gateway pays Riderr in batches. Admins mark fees settled
//    when the money is on Riderr's bank statement. A fee that never arrives is
//    written off, which bills it to the merchant. Fees still open after
//    SETTLEMENT_OVERDUE_DAYS show as overdue.
//
// Merchants without a split can only send live orders if an admin allows
// billing (billing.allowBilled): then the ledger billing applies.
import mongoose from "mongoose";
import { settlementView } from "../../models/partner.model.js";
import PartnerSettlement from "../../models/partnerSettlement.model.js";
import User from "../../models/user.models.js";
import { sendNotification } from "../../utils/notification.js";
import { addEntry, assertWithinCreditLimit } from "./ledger.service.js";
import { MerchantError, optionalString, pageParams, pagination, isObjectId } from "./common.js";

export const GATEWAYS = ["paystack", "flutterwave"];
const SUBACCOUNT_CODE = /^[A-Za-z0-9_-]{3,60}$/;
const overdueDays = () => Math.max(1, Number(process.env.SETTLEMENT_OVERDUE_DAYS) || 3);
const DAY = 86400000;

/** Riderr's bank account, shown to merchants so they can add Riderr's subaccount. */
export const riderrBank = () => ({
  bankName: process.env.RIDERR_SETTLEMENT_BANK_NAME || null,
  bankCode: process.env.RIDERR_SETTLEMENT_BANK_CODE || null,
  accountNumber: process.env.RIDERR_SETTLEMENT_ACCOUNT_NUMBER || null,
  accountName: process.env.RIDERR_SETTLEMENT_ACCOUNT_NAME || "Riderr Deliveries",
});

export const hasSplit = (partner) => !!(partner.settlement?.gateway && partner.settlement?.subaccountCode);

// ---------------------------------------------------------------------------
// Portal: set up
// ---------------------------------------------------------------------------

export const settlementInfo = (partner) => ({ ...settlementView(partner), riderrBank: riderrBank() });

/** PUT /api/merchant/settlement { gateway, subaccountCode } */
export const saveSettlement = async (partner, body = {}) => {
  const gateway = String(body.gateway || "").toLowerCase();
  if (!GATEWAYS.includes(gateway)) throw new MerchantError(400, "VALIDATION_FAILED", `gateway must be one of: ${GATEWAYS.join(", ")}`);
  const subaccountCode = typeof body.subaccountCode === "string" ? body.subaccountCode.trim() : "";
  if (!SUBACCOUNT_CODE.test(subaccountCode)) {
    throw new MerchantError(400, "VALIDATION_FAILED", gateway === "paystack"
      ? "subaccountCode must be the code of Riderr's subaccount in your Paystack dashboard, e.g. ACCT_8f4s1eq7ml6rlzj"
      : "subaccountCode must be the ID of Riderr's subaccount in your Flutterwave dashboard, e.g. RS_A8EB7D4D9C66C0B1C75BCF");
  }
  partner.settlement = { gateway, subaccountCode, connectedAt: new Date() };
  await partner.save();
  return settlementInfo(partner);
};

/** DELETE /api/merchant/settlement */
export const removeSettlement = async (partner) => {
  partner.settlement = { gateway: null, subaccountCode: null, connectedAt: null };
  await partner.save();
  return settlementInfo(partner);
};

/** How the merchant's checkout must split a payment for this fee (added to quotes). */
export const splitInstructions = (partner, fee) => {
  if (!hasSplit(partner)) return null;
  const s = partner.settlement;
  if (s.gateway === "paystack") {
    return {
      gateway: "paystack",
      subaccount: s.subaccountCode,
      riderrAmount: fee,
      riderrAmountKobo: Math.round(fee * 100),
      bearer: "account",
      note: "Initialize the transaction with subaccount and transaction_charge = (order total in kobo - riderrAmountKobo), bearer 'account'.",
    };
  }
  return {
    gateway: "flutterwave",
    subaccounts: [{ id: s.subaccountCode, transaction_charge_type: "flat_subaccount", transaction_charge: fee }],
    riderrAmount: fee,
    note: "Pass subaccounts exactly as given in your Flutterwave payment.",
  };
};

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/**
 * Before a live order is created: how is Riderr paid for it?
 * Returns { method: "split", claim } or { method: "billed" }.
 * A claim reserves the payment reference so it can't be used for two orders;
 * attachClaim() once the delivery exists, releaseClaim() if it fails.
 */
export const securePayment = async (partner, quote, body = {}) => {
  const fee = quote.fare.totalFare;
  if (!hasSplit(partner)) {
    if (partner.billing?.allowBilled) {
      await assertWithinCreditLimit(partner, fee);
      return { method: "billed" };
    }
    throw new MerchantError(402, "SETTLEMENT_NOT_SET_UP", "Set up split payments in the Riderr developer portal (Settlement), so your checkout pays Riderr's delivery fee straight to Riderr.");
  }
  const reference = optionalString(body.payment?.reference, "payment.reference", 120);
  try {
    const claim = await PartnerSettlement.create({
      partnerId: partner._id,
      gateway: partner.settlement.gateway,
      subaccountCode: partner.settlement.subaccountCode,
      paymentReference: reference,
      expectedFee: fee,
      status: "claimed",
    });
    return { method: "split", claim };
  } catch (e) {
    if (e?.code === 11000 && reference) {
      const other = await PartnerSettlement.findOne({ gateway: partner.settlement.gateway, paymentReference: reference }).select("deliveryId partnerId").lean();
      throw new MerchantError(409, "PAYMENT_ALREADY_USED", "This payment reference was already used for another delivery", {
        deliveryId: other?.deliveryId && String(other.partnerId) === String(partner._id) ? String(other.deliveryId) : null,
      });
    }
    throw e;
  }
};

export const releaseClaim = async (secured) => {
  if (secured?.method === "split") await PartnerSettlement.deleteOne({ _id: secured.claim._id, deliveryId: null });
};

/** The delivery exists: link the fee to it and record it as paid by split in the ledger. */
export const attachClaim = async (secured, delivery) => {
  if (secured?.method !== "split") return;
  const c = secured.claim;
  await PartnerSettlement.updateOne(
    { _id: c._id },
    { $set: { deliveryId: delivery._id, referenceId: delivery.referenceId, merchantOrderRef: delivery.partnerOrderRef || null, status: "pending" } }
  );
  await addEntry({
    partnerId: delivery.partnerId,
    type: "settlement",
    amount: -c.expectedFee,
    deliveryId: delivery._id,
    referenceId: delivery.referenceId,
    merchantOrderRef: delivery.partnerOrderRef || null,
    paymentReference: c.paymentReference || null,
    paidAt: new Date(),
    description: `Paid by ${c.gateway} split (delivery ${delivery.referenceId})`,
    key: `split:${delivery._id}`,
  });
};

// ---------------------------------------------------------------------------
// Reconciliation (admins)
// ---------------------------------------------------------------------------

const isOverdue = (s) => s.status === "pending" && Date.now() - new Date(s.createdAt).getTime() > overdueDays() * DAY;

export const settlementRecordView = (s) => ({
  id: String(s._id),
  deliveryId: s.deliveryId ? String(s.deliveryId) : null,
  referenceId: s.referenceId || null,
  merchantOrderRef: s.merchantOrderRef || null,
  gateway: s.gateway,
  paymentReference: s.paymentReference || null,
  expectedFee: s.expectedFee,
  status: s.status,
  overdue: isOverdue(s),
  settledAt: s.settledAt || null,
  bankReference: s.bankReference || null,
  note: s.note || null,
  createdAt: s.createdAt,
});

const listFilter = (query = {}, partnerId = null) => {
  const filter = {};
  if (partnerId) filter.partnerId = partnerId;
  else if (query.partnerId) {
    if (!isObjectId(String(query.partnerId))) throw new MerchantError(400, "INVALID_ID", "Invalid partnerId");
    filter.partnerId = query.partnerId;
  }
  filter.status = query.status ? { $in: String(query.status).split(",") } : { $ne: "claimed" };
  if (query.overdue === "true") {
    filter.status = "pending";
    filter.createdAt = { $lt: new Date(Date.now() - overdueDays() * DAY) };
  }
  if (query.reference) filter.paymentReference = String(query.reference);
  if (query.from || query.to) {
    filter.createdAt = { ...(filter.createdAt || {}) };
    if (query.from) filter.createdAt.$gte = new Date(query.from);
    if (query.to) filter.createdAt.$lte = new Date(query.to);
    if (Object.values(filter.createdAt).some((d) => Number.isNaN(d.getTime()))) {
      throw new MerchantError(400, "VALIDATION_FAILED", "from and to must be dates (YYYY-MM-DD)");
    }
  }
  return filter;
};

export const listSettlementRecords = async (query = {}, partnerId = null) => {
  const { page, limit, skip } = pageParams(query, 200);
  const filter = listFilter(query, partnerId);
  const [rows, total, sum] = await Promise.all([
    PartnerSettlement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PartnerSettlement.countDocuments(filter),
    PartnerSettlement.aggregate([{ $match: { ...filter, ...(filter.partnerId ? { partnerId: new mongoose.Types.ObjectId(String(filter.partnerId)) } : {}) } }, { $group: { _id: null, fees: { $sum: "$expectedFee" } } }]),
  ]);
  return { records: rows.map(settlementRecordView), pagination: { ...pagination(total, page, limit), totalFees: sum[0]?.fees || 0 } };
};

/** Totals for admins (all merchants, or one). */
export const settlementSummary = async (partnerId = null) => {
  const match = { status: { $ne: "claimed" }, ...(partnerId ? { partnerId: new mongoose.Types.ObjectId(String(partnerId)) } : {}) };
  const rows = await PartnerSettlement.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 }, fees: { $sum: "$expectedFee" } } }]);
  const by = Object.fromEntries(rows.map((r) => [r._id, { count: r.count, fees: r.fees }]));
  const [overdue] = await PartnerSettlement.aggregate([
    { $match: { ...match, status: "pending", createdAt: { $lt: new Date(Date.now() - overdueDays() * DAY) } } },
    { $group: { _id: null, count: { $sum: 1 }, fees: { $sum: "$expectedFee" } } },
  ]);
  const z = { count: 0, fees: 0 };
  return {
    pending: by.pending || z, // split at checkout, not yet seen on Riderr's bank statement
    settled: by.settled || z,
    writtenOff: by.written_off || z,
    overdue: overdue ? { count: overdue.count, fees: overdue.fees } : z,
    overdueAfterDays: overdueDays(),
  };
};

const resolveOne = async (rec, status, { note, bankReference, settledAt }, adminUserId) => {
  rec.status = status;
  rec.note = note;
  rec.resolvedBy = adminUserId;
  if (status === "settled") {
    rec.settledAt = settledAt;
    rec.bankReference = bankReference || rec.bankReference || null;
  }
  await rec.save();
  // Not received: the merchant owes the fee after all.
  if (status === "written_off") {
    await addEntry({
      partnerId: rec.partnerId,
      type: "adjustment",
      amount: rec.expectedFee,
      deliveryId: rec.deliveryId,
      referenceId: rec.referenceId,
      merchantOrderRef: rec.merchantOrderRef,
      note,
      description: "Split payment not received",
      key: `split_written_off:${rec._id}`,
      createdBy: adminUserId,
    });
  }
  return settlementRecordView(rec);
};

const readResolution = (body = {}) => {
  if (!["settled", "written_off"].includes(body.status)) throw new MerchantError(400, "VALIDATION_FAILED", "status must be settled or written_off");
  const note = optionalString(body.note, "note", 500);
  if (!note) throw new MerchantError(400, "VALIDATION_FAILED", "note is required: say how you checked it, or why it wasn't received");
  const settledAt = body.settledAt ? new Date(body.settledAt) : new Date();
  if (Number.isNaN(settledAt.getTime())) throw new MerchantError(400, "VALIDATION_FAILED", "settledAt must be a date");
  return { status: body.status, note, settledAt, bankReference: optionalString(body.bankReference, "bankReference", 120) };
};

/** PATCH /settlements/:id { status, note, bankReference?, settledAt? } */
export const resolveSettlement = async (id, body, adminUserId) => {
  const r = readResolution(body);
  const rec = await PartnerSettlement.findById(id);
  if (!rec || rec.status === "claimed") throw new MerchantError(404, "NOT_FOUND", "Settlement record not found");
  if (rec.status !== "pending") throw new MerchantError(409, "ALREADY_RESOLVED", `This fee is already ${rec.status}`);
  return resolveOne(rec, r.status, r, adminUserId);
};

/** POST /settlements/resolve { ids: [], status, note, bankReference?, settledAt? }: e.g. one bank credit covering a day's fees. */
export const resolveMany = async (body = {}, adminUserId) => {
  const r = readResolution(body);
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
  if (!ids.length || ids.length > 500 || !ids.every(isObjectId)) throw new MerchantError(400, "VALIDATION_FAILED", "ids must be 1 to 500 settlement record IDs");
  const recs = await PartnerSettlement.find({ _id: { $in: ids }, status: "pending" });
  const done = [];
  for (const rec of recs) done.push(await resolveOne(rec, r.status, r, adminUserId));
  return {
    resolved: done.length,
    fees: done.reduce((s, x) => s + x.expectedFee, 0),
    skipped: ids.filter((id) => !done.some((d) => d.id === id)),
  };
};

let lastOverdueAlert = 0;

/** Hourly: tell admins about overdue fees, at most once a day. */
export const alertOverdue = async () => {
  if (Date.now() - lastOverdueAlert < DAY) return 0;
  const overdue = await PartnerSettlement.countDocuments({ status: "pending", createdAt: { $lt: new Date(Date.now() - overdueDays() * DAY) } });
  if (!overdue) return 0;
  lastOverdueAlert = Date.now();
  const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
  await Promise.all(admins.map((a) => sendNotification({
    userId: a._id, type: "system", title: "Merchant fees not confirmed",
    message: `${overdue} merchant delivery fee(s) paid by split haven't been matched to Riderr's bank statement after ${overdueDays()} days. Check Merchants > Settlements.`,
    data: { type: "merchant_settlements_overdue" },
  }).catch(() => {})));
  return overdue;
};
