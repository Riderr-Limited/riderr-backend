import User from "../models/user.models.js";
import Driver from "../models/riders.models.js";
import { generateAccessToken, generateRefreshToken } from "./auth.controller.js";
import {
  SocialAuthError,
  verifyGoogleIdToken,
  verifyAppleIdToken,
  exchangeAppleAuthorizationCode,
} from "../services/socialAuth.service.js";
import { resolveReferralCode } from "../utils/referral.js";

/**
 * ============================================================================
 * "CONTINUE WITH GOOGLE / APPLE"
 * ============================================================================
 *
 * One endpoint per provider; both sign in an existing account or create one.
 *
 *  1. An account already linked to this provider identity (`sub`) signs in,
 *     whatever its email is now.
 *  2. Otherwise an account with the same email is linked, provided the
 *     provider has verified the email. If that account never verified its
 *     email, someone else may have registered it with this address and know
 *     its password, so the password is removed and every session ended
 *     before the real owner is let in (account pre-hijacking).
 *  3. Otherwise a new customer account is created. It is email-verified (the
 *     provider vouched for it) but has no phone or password yet: the app
 *     collects the phone through POST /auth/complete-profile.
 *
 * Staff accounts (admin, company_admin) never sign in this way.
 */

const PROVIDER_LABEL = { google: "Google", apple: "Apple" };
const SOCIAL_BLOCKED_ROLES = ["admin", "company_admin"];
const NG_PHONE = /^(\+234|0)[7-9][0-1]\d{8}$/;

const fail = (res, status, code, message, extra = {}) =>
  res.status(status).json({ success: false, code, message, ...extra });

/** A display name the schema accepts (2..100 chars). */
function pickName(...candidates) {
  for (const c of candidates) {
    const name = typeof c === "string" ? c.replace(/\s+/g, " ").trim() : "";
    if (name.length >= 2) return name.slice(0, 100);
  }
  return "Riderr User";
}

function nameFromEmail(email) {
  if (!email || /privaterelay\.appleid\.com$/i.test(email)) return null;
  const local = email.split("@")[0].replace(/[._\-+0-9]+/g, " ").trim();
  return local ? local.replace(/\b\w/g, (c) => c.toUpperCase()) : null;
}

/** "08031234567" and "+2348031234567" are the same number. */
function phoneVariants(phone) {
  const p = phone.replace(/[\s\-()]/g, "");
  if (p.startsWith("+234")) return [p, `0${p.slice(4)}`];
  if (p.startsWith("0")) return [p, `+234${p.slice(1)}`];
  return [p];
}

/** Same shape as POST /auth/login returns, so the app handles both alike. */
export async function buildUserPayload(user) {
  const userObject = user.toObject();
  delete userObject.password;
  delete userObject.refreshToken;
  delete userObject.emailVerificationToken;
  delete userObject.resetPasswordToken;
  delete userObject.resetPasswordExpires;
  if (userObject.authProviders?.apple) delete userObject.authProviders.apple.refreshToken;

  let driverProfile = null;
  if (user.role === "driver") {
    const d = await Driver.findOne({ userId: user._id });
    if (d) {
      driverProfile = {
        _id: d._id,
        licenseNumber: d.licenseNumber,
        licenseExpiry: d.licenseExpiry,
        vehicleType: d.vehicleType,
        vehicleMake: d.vehicleMake,
        vehicleModel: d.vehicleModel,
        vehicleYear: d.vehicleYear,
        vehicleColor: d.vehicleColor,
        plateNumber: d.plateNumber,
        approvalStatus: d.approvalStatus,
        isOnline: d.isOnline,
        isAvailable: d.isAvailable,
        canAcceptDeliveries: d.canAcceptDeliveries,
        currentLocation: d.currentLocation,
        rating: d.rating,
        totalRides: d.totalRides,
        earnings: d.earnings,
      };
    }
  }

  return {
    ...userObject,
    hasPassword: user.hasPassword !== false,
    linkedProviders: ["google", "apple"].filter((p) => user.authProviders?.[p]?.sub),
    needsProfile: !user.phone,
    driverProfile,
  };
}

const findBySub = (provider, sub) =>
  User.findOne({ [`authProviders.${provider}.sub`]: sub }).select("+refreshToken");

/**
 * Finds, links or creates the account for a verified provider identity.
 * @returns {{ user, isNewUser: boolean, linked: boolean }}
 */
async function resolveAccount(provider, profile, { fallbackName, platform }) {
  const label = PROVIDER_LABEL[provider];

  // 1. Already linked.
  let user = await findBySub(provider, profile.sub);
  if (user) return { user, isNewUser: false, linked: false };

  if (!profile.email) {
    // Apple omits the email after the first authorization if the app never
    // asked for it. Without one we can neither match nor create an account.
    throw new SocialAuthError(
      400,
      "SOCIAL_EMAIL_MISSING",
      `${label} didn't share an email address. Allow email access, or sign up with your email and password.`,
    );
  }

  // 2. Same email: link.
  user = await User.findOne({ email: profile.email }).select("+refreshToken +password");
  if (user) {
    if (!profile.emailVerified) {
      throw new SocialAuthError(
        409,
        "EMAIL_NOT_VERIFIED_BY_PROVIDER",
        `An account with ${profile.email} already exists. Sign in with your password, or verify this email with ${label} first.`,
      );
    }
    if (SOCIAL_BLOCKED_ROLES.includes(user.role)) {
      throw new SocialAuthError(403, "ROLE_NOT_ALLOWED", `This account can't sign in with ${label}. Use your email and password.`);
    }
    const existingSub = user.authProviders?.[provider]?.sub;
    if (existingSub && existingSub !== profile.sub) {
      throw new SocialAuthError(
        409,
        "PROVIDER_ACCOUNT_MISMATCH",
        `This email is already linked to a different ${label} account.`,
      );
    }

    user.set(`authProviders.${provider}`, {
      sub: profile.sub,
      email: profile.email,
      linkedAt: new Date(),
    });

    if (!user.isVerified) {
      // Nobody ever proved they own this address; the provider just did.
      user.password = undefined;
      user.hasPassword = false;
      user.refreshToken = null;
      user.emailVerificationToken = null;
      user.emailVerificationExpires = null;
      user.isVerified = true;
      user.emailVerifiedAt = new Date();
    }
    return { user, isNewUser: false, linked: true };
  }

  // 3. New customer.
  try {
    user = new User({
      role: "customer",
      name: pickName(profile.name, fallbackName, nameFromEmail(profile.email)),
      email: profile.email,
      hasPassword: false,
      avatarUrl: profile.picture || null,
      isVerified: true,
      emailVerifiedAt: new Date(),
      isActive: true,
      authProviders: {
        [provider]: { sub: profile.sub, email: profile.email, linkedAt: new Date() },
      },
      metadata: { signupSource: ["ios", "android"].includes(platform) ? platform : "web" },
    });
    await user.save();
    return { user, isNewUser: true, linked: false };
  } catch (err) {
    // Two taps raced: the other request created it first. Use that one.
    if (err?.code === 11000) {
      const existing = await findBySub(provider, profile.sub);
      if (existing) return { user: existing, isNewUser: false, linked: false };
      throw new SocialAuthError(409, "ACCOUNT_EXISTS", "An account with this email already exists. Please try again.");
    }
    throw err;
  }
}

/** Shared tail of both endpoints: gatekeeping, tokens, response. */
async function completeSignIn(req, res, provider, profile, opts = {}) {
  const { user, isNewUser, linked } = await resolveAccount(provider, profile, {
    fallbackName: opts.fallbackName,
    platform: req.body?.platform,
  });

  if (user.isDeleted) {
    return fail(res, 403, "ACCOUNT_DELETED", "This account has been deleted.");
  }
  if (!user.isActive) {
    return fail(res, 403, "ACCOUNT_DEACTIVATED", "This account is deactivated. Contact support to restore it.");
  }
  if (user.isLocked) {
    return fail(res, 403, "ACCOUNT_LOCKED", "This account is temporarily locked. Try again later.");
  }
  if (SOCIAL_BLOCKED_ROLES.includes(user.role)) {
    return fail(res, 403, "ROLE_NOT_ALLOWED", `This account can't sign in with ${PROVIDER_LABEL[provider]}.`);
  }

  if (opts.appleRefreshToken) {
    user.set("authProviders.apple.refreshToken", opts.appleRefreshToken);
  }

  const refreshToken = generateRefreshToken({ userId: user._id });
  user.refreshToken = refreshToken;
  user.lastLoginAt = new Date();
  user.loginAttempts = 0;
  // Older records may fail validators added since they were written; only
  // check what this request changed.
  await user.save({ validateModifiedOnly: true });

  const accessToken = generateAccessToken({
    userId: user._id,
    role: user.role,
    isVerified: user.isVerified,
  });

  const payload = await buildUserPayload(user);

  return res.status(isNewUser ? 201 : 200).json({
    success: true,
    message: isNewUser
      ? "Account created"
      : linked
        ? `${PROVIDER_LABEL[provider]} linked to your account`
        : "Login successful",
    data: {
      accessToken,
      refreshToken,
      user: payload,
      isNewUser,
      linked,
      needsProfile: payload.needsProfile,
    },
  });
}

function handleError(res, error, provider) {
  if (error instanceof SocialAuthError) {
    return fail(res, error.status, error.code, error.message);
  }
  console.error(` ${provider} sign-in error:`, error);
  return fail(res, 500, "SOCIAL_AUTH_FAILED", "Sign-in failed. Please try again.", {
    error: process.env.NODE_ENV === "development" ? error.message : undefined,
  });
}

/**
 * @desc    Sign in / sign up with Google
 * @route   POST /api/auth/google
 * @body    { idToken, platform? }
 * @access  Public
 */
export const googleAuth = async (req, res) => {
  try {
    const profile = await verifyGoogleIdToken(req.body?.idToken);
    return await completeSignIn(req, res, "google", profile);
  } catch (error) {
    return handleError(res, error, "Google");
  }
};

/**
 * @desc    Sign in / sign up with Apple
 * @route   POST /api/auth/apple
 * @body    { identityToken, rawNonce, authorizationCode?, fullName?: { givenName, familyName }, platform? }
 * @access  Public
 */
export const appleAuth = async (req, res) => {
  try {
    const { identityToken, rawNonce, authorizationCode, fullName } = req.body || {};
    const profile = await verifyAppleIdToken(identityToken, rawNonce);

    const fallbackName = [fullName?.givenName, fullName?.familyName]
      .filter((s) => typeof s === "string" && s.trim())
      .join(" ");

    const appleRefreshToken = await exchangeAppleAuthorizationCode(authorizationCode);

    return await completeSignIn(req, res, "apple", profile, { fallbackName, appleRefreshToken });
  } catch (error) {
    return handleError(res, error, "Apple");
  }
};

/**
 * @desc    Add the details a Google/Apple sign-up doesn't provide (phone, and
 *          optionally a corrected name). Also usable by anyone to set them.
 * @route   POST /api/auth/complete-profile
 * @body    { phone, name?, referralCode? }
 * @access  Private
 */
export const completeProfile = async (req, res) => {
  try {
    const { phone, name, referralCode } = req.body || {};
    const user = await User.findById(req.user._id);
    if (!user) return fail(res, 404, "USER_NOT_FOUND", "User not found");

    if (name !== undefined) {
      const clean = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
      if (clean.length < 2 || clean.length > 100) {
        return fail(res, 400, "INVALID_NAME", "Enter your full name (2 to 100 characters)");
      }
      user.name = clean;
    }

    if (!phone && !user.phone) {
      return fail(res, 400, "PHONE_REQUIRED", "Phone number is required");
    }

    if (phone) {
      const normalized = String(phone).replace(/[\s\-()]/g, "");
      if (!NG_PHONE.test(normalized)) {
        return fail(res, 400, "INVALID_PHONE", "Enter a valid Nigerian phone number, e.g. 08012345678");
      }
      const taken = await User.findOne({
        phone: { $in: phoneVariants(normalized) },
        _id: { $ne: user._id },
      }).select("_id");
      if (taken) {
        return fail(
          res,
          409,
          "PHONE_IN_USE",
          "This phone number is already used by another Riderr account. Use a different number, or sign in to that account.",
        );
      }
      user.phone = normalized;
    }

    // An invite code from the link they came in on. Only for a new customer
    // not yet linked to anyone; a bad code never blocks finishing sign-up.
    if (
      referralCode &&
      user.role === "customer" &&
      !user.metadata?.referredBy &&
      Date.now() - new Date(user.createdAt).getTime() < 7 * 24 * 3600 * 1000
    ) {
      const owner = await resolveReferralCode(referralCode).catch(() => null);
      if (owner && String(owner.userId) !== String(user._id)) {
        user.set("metadata.referredBy", owner.userId);
      }
    }

    try {
      await user.save({ validateModifiedOnly: true });
    } catch (err) {
      if (err?.code === 11000) {
        return fail(res, 409, "PHONE_IN_USE", "This phone number is already used by another Riderr account.");
      }
      if (err?.name === "ValidationError") {
        return fail(res, 400, "VALIDATION_FAILED", Object.values(err.errors)[0]?.message || "Invalid details");
      }
      throw err;
    }

    return res.status(200).json({
      success: true,
      message: "Profile updated",
      data: { user: await buildUserPayload(user) },
    });
  } catch (error) {
    console.error(" Complete profile error:", error);
    return fail(res, 500, "COMPLETE_PROFILE_FAILED", "Couldn't save your details. Please try again.");
  }
};
