// services/partner/gateways.service.js
// Talks to a merchant's OWN payment gateway account (Paystack or Flutterwave),
// with the secret key the merchant connected in the developer portal, to:
//   - check the key works;
//   - create Riderr's subaccount on the merchant's account (Riderr's bank
//     account), so the gateway pays Riderr's delivery fee straight to Riderr;
//   - verify a shopper's payment and how much of it was split to Riderr;
//   - list the gateway's settlements to Riderr's subaccount (reconciliation).
//
// Every reply is read defensively: gateways add and rename fields, and a
// field we can't find is reported as unknown (null), never guessed.
// Base URLs can be overridden for tests only.
import axios from "axios";

export const GATEWAYS = ["paystack", "flutterwave"];

export class GatewayError extends Error {
  constructor(message, { auth = false, notFound = false, status = null } = {}) {
    super(message);
    this.auth = auth; // the key was refused
    this.notFound = notFound;
    this.status = status;
  }
}

const base = (gateway) =>
  gateway === "paystack"
    ? process.env.PAYSTACK_API_BASE_URL || "https://api.paystack.co"
    : process.env.FLW_PARTNER_API_BASE_URL || "https://api.flutterwave.com/v3";

const client = (gateway, key) =>
  axios.create({ baseURL: base(gateway), timeout: 20000, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } });

const call = async (gateway, key, method, url, data) => {
  try {
    const r = await client(gateway, key).request({ method, url, data });
    return r.data;
  } catch (e) {
    const status = e.response?.status || null;
    const msg = e.response?.data?.message || e.message;
    throw new GatewayError(`${gateway}: ${msg}`, { auth: status === 401 || status === 403, notFound: status === 404, status });
  }
};

/** "live", "test" or null (doesn't look like a secret key of that gateway). */
export const keyMode = (gateway, key) => {
  const k = String(key || "");
  if (gateway === "paystack") return k.startsWith("sk_live_") ? "live" : k.startsWith("sk_test_") ? "test" : null;
  if (gateway === "flutterwave") return /^FLWSECK_TEST-/.test(k) ? "test" : /^FLWSECK-/.test(k) ? "live" : null;
  return null;
};

/** Throws GatewayError if the key doesn't work. */
export const checkKey = async (gateway, key) => {
  if (gateway === "paystack") await call(gateway, key, "get", "/balance");
  else await call(gateway, key, "get", "/balances/NGN");
};

/**
 * Create Riderr's subaccount on the merchant's account. Its default split
 * gives Riderr nothing, so only payments that name Riderr's share (as each
 * quote explains) pay Riderr: a merchant can't send Riderr a whole order by
 * mistake.
 */
export const createRiderrSubaccount = async (gateway, key, bank, partner) => {
  if (gateway === "paystack") {
    const r = await call(gateway, key, "post", "/subaccount", {
      business_name: bank.accountName || "Riderr Deliveries",
      settlement_bank: bank.bankCode,
      account_number: bank.accountNumber,
      percentage_charge: 100, // the merchant (main account) keeps 100% unless a payment sets Riderr's share
      description: `Riderr delivery fees for ${partner.businessName}`,
    });
    const code = r?.data?.subaccount_code;
    if (!code) throw new GatewayError("paystack: no subaccount_code in the reply");
    return code;
  }
  const r = await call(gateway, key, "post", "/subaccounts", {
    account_bank: bank.bankCode,
    account_number: bank.accountNumber,
    business_name: bank.accountName || "Riderr Deliveries",
    business_email: bank.email || undefined,
    business_mobile: bank.phone || partner.contactPhone,
    country: "NG",
    split_type: "percentage",
    split_value: 1, // the merchant (main account) keeps 100% unless a payment sets Riderr's share
  });
  const code = r?.data?.subaccount_id;
  if (!code) throw new GatewayError("flutterwave: no subaccount_id in the reply");
  return code;
};

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Riderr's share of a Paystack transaction, in naira, or 0 if Riderr isn't in the split. */
const paystackShare = (d, code) => {
  // Single split: data.subaccount is the subaccount, data.fees_split.subaccount its share (kobo).
  if (d.subaccount?.subaccount_code === code) {
    const s = num(d.fees_split?.subaccount);
    return s === null ? null : s / 100;
  }
  // Multi-split: data.split.shares.subaccounts[] { subaccount_code, amount (kobo) }.
  const shares = d.split?.shares?.subaccounts;
  if (Array.isArray(shares)) {
    const mine = shares.find((s) => s?.subaccount_code === code || s?.subaccount === code);
    if (mine) {
      const s = num(mine.amount);
      return s === null ? null : s / 100;
    }
  }
  return 0;
};

/** Riderr's share of a Flutterwave transaction, in naira, or null when the reply doesn't say. */
const flutterwaveShare = (d, code) => {
  const lists = [d.subaccounts, d.meta?.subaccounts, d.split?.subaccounts].filter(Array.isArray);
  for (const list of lists) {
    const mine = list.find((s) => [s?.id, s?.subaccount_id, s?.subaccount].includes(code));
    if (mine) return num(mine.amount ?? mine.transaction_charge ?? mine.share);
  }
  return null;
};

/**
 * A shopper's payment, as the gateway sees it:
 * { found, paid, status, amount, currency, transactionId, paidAt, riderrShare }
 * amount and riderrShare in naira; riderrShare null = the gateway didn't say.
 */
export const verifyTransaction = async (gateway, key, reference, subaccountCode) => {
  try {
    if (gateway === "paystack") {
      const r = await call(gateway, key, "get", `/transaction/verify/${encodeURIComponent(reference)}`);
      const d = r?.data || {};
      return {
        found: true,
        paid: d.status === "success",
        status: d.status || null,
        amount: num(d.amount) === null ? null : num(d.amount) / 100,
        currency: String(d.currency || "").toUpperCase() || null,
        transactionId: d.id ? String(d.id) : null,
        paidAt: d.paid_at || d.paidAt || null,
        reference: d.reference || null,
        riderrShare: paystackShare(d, subaccountCode),
      };
    }
    const r = await call(gateway, key, "get", `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
    const d = r?.data || {};
    return {
      found: true,
      paid: d.status === "successful",
      status: d.status || null,
      amount: num(d.amount),
      currency: String(d.currency || "").toUpperCase() || null,
      transactionId: d.id ? String(d.id) : null,
      paidAt: d.created_at || null,
      reference: d.tx_ref || null,
      riderrShare: flutterwaveShare(d, subaccountCode),
    };
  } catch (e) {
    // Both gateways answer 400/404 for an unknown reference.
    if (e instanceof GatewayError && (e.notFound || (e.status === 400 && /not found|no transaction/i.test(e.message)))) {
      return { found: false, paid: false, status: null, amount: null, currency: null, transactionId: null, paidAt: null, reference: null, riderrShare: null };
    }
    throw e;
  }
};

const refsIn = (value, out = new Set()) => {
  if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
  else if (value && typeof value === "object") {
    for (const k of ["reference", "tx_ref", "txref", "transaction_reference"]) if (typeof value[k] === "string") out.add(value[k]);
    Object.values(value).forEach((v) => (v && typeof v === "object" ? refsIn(v, out) : null));
  }
  return out;
};

/**
 * Settlements the gateway paid to Riderr's subaccount since `from`, each with
 * the payment references it covers: [{ id, settledAt, amount, references: [] }].
 */
export const listSettlements = async (gateway, key, subaccountCode, from) => {
  const out = [];
  if (gateway === "paystack") {
    const r = await call(gateway, key, "get", `/settlement?subaccount=${encodeURIComponent(subaccountCode)}&from=${from.toISOString()}&perPage=100`);
    for (const s of r?.data || []) {
      if (s?.status && !/success|processed|paid/i.test(s.status)) continue;
      const t = await call(gateway, key, "get", `/settlement/${s.id}/transactions?perPage=100`);
      out.push({ id: String(s.id), settledAt: s.settlement_date || s.settled_at || s.updatedAt || null, amount: num(s.total_amount) === null ? null : num(s.total_amount) / 100, references: [...refsIn(t?.data || [])] });
    }
    return out;
  }
  const day = from.toISOString().slice(0, 10);
  const r = await call(gateway, key, "get", `/settlements?subaccount_id=${encodeURIComponent(subaccountCode)}&from=${day}`);
  for (const s of r?.data || []) {
    if (s?.status && !/complete|success|paid/i.test(s.status)) continue;
    const detail = await call(gateway, key, "get", `/settlements/${s.id}`);
    out.push({ id: String(s.id), settledAt: s.settlement_date || s.due_date || s.created_at || null, amount: num(s.net_amount ?? s.gross_amount), references: [...refsIn(detail?.data || {})] });
  }
  return out;
};
