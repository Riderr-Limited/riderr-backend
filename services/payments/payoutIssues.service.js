// services/payments/payoutIssues.service.js
// Why a rider payout failed, in plain words, and what happens next.
//
// Flutterwave refuses transfers for reasons that are either:
//   - Riderr's to fix (payout balance empty, server IP not whitelisted,
//     transfers not enabled, key rejected): admins are alerted, and the payout
//     is retried automatically once it's fixed.
//   - the rider's to fix (bank account details wrong): the rider is told,
//     and it's retried when they update their bank account.
//   - unclear (timeout): never retried automatically, because the money may
//     have gone. An admin checks Flutterwave and retries by hand.
import User from "../../models/user.models.js";
import { sendNotification } from "../../utils/notification.js";

const ISSUES = [
  {
    code: "PAYOUT_BALANCE_LOW",
    test: /insufficient|not enough (funds|balance)|low balance|balance is (too )?low/i,
    retry: true,
    rider: "Riderr is topping up its payout balance. Your money will be sent automatically.",
    admin: "Flutterwave payout balance is too low, so rider payouts are failing. Fund the NGN payout balance (Flutterwave dashboard → Balances), and they'll be retried automatically.",
  },
  {
    code: "PAYOUT_IP_NOT_WHITELISTED",
    test: /ip (address )?(is )?not whitelisted|whitelist/i,
    retry: true,
    rider: "Riderr is fixing a payment setting. Your money will be sent automatically.",
    admin: "Flutterwave refused transfers because the server's IP isn't whitelisted. Render's IP changes, so route transfers through a static-IP proxy: set FLW_PROXY_URL on Render (e.g. a QuotaGuard Static or Fixie URL) and whitelist the proxy's IP(s) in Flutterwave → Settings → IP Whitelisting. GET /api/admin/payouts/setup-check shows the IP to whitelist.",
  },
  {
    code: "PAYOUT_NOT_ENABLED",
    test: /not (enabled|activated|allowed) .*transfer|transfers? (are |is )?(not|disabled)|payouts? (are |is )?(not|disabled)|feature is not enabled|compliance|kyc.*(pending|incomplete)|account (is )?(not )?approved|cannot be processed.*account administrator|contact your account administrator/i,
    retry: true,
    rider: "Riderr is fixing a payment setting. Your money will be sent automatically.",
    admin: "Flutterwave refused the transfer at account level. “This request cannot be processed. Please contact your account administrator” usually means the server's IP isn't on Flutterwave's IP whitelist (the Render logs print the IP to add, and GET /api/admin/payouts/setup-check lists Render's current IPs); otherwise transfers aren't enabled (compliance/KYC). If the IPs are whitelisted, contact Flutterwave support to enable payouts/transfers on the live account; failed payouts will be retried automatically.",
  },
  {
    code: "PAYOUT_KEY_REJECTED",
    test: /invalid (authorization|secret|api)? ?key|unauthori[sz]ed|authentication/i,
    retry: true,
    rider: "Riderr is fixing a payment setting. Your money will be sent automatically.",
    admin: "Flutterwave rejected the secret key used for payouts. Check FLW_SECRET_KEY on Render (live key, not a test key).",
  },
  {
    code: "PAYOUT_BANK_DETAILS",
    test: /invalid (account|bank)|account (number )?(is )?invalid|resolve|could not (verify|find) account|account not found|bank code|beneficiary|dormant|closed|restricted/i,
    retry: false,
    riderAction: "rider_fix_bank_account",
    rider: "Your bank refused this payout. Check your bank account details (or add another account), and we'll send it again.",
    admin: "The rider's bank refused the transfer (account details wrong, closed or restricted). The rider has been asked to update their bank account.",
  },
  {
    code: "PAYOUT_AMOUNT",
    test: /minimum|maximum|limit|amount (is )?(too|below|above)/i,
    retry: false,
    rider: "This payout couldn't be sent automatically. Riderr support will send it.",
    admin: "Flutterwave refused the amount (below the minimum or above a limit). Send it by hand or combine it with the next payout.",
  },
  {
    code: "PAYOUT_TIMEOUT",
    test: /timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|network/i,
    retry: false,
    unsure: true,
    rider: "We're checking this payout with the bank. You'll be told when it's sent.",
    admin: "The transfer request timed out, so it may or may not have gone. Check Flutterwave before retrying (retry with confirmedNotSent).",
  },
];

const RIDER_ACTION = {
  rider_add_bank_account: { code: "PAYOUT_NO_BANK_ACCOUNT", retry: false, rider: "Add your bank account to receive this payout." },
  company_add_bank_account: { code: "PAYOUT_COMPANY_NO_BANK", retry: false, rider: "Your company hasn't set up its bank account yet, so it can't be paid." },
};

const UNKNOWN = {
  code: "PAYOUT_FAILED",
  retry: true,
  rider: "This payout didn't go through. We'll try again automatically.",
  admin: "A rider payout failed for a reason Riderr didn't recognise. See payoutError.",
};

/** Plain-words reason for a failed payout. */
export const classifyPayoutError = (message, requiresAction) => {
  if (requiresAction && RIDER_ACTION[requiresAction]) return { ...RIDER_ACTION[requiresAction], riderAction: requiresAction };
  const text = String(message || "");
  const found = ISSUES.find((i) => i.test.test(text)) || UNKNOWN;
  const { test, ...rest } = found;
  return rest;
};

// Automatic retries: 15 min, 30 min, 1 h, 2 h, 4 h, then every 8 h, up to 12 tries.
export const MAX_AUTO_RETRIES = Number(process.env.PAYOUT_MAX_AUTO_RETRIES || 12);
export const nextRetryAt = (attempts, now = new Date()) => {
  const minutes = Math.min(480, 15 * 2 ** Math.max(0, attempts - 1));
  return new Date(now.getTime() + minutes * 60000);
};

// Tell admins about problems only they can fix, at most once an hour each.
const lastAlert = new Map();
export const alertAdminsAboutPayouts = async (issue) => {
  if (!issue?.admin || issue.riderAction || !["PAYOUT_BALANCE_LOW", "PAYOUT_IP_NOT_WHITELISTED", "PAYOUT_NOT_ENABLED", "PAYOUT_KEY_REJECTED"].includes(issue.code)) return;
  const now = Date.now();
  if (now - (lastAlert.get(issue.code) || 0) < 60 * 60 * 1000) return;
  lastAlert.set(issue.code, now);
  try {
    const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
    await Promise.all(
      admins.map((a) =>
        sendNotification({
          userId: a._id,
          type: "system",
          priority: "urgent",
          title: "Rider payouts are failing",
          message: issue.admin,
          data: { type: "payout_problem", code: issue.code },
        }).catch(() => {})
      )
    );
  } catch (e) {
    console.error("Payout admin alert failed:", e.message);
  }
};
