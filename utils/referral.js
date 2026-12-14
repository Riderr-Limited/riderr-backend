// Referral codes and invite links, for customers and riders.
//
//  - Rider codes:    "RDR" + 5 chars, on Driver.referralCode (services/rider/incentives.service.js).
//                    Riders who refer riders earn the referral programme's bonus.
//  - Customer codes: 8 hex chars, on User.metadata.referralCode. Recorded on the
//                    new customer as metadata.referredBy (no reward attached yet).
//
// Invite links look like  <INVITE_BASE_URL>/r/<CODE>  (routes/invite.routes.js).
// The page opens the app when it is installed and the store when it isn't.

import User from "../models/user.models.js";
import Driver from "../models/riders.models.js";

export const RIDER_CODE = /^RDR[A-Z0-9]{5}$/;
export const CUSTOMER_CODE = /^[A-F0-9]{8}$/;

export const normalizeCode = (raw) => String(raw ?? "").trim().toUpperCase();

/** Public base URL invite links point at. Set INVITE_BASE_URL to use your own domain. */
export const inviteBaseUrl = () =>
  (process.env.INVITE_BASE_URL || process.env.PUBLIC_BASE_URL || "https://riderr-backend.onrender.com").replace(/\/+$/, "");

export const inviteUrl = (code) => `${inviteBaseUrl()}/r/${encodeURIComponent(code)}`;

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || null;

/**
 * Who a code belongs to, or null if it isn't a live code.
 * @returns {Promise<{ kind: "rider"|"customer", userId, driverId?, firstName } | null>}
 */
export const resolveReferralCode = async (raw) => {
  const code = normalizeCode(raw);
  if (RIDER_CODE.test(code)) {
    const d = await Driver.findOne({ referralCode: code, onboardingType: "individual" })
      .select("_id userId")
      .populate("userId", "name isActive")
      .lean();
    if (!d?.userId || d.userId.isActive === false) return null;
    return { kind: "rider", userId: d.userId._id, driverId: d._id, firstName: firstName(d.userId.name) };
  }
  if (CUSTOMER_CODE.test(code)) {
    const u = await User.findOne({ "metadata.referralCode": code, role: "customer", isActive: { $ne: false } })
      .select("_id name")
      .lean();
    if (!u) return null;
    return { kind: "customer", userId: u._id, firstName: firstName(u.name) };
  }
  return null;
};

/** A customer's code, creating it for accounts made before codes existed. */
export const ensureCustomerReferralCode = async (user) => {
  if (user.metadata?.referralCode) return user.metadata.referralCode;
  const code = String(user._id).slice(-8).toUpperCase();
  await User.updateOne(
    { _id: user._id, "metadata.referralCode": { $in: [null, ""] } },
    { $set: { "metadata.referralCode": code } },
  );
  const fresh = await User.findById(user._id).select("metadata.referralCode").lean();
  return fresh?.metadata?.referralCode || code;
};
