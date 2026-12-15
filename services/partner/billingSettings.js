/**
 * How a merchant pays Riderr: prepaid (wallet) or postpaid (invoices).
 *
 * Merchants choose for themselves (at sign-up or later in the portal), with no
 * admin approval. Admins can change any setting and can lock the choice, after
 * which only an admin can change it.
 */
import { MerchantError } from "./common.js";
import { getBalance } from "./ledger.service.js";

export const BILLING_MODES = ["prepaid", "postpaid"];
export const BILLING_PERIODS = ["weekly", "monthly"];

export const readBillingMode = (value) => {
  if (!BILLING_MODES.includes(value)) throw new MerchantError(400, "VALIDATION_FAILED", "billingMode must be prepaid or postpaid");
  return value;
};

export const readBillingPeriod = (value) => {
  if (!BILLING_PERIODS.includes(value)) throw new MerchantError(400, "VALIDATION_FAILED", "billingPeriod must be weekly or monthly");
  return value;
};

const readTerms = (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 90) throw new MerchantError(400, "VALIDATION_FAILED", "paymentTermsDays must be a whole number of days from 0 to 90");
  return n;
};

const readCreditLimit = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new MerchantError(400, "VALIDATION_FAILED", "creditLimit must be 0 (no limit) or more, in naira");
  return Math.round(n);
};

/** Set the mode; switching to postpaid starts invoicing from now. Returns true if it changed. */
const setMode = (p, mode) => {
  const current = p.billing?.mode === "postpaid" ? "postpaid" : "prepaid";
  if (mode === current) return false;
  if (mode === "postpaid") {
    p.billing.postpaidSince = new Date();
    p.billing.lastInvoicedThrough = new Date();
  }
  p.billing.mode = mode;
  return true;
};

export const billingSettingsView = (p) => ({
  billingMode: p.billing?.mode === "postpaid" ? "postpaid" : "prepaid",
  billingPeriod: p.billing?.period || "monthly",
  paymentTermsDays: p.billing?.paymentTermsDays ?? 7,
  creditLimit: p.billing?.creditLimit || 0,
  billingLocked: !!p.billing?.locked,
});

/**
 * Admin: any of billingMode, billingPeriod, paymentTermsDays, creditLimit, billingLocked.
 * Returns { modeChanged }.
 */
export const applyAdminBillingSettings = (p, b = {}) => {
  let modeChanged = false;
  if (b.billingMode !== undefined) modeChanged = setMode(p, readBillingMode(b.billingMode));
  if (b.billingPeriod !== undefined) p.billing.period = readBillingPeriod(b.billingPeriod);
  if (b.paymentTermsDays !== undefined) p.billing.paymentTermsDays = readTerms(b.paymentTermsDays);
  if (b.creditLimit !== undefined) p.billing.creditLimit = readCreditLimit(b.creditLimit);
  if (b.billingLocked !== undefined) {
    if (typeof b.billingLocked !== "boolean") throw new MerchantError(400, "VALIDATION_FAILED", "billingLocked must be true or false");
    p.billing.locked = b.billingLocked;
  }
  return { modeChanged };
};

/** Sign-up: the merchant may pick billingMode and billingPeriod (both optional). */
export const applySignupBillingChoice = (p, b = {}) => {
  if (b.billingMode !== undefined && b.billingMode !== null && b.billingMode !== "") setMode(p, readBillingMode(b.billingMode));
  if (b.billingPeriod !== undefined && b.billingPeriod !== null && b.billingPeriod !== "") p.billing.period = readBillingPeriod(b.billingPeriod);
};

/**
 * Merchant (portal): billingMode and/or billingPeriod, no approval needed.
 * - Refused while an admin has locked the settings.
 * - Postpaid to prepaid only once nothing is owed, so no charges are left uninvoiced.
 */
export const applyMerchantBillingChoice = async (p, b = {}) => {
  const allowed = ["billingMode", "billingPeriod"];
  const sent = Object.keys(b).filter((k) => b[k] !== undefined);
  const other = sent.find((k) => !allowed.includes(k));
  if (other) throw new MerchantError(400, "VALIDATION_FAILED", `${other} can only be changed by Riderr. You can change billingMode and billingPeriod.`);
  if (!sent.length) throw new MerchantError(400, "VALIDATION_FAILED", "Send billingMode and/or billingPeriod");
  if (p.billing?.locked) {
    throw new MerchantError(403, "BILLING_LOCKED", "Riderr has set how your business pays. Contact Riderr to change it.");
  }

  const mode = b.billingMode !== undefined ? readBillingMode(b.billingMode) : null;
  const period = b.billingPeriod !== undefined ? readBillingPeriod(b.billingPeriod) : null;

  if (mode === "prepaid" && p.billing?.mode === "postpaid") {
    const { owed } = await getBalance(p._id);
    if (owed > 0) {
      throw new MerchantError(409, "BALANCE_OUTSTANDING", `Pay what you owe (₦${owed.toLocaleString()}) before switching to prepaid.`, { owed });
    }
  }
  const modeChanged = mode ? setMode(p, mode) : false;
  if (period) p.billing.period = period;
  return { modeChanged };
};
