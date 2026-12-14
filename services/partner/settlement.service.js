// services/partner/settlement.service.js
// How Riderr gets its delivery fee for live merchant orders.
//
// 1. Connect (portal): the merchant connects its Paystack or Flutterwave
//    secret key (stored encrypted). Riderr creates its own subaccount on the
//    merchant's account, paying into Riderr's bank account
//    (RIDERR_SETTLEMENT_* env), or the merchant gives the code of one it made.
// 2. Quote: each live quote says how to split the shopper's payment so that
//    exactly the delivery fee goes to Riderr's subaccount.
// 3. Order: the merchant sends the payment reference with the order. Before
//    anything is dispatched, Riderr asks the merchant's gateway: paid, in
//    naira, and Riderr's share at least the fee? If not, the order is refused.
//    One payment pays for one delivery.
// 4. Ledger: the fee is recorded as paid (a settlement entry), so the
//    merchant owes nothing for it; if the delivery is cancelled, the
//    cancellation fee is kept and the rest is owed back to the merchant.
// 5. Reconcile (job): the gateway's settlements to Riderr's subaccount are
//    matched to each fee. Fees not settled after SETTLEMENT_OVERDUE_DAYS show
//    as overdue for admins.
//
// Merchants without a gateway split can only send live orders if an admin
// allows billing (billing.allowBilled): then the old ledger billing applies.
import mongoose from "mongoose";
import Partner, { settlementView } from "../../models/partner.model.js";
import PartnerSettlement from "../../models/partnerSettlement.model.js";
import User from "../../models/user.models.js";
import { seal, open, canStoreSecrets } from "../../utils/secretBox.js";
import { sendNotification } from "../../utils/notification.js";
import {
  GATEWAYS, GatewayError, keyMode, checkKey, createRiderrSubaccount, verifyTransaction, listSettlements,
} from "./gateways.service.js";
import { addEntry, assertWithinCreditLimit } from "./ledger.service.js";
import { MerchantError, optionalString, pageParams, pagination, isObjectId } from "./common.js";

const overdueDays = () => Math.max(1, Number(process.env.SETTLEMENT_OVERDUE_DAYS) || 3);
const OPEN = ["verified", "unconfirmed"];

/** Riderr's bank account that subaccounts pay into. */
export const riderrBank = () => ({
  bankCode: process.env.RIDERR_SETTLEMENT_BANK_CODE || null,
  bankName: process.env.RIDERR_SETTLEMENT_BANK_NAME || null,
  accountNumber: process.env.RIDERR_SETTLEMENT_ACCOUNT_NUMBER || null,
  accountName: process.env.RIDERR_SETTLEMENT_ACCOUNT_NAME || "Riderr Deliveries",
  email: process.env.RIDERR_SETTLEMENT_EMAIL || null,
  phone: process.env.RIDERR_SETTLEMENT_PHONE || null,
});

const bankForDisplay = () => {
  const b = riderrBank();
  return {
    bankName: b.bankName,
    bankCode: b.bankCode,
    accountName: b.accountName,
    accountNumber: b.accountNumber,
  };
};

export const hasSplit = (partner) => !!(partner.settlement?.gateway && partner.settlement?.subaccountCode);

const loadKey = async (partnerId) => {
  const p = await Partner.findById(partnerId).select("+settlement.secretKeyEnc");
  if (!p?.settlement?.secretKeyEnc) throw new MerchantError(409, "SETTLEMENT_NOT_SET_UP", "Connect your payment gateway first");
  try {
    return open(p.settlement.secretKeyEnc);
  } catch {
    throw new MerchantError(409, "SETTLEMENT_KEY_UNREADABLE", "Your gateway key needs to be connected again (Settlement in the developer portal)");
  }
};

const gatewayDown = (e) => {
  console.error("Merchant gateway call failed:", e.message);
  return new MerchantError(503, "GATEWAY_UNAVAILABLE", "We couldn't reach your payment gateway to check the payment. Try again in a moment (same Idempotency-Key).");
};

// ---------------------------------------------------------------------------
// Portal: connect / disconnect
// ---------------------------------------------------------------------------

/** What the portal's Settlement screen shows, including how to split. */
export const settlementInfo = (partner) => ({
  ...settlementView(partner),
  riderrBank: bankForDisplay(),
  canConnect: canStoreSecrets(),
});

/** PUT /api/merchant/settlement { gateway, secretKey, subaccountCode? } */
export const connectGateway = async (partner, body = {}) => {
  const gateway = String(body.gateway || "").toLowerCase();
  if (!GATEWAYS.includes(gateway)) throw new MerchantError(400, "VALIDATION_FAILED", `gateway must be one of: ${GATEWAYS.join(", ")}`);
  const secretKey = typeof body.secretKey === "string" ? body.secretKey.trim() : "";
  const mode = keyMode(gateway, secretKey);
  if (!mode) throw new MerchantError(400, "VALIDATION_FAILED", gateway === "paystack" ? "secretKey must be your Paystack secret key (sk_live_...)" : "secretKey must be your Flutterwave secret key (FLWSECK-...)");
  if (mode === "test" && process.env.NODE_ENV === "production") {
    throw new MerchantError(400, "LIVE_KEY_REQUIRED", "Use your live secret key: test keys can't receive real payments");
  }
  if (!canStoreSecrets()) throw new MerchantError(503, "SETTLEMENT_UNAVAILABLE", "Riderr can't store gateway keys right now. Contact Riderr.");
  let subaccountCode = optionalString(body.subaccountCode, "subaccountCode", 60);

  try {
    await checkKey(gateway, secretKey);
  } catch (e) {
    if (e instanceof GatewayError && e.auth) throw new MerchantError(400, "GATEWAY_KEY_REJECTED", `${gateway === "paystack" ? "Paystack" : "Flutterwave"} refused this key. Copy the secret key again from your dashboard.`);
    throw gatewayDown(e);
  }

  let createdByRiderr = false;
  if (!subaccountCode) {
    const bank = riderrBank();
    if (!bank.bankCode || !bank.accountNumber) {
      throw new MerchantError(503, "SETTLEMENT_UNAVAILABLE", "Riderr's settlement account isn't set up yet. Contact Riderr, or create the subaccount yourself and send subaccountCode.");
    }
    try {
      subaccountCode = await createRiderrSubaccount(gateway, secretKey, bank, partner);
      createdByRiderr = true;
    } catch (e) {
      console.error(`Creating Riderr's subaccount for ${partner._id} failed:`, e.message);
      throw new MerchantError(502, "SUBACCOUNT_FAILED", `Your gateway didn't let us create Riderr's subaccount (${e.message}). Create it in your ${gateway} dashboard with Riderr's bank details and send its code as subaccountCode.`);
    }
  }

  partner.settlement = {
    gateway,
    secretKeyEnc: seal(secretKey),
    keyLast4: secretKey.slice(-4),
    keyMode: mode,
    subaccountCode,
    subaccountCreatedByRiderr: createdByRiderr,
    connectedAt: new Date(),
    lastError: null,
  };
  await partner.save();
  return settlementInfo(partner);
};

/** DELETE /api/merchant/settlement */
export const disconnectGateway = async (partner) => {
  partner.settlement = { gateway: null, secretKeyEnc: null, keyLast4: null, keyMode: null, subaccountCode: null, subaccountCreatedByRiderr: false, connectedAt: null, lastError: null };
  await partner.save();
  return settlementInfo(partner);
};

/** How the merchant's checkout must split a payment for this fee (added to live quotes). */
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

/** GET /api/merchant/settlement/check?reference=&fee= : test a payment before going live. */
export const checkPayment = async (partner, query = {}) => {
  if (!hasSplit(partner)) throw new MerchantError(409, "SETTLEMENT_NOT_SET_UP", "Connect your payment gateway first");
  const reference = optionalString(query.reference, "reference", 120);
  if (!reference) throw new MerchantError(400, "VALIDATION_FAILED", "reference is required");
  const fee = query.fee === undefined ? null : Number(query.fee);
  const key = await loadKey(partner._id);
  let t;
  try {
    t = await verifyTransaction(partner.settlement.gateway, key, reference, partner.settlement.subaccountCode);
  } catch (e) {
    throw gatewayDown(e);
  }
  return {
    reference,
    found: t.found,
    paid: t.paid,
    status: t.status,
    amount: t.amount,
    currency: t.currency,
    riderrShare: t.riderrShare,
    enoughForFee: fee === null || t.riderrShare === null ? null : t.riderrShare >= fee,
  };
};

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/**
 * Before a live order is created: make sure Riderr is paid.
 * Returns { method: "split", claim } or { method: "billed" }.
 * A claim reserves the payment reference so it can't pay for two orders;
 * call attachClaim() once the delivery exists, or releaseClaim() if it fails.
 */
export const securePayment = async (partner, quote, body = {}) => {
  const fee = quote.fare.totalFare;
  const reference = optionalString(body.payment?.reference, "payment.reference", 120);

  if (!hasSplit(partner) || !reference) {
    if (partner.billing?.allowBilled) {
      await assertWithinCreditLimit(partner, fee);
      return { method: "billed" };
    }
    if (!hasSplit(partner)) {
      throw new MerchantError(402, "SETTLEMENT_NOT_SET_UP", "Connect your payment gateway in the Riderr developer portal (Settlement), so your checkout can pay Riderr's delivery fee by split payment.");
    }
    throw new MerchantError(400, "PAYMENT_REQUIRED", "Send payment.reference: the reference of the shopper's payment, split as the quote's settlement says");
  }

  const { gateway, subaccountCode } = partner.settlement;
  const key = await loadKey(partner._id);
  let t;
  try {
    t = await verifyTransaction(gateway, key, reference, subaccountCode);
  } catch (e) {
    if (e instanceof GatewayError && e.auth) {
      await Partner.updateOne({ _id: partner._id }, { $set: { "settlement.lastError": "The gateway refused the connected key" } });
      throw new MerchantError(409, "GATEWAY_KEY_REJECTED", "Your payment gateway refused the key you connected. Connect it again in the developer portal (Settlement).");
    }
    throw gatewayDown(e);
  }
  if (!t.found) throw new MerchantError(402, "PAYMENT_NOT_FOUND", `Your ${gateway} account has no payment with reference ${reference}`);
  if (!t.paid) throw new MerchantError(402, "PAYMENT_NOT_SUCCESSFUL", `That payment isn't successful (status: ${t.status || "unknown"}). Send the order once the shopper has paid.`, { gatewayStatus: t.status });
  if (t.currency && t.currency !== "NGN") throw new MerchantError(402, "PAYMENT_CURRENCY", "The payment must be in naira (NGN)");
  if (t.amount !== null && t.amount + 0.001 < fee) {
    throw new MerchantError(402, "SPLIT_TOO_SMALL", "The payment is smaller than the delivery fee", { fee, paid: t.amount });
  }
  if (t.riderrShare !== null && t.riderrShare + 0.001 < fee) {
    throw new MerchantError(402, t.riderrShare === 0 ? "SPLIT_MISSING" : "SPLIT_TOO_SMALL",
      t.riderrShare === 0
        ? "That payment wasn't split to Riderr. Split it as the quote's settlement says."
        : `Riderr's share of that payment (₦${t.riderrShare}) is less than the delivery fee (₦${fee}).`,
      { fee, riderrShare: t.riderrShare, subaccount: subaccountCode });
  }

  let claim;
  try {
    claim = await PartnerSettlement.create({
      partnerId: partner._id,
      gateway,
      paymentReference: reference,
      transactionId: t.transactionId,
      subaccountCode,
      orderAmount: t.amount,
      expectedFee: fee,
      verifiedShare: t.riderrShare,
      paidAt: t.paidAt ? new Date(t.paidAt) : null,
      status: "claimed",
    });
  } catch (e) {
    if (e?.code === 11000) {
      const other = await PartnerSettlement.findOne({ gateway, paymentReference: reference }).select("deliveryId partnerId").lean();
      throw new MerchantError(409, "PAYMENT_ALREADY_USED", "This payment has already been used for another delivery", {
        deliveryId: other?.deliveryId && String(other.partnerId) === String(partner._id) ? String(other.deliveryId) : null,
      });
    }
    throw e;
  }
  return { method: "split", claim };
};

export const releaseClaim = async (secured) => {
  if (secured?.method === "split") await PartnerSettlement.deleteOne({ _id: secured.claim._id, deliveryId: null });
};

/** The delivery exists: link the payment and record the fee as paid in the ledger. */
export const attachClaim = async (secured, delivery) => {
  if (secured?.method !== "split") return null;
  const c = secured.claim;
  const status = c.verifiedShare === null ? "unconfirmed" : "verified";
  await PartnerSettlement.updateOne(
    { _id: c._id },
    { $set: { deliveryId: delivery._id, referenceId: delivery.referenceId, merchantOrderRef: delivery.partnerOrderRef || null, status } }
  );
  await addEntry({
    partnerId: delivery.partnerId,
    type: "settlement",
    amount: -c.expectedFee,
    deliveryId: delivery._id,
    referenceId: delivery.referenceId,
    merchantOrderRef: delivery.partnerOrderRef || null,
    paymentReference: c.paymentReference,
    paidAt: c.paidAt || new Date(),
    description: `Paid by ${c.gateway} split (delivery ${delivery.referenceId})`,
    key: `split:${delivery._id}`,
  });
  return status;
};

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export const settlementRecordView = (s) => {
  const overdue = OPEN.includes(s.status) && Date.now() - new Date(s.createdAt).getTime() > overdueDays() * 86400000;
  return {
    id: String(s._id),
    deliveryId: s.deliveryId ? String(s.deliveryId) : null,
    referenceId: s.referenceId || null,
    merchantOrderRef: s.merchantOrderRef || null,
    gateway: s.gateway,
    paymentReference: s.paymentReference,
    orderAmount: s.orderAmount,
    expectedFee: s.expectedFee,
    verifiedShare: s.verifiedShare,
    status: s.status,
    overdue,
    paidAt: s.paidAt || null,
    gatewaySettlementId: s.gatewaySettlementId || null,
    settledAt: s.settledAt || null,
    settledBy: s.settledBy || null,
    note: s.note || null,
    createdAt: s.createdAt,
  };
};

/** Match one merchant's open fees against its gateway's settlements to Riderr. */
export const reconcilePartner = async (partnerId) => {
  const partner = await Partner.findById(partnerId);
  if (!partner || !hasSplit(partner)) return { checked: 0, settled: 0 };
  const open = await PartnerSettlement.find({ partnerId, status: { $in: OPEN }, gateway: partner.settlement.gateway }).sort({ createdAt: 1 }).limit(500);
  if (!open.length) return { checked: 0, settled: 0 };
  const key = await loadKey(partnerId);
  const from = new Date(new Date(open[0].createdAt).getTime() - 86400000);
  let settlements;
  try {
    settlements = await listSettlements(partner.settlement.gateway, key, partner.settlement.subaccountCode, from);
  } catch (e) {
    await Partner.updateOne({ _id: partnerId }, { $set: { "settlement.lastError": `Reconciliation: ${e.message}`.slice(0, 300) } });
    throw e;
  }
  const byRef = new Map();
  for (const s of settlements) for (const ref of s.references) byRef.set(ref, s);
  let settled = 0;
  const now = new Date();
  for (const rec of open) {
    const s = byRef.get(rec.paymentReference);
    if (s) {
      const r = await PartnerSettlement.updateOne(
        { _id: rec._id, status: { $in: OPEN } },
        { $set: { status: "settled", gatewaySettlementId: s.id, settledAt: s.settledAt ? new Date(s.settledAt) : now, settledBy: "reconciliation", lastReconciledAt: now } }
      );
      settled += r.modifiedCount;
    } else {
      await PartnerSettlement.updateOne({ _id: rec._id }, { $set: { lastReconciledAt: now } });
    }
  }
  if (partner.settlement.lastError?.startsWith("Reconciliation")) await Partner.updateOne({ _id: partnerId }, { $set: { "settlement.lastError": null } });
  return { checked: open.length, settled };
};

let lastOverdueAlert = 0;

/** The job: every merchant with open fees. */
export const reconcileAll = async () => {
  const partnerIds = await PartnerSettlement.distinct("partnerId", { status: { $in: OPEN } });
  let settled = 0;
  let failed = 0;
  for (const id of partnerIds) {
    try {
      settled += (await reconcilePartner(id)).settled;
    } catch (e) {
      failed++;
      console.error(`Settlement reconciliation for merchant ${id} failed:`, e.message);
    }
  }
  // Tell admins about overdue fees, at most once a day.
  if (Date.now() - lastOverdueAlert > 86400000) {
    const overdue = await PartnerSettlement.countDocuments({ status: { $in: OPEN }, createdAt: { $lt: new Date(Date.now() - overdueDays() * 86400000) } });
    if (overdue) {
      lastOverdueAlert = Date.now();
      const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
      await Promise.all(admins.map((a) => sendNotification({
        userId: a._id, type: "system", title: "Merchant fees not settled",
        message: `${overdue} merchant delivery fee(s) haven't reached Riderr's account after ${overdueDays()} days. Check Merchants > Settlements.`,
        data: { type: "merchant_settlements_overdue" },
      }).catch(() => {})));
    }
  }
  return { merchants: partnerIds.length, settled, failed };
};

const listFilter = (query = {}, partnerId = null) => {
  const filter = {};
  if (partnerId) filter.partnerId = partnerId;
  else if (query.partnerId) {
    if (!isObjectId(String(query.partnerId))) throw new MerchantError(400, "INVALID_ID", "Invalid partnerId");
    filter.partnerId = query.partnerId;
  }
  filter.status = query.status ? { $in: String(query.status).split(",") } : { $ne: "claimed" };
  if (query.overdue === "true") {
    filter.status = { $in: OPEN };
    filter.createdAt = { $lt: new Date(Date.now() - overdueDays() * 86400000) };
  }
  if (query.reference) filter.paymentReference = String(query.reference);
  return filter;
};

export const listSettlementRecords = async (query = {}, partnerId = null) => {
  const { page, limit, skip } = pageParams(query, 200);
  const filter = listFilter(query, partnerId);
  const [rows, total] = await Promise.all([
    PartnerSettlement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PartnerSettlement.countDocuments(filter),
  ]);
  return { records: rows.map(settlementRecordView), pagination: pagination(total, page, limit) };
};

/** Totals for admins (all merchants, or one). */
export const settlementSummary = async (partnerId = null) => {
  const match = { status: { $ne: "claimed" }, ...(partnerId ? { partnerId: new mongoose.Types.ObjectId(String(partnerId)) } : {}) };
  const rows = await PartnerSettlement.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 }, fees: { $sum: "$expectedFee" } } }]);
  const by = Object.fromEntries(rows.map((r) => [r._id, { count: r.count, fees: r.fees }]));
  const overdue = await PartnerSettlement.aggregate([
    { $match: { ...match, status: { $in: OPEN }, createdAt: { $lt: new Date(Date.now() - overdueDays() * 86400000) } } },
    { $group: { _id: null, count: { $sum: 1 }, fees: { $sum: "$expectedFee" } } },
  ]);
  const z = { count: 0, fees: 0 };
  return {
    verified: by.verified || z, // split confirmed, money on its way
    unconfirmed: by.unconfirmed || z, // paid, split not shown by the gateway
    settled: by.settled || z,
    writtenOff: by.written_off || z,
    overdue: overdue[0] ? { count: overdue[0].count, fees: overdue[0].fees } : z,
    overdueAfterDays: overdueDays(),
  };
};

/** Admin: confirm by hand (e.g. seen on the bank statement) or write off. */
export const resolveSettlement = async (id, body = {}, adminUserId) => {
  if (!["settled", "written_off"].includes(body.status)) throw new MerchantError(400, "VALIDATION_FAILED", "status must be settled or written_off");
  const note = optionalString(body.note, "note", 500);
  if (!note) throw new MerchantError(400, "VALIDATION_FAILED", "note is required: say how you checked it, or why it's written off");
  const rec = await PartnerSettlement.findById(id);
  if (!rec || rec.status === "claimed") throw new MerchantError(404, "NOT_FOUND", "Settlement record not found");
  if (!OPEN.includes(rec.status)) throw new MerchantError(409, "ALREADY_RESOLVED", `This fee is already ${rec.status}`);
  rec.status = body.status;
  rec.note = note;
  rec.resolvedBy = adminUserId;
  if (body.status === "settled") {
    rec.settledAt = body.settledAt ? new Date(body.settledAt) : new Date();
    if (Number.isNaN(rec.settledAt.getTime())) throw new MerchantError(400, "VALIDATION_FAILED", "settledAt must be a date");
    rec.settledBy = "admin";
    rec.gatewaySettlementId = optionalString(body.bankReference, "bankReference", 120) || rec.gatewaySettlementId;
  }
  await rec.save();
  return settlementRecordView(rec);
};
