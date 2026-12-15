// controllers/merchantPortal.controller.js
// Developer portal for merchants (/api/merchant). The portal is a website our
// frontend builds; merchants log in with the normal /api/auth endpoints
// (role "merchant") and manage everything they need to integrate:
// business details, API keys, pickup locations, webhooks, deliveries and
// their balance with Riderr. Guide: DEVELOPER_PORTAL_API.md.
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import validator from "validator";
import User from "../models/user.models.js";
import Partner, { pickupLocationView } from "../models/partner.model.js";
import { generateOTP, sendVerificationEmail } from "../services/email.service.js";
import { createQuote } from "../services/partner/quote.service.js";
import { listOrders, getOrder, getOrderCodes, cancelOrder } from "../services/partner/order.service.js";
import { getBillingSummary, listEntries } from "../services/partner/ledger.service.js";
import { startPayment, listPayments, getPayment } from "../services/partner/payment.service.js";
import { listInvoices, getInvoice, applyPayments } from "../services/partner/invoice.service.js";
import { getRates, ratesView, readCommission } from "../services/partner/pricing.service.js";
import { activeCards, cardView } from "../services/pricing/fareEngine.js";
import { applySignupBillingChoice, applyMerchantBillingChoice, billingSettingsView } from "../services/partner/billingSettings.js";
import { checkWebhookUrl, sendTestPing, listEvents, resendEvent } from "../services/partner/webhook.service.js";
import {
  MerchantError, requireString, optionalString, requirePhone, requireCoords, parseMode, isObjectId,
} from "../services/partner/common.js";

const ok = (res, data, status = 200, extra = {}) => res.status(status).json({ success: true, ...extra, data });

// ---------------------------------------------------------------------------
// Sign up (public)
// ---------------------------------------------------------------------------

/** POST /api/merchant/signup */
export const signupMerchant = async (req, res) => {
  const b = req.body || {};
  const businessName = requireString(b.businessName, "businessName", 120);
  const contactName = requireString(b.contactName || b.name, "contactName", 100);
  if (contactName.length < 2) throw new MerchantError(400, "VALIDATION_FAILED", "contactName must be at least 2 characters");
  const email = requireString(b.email, "email", 200).toLowerCase();
  if (!validator.isEmail(email)) throw new MerchantError(400, "VALIDATION_FAILED", "Enter a valid email address");
  const phone = requirePhone(b.phone, "phone");
  if (typeof b.password !== "string" || b.password.length < 8) throw new MerchantError(400, "VALIDATION_FAILED", "password must be at least 8 characters");
  const website = optionalString(b.website, "website", 300);
  if (website && !validator.isURL(website, { require_protocol: true })) throw new MerchantError(400, "VALIDATION_FAILED", "website must be a full URL, e.g. https://shop.example.com");
  // Optional: how the business wants to pay (prepaid by default). No approval needed.
  const signupBilling = { mode: "prepaid", period: "monthly" };
  applySignupBillingChoice({ billing: signupBilling }, b);

  const exists = await User.exists({ $or: [{ email }, { phone }] });
  if (exists) throw new MerchantError(409, "ACCOUNT_EXISTS", "An account with this email or phone number already exists. Log in instead, or use different details.");

  const code = generateOTP();
  const session = await mongoose.startSession();
  let user;
  let partner;
  try {
    await session.withTransaction(async () => {
      [user] = await User.create(
        [
          {
            role: "merchant",
            name: contactName,
            email,
            phone,
            password: await bcrypt.hash(b.password, 10),
            emailVerificationToken: code,
            emailVerificationExpires: Date.now() + 10 * 60 * 1000,
            isVerified: false,
            isActive: true,
          },
        ],
        { session }
      );
      [partner] = await Partner.create(
        [
          {
            ownerUserId: user._id,
            businessName,
            contactName,
            contactEmail: email,
            contactPhone: phone,
            website,
            businessAddress: optionalString(b.businessAddress, "businessAddress", 300),
            cacNumber: optionalString(b.cacNumber, "cacNumber", 50),
            status: "pending_review",
            billing: signupBilling,
          },
        ],
        { session }
      );
    });
  } catch (e) {
    if (e?.code === 11000) throw new MerchantError(409, "ACCOUNT_EXISTS", "An account with this email or phone number already exists.");
    throw e;
  } finally {
    await session.endSession();
  }

  const emailResult = await sendVerificationEmail(email, code, contactName).catch(() => null);

  ok(
    res,
    {
      user: { id: String(user._id), name: user.name, email: user.email, phone: user.phone, role: user.role },
      merchant: partner.toPortalJSON(),
      nextStep: "verify_email",
      ...(process.env.NODE_ENV === "development" ? { debug: { verificationCode: code, emailSent: !!emailResult?.success } } : {}),
    },
    201,
    { message: "Account created. We've emailed a 6-digit code: verify it with POST /api/auth/verify-email, then log in." }
  );
};

// ---------------------------------------------------------------------------
// Logged-in merchant
// ---------------------------------------------------------------------------

/** Loads the merchant (Partner) of the logged-in user into req.partner. */
export const loadMerchant = async (req, res, next) => {
  const partner = await Partner.findOne({ ownerUserId: req.user._id });
  if (!partner) throw new MerchantError(404, "MERCHANT_NOT_FOUND", "No merchant account is linked to this login");
  req.partner = partner;
  next();
};

const requireVerifiedEmail = (req) => {
  if (!req.user.isVerified) throw new MerchantError(403, "EMAIL_NOT_VERIFIED", "Verify your email first (POST /api/auth/verify-email)");
};

/** GET /account */
export const getAccount = async (req, res) => {
  ok(res, {
    ...req.partner.toPortalJSON(),
    emailVerified: !!req.user.isVerified,
    onboarding: onboardingChecklist(req.partner, req.user),
  });
};

const onboardingChecklist = (p, user) => {
  const steps = [
    { step: "verify_email", done: !!user.isVerified },
    { step: "add_pickup_location", done: p.activePickupLocations().length > 0 },
    { step: "create_test_key", done: !!p.keys?.test?.hash },
    { step: "set_test_webhook", done: !!p.webhooks?.test?.url },
    { step: "riderr_approval", done: p.status === "active" },
    { step: "create_live_key", done: !!p.keys?.live?.hash },
    { step: "set_live_webhook", done: !!p.webhooks?.live?.url },
  ];
  return { steps, nextStep: steps.find((s) => !s.done)?.step || null };
};

/** PUT /account: business details (shown to Riderr for approval). */
export const updateAccount = async (req, res) => {
  const b = req.body || {};
  const p = req.partner;
  if (b.businessName !== undefined) p.businessName = requireString(b.businessName, "businessName", 120);
  if (b.contactName !== undefined) p.contactName = requireString(b.contactName, "contactName", 100);
  if (b.contactPhone !== undefined) p.contactPhone = requirePhone(b.contactPhone, "contactPhone");
  if (b.website !== undefined) {
    const w = optionalString(b.website, "website", 300);
    if (w && !validator.isURL(w, { require_protocol: true })) throw new MerchantError(400, "VALIDATION_FAILED", "website must be a full URL");
    p.website = w;
  }
  if (b.businessAddress !== undefined) p.businessAddress = optionalString(b.businessAddress, "businessAddress", 300);
  if (b.cacNumber !== undefined) p.cacNumber = optionalString(b.cacNumber, "cacNumber", 50);
  await p.save();
  ok(res, p.toPortalJSON());
};

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/** GET /keys (masked) */
export const getKeys = async (req, res) => {
  ok(res, req.partner.toPortalJSON().keys);
};

/**
 * POST /keys/:mode/roll: create the key for a mode, or replace it. The old
 * key stops working at once. The new key is shown only in this response.
 */
export const rollKey = async (req, res) => {
  requireVerifiedEmail(req);
  const mode = parseMode(req.params.mode);
  const block = req.partner.modeBlock(mode);
  if (block) throw new MerchantError(block.status, block.code, block.message);
  const { key, record } = Partner.newApiKey(mode);
  await Partner.updateOne({ _id: req.partner._id }, { $set: { [`keys.${mode}`]: record } });
  ok(res, { mode, secretKey: key, prefix: record.prefix, last4: record.last4, createdAt: record.createdAt }, 201, {
    message: "Copy this key now: it won't be shown again. Keep it on your server only.",
  });
};

// ---------------------------------------------------------------------------
// Pickup locations (stores / warehouses riders collect from)
// ---------------------------------------------------------------------------

const readLocation = (b, partial = false) => {
  const out = {};
  if (!partial || b.name !== undefined) out.name = requireString(b.name, "name", 120);
  if (!partial || b.address !== undefined) out.address = requireString(b.address, "address", 300);
  if (!partial || b.lat !== undefined || b.lng !== undefined) Object.assign(out, requireCoords(b.lat, b.lng, "location"));
  if (!partial || b.contactPhone !== undefined) out.contactPhone = requirePhone(b.contactPhone, "contactPhone");
  if (b.contactName !== undefined) out.contactName = optionalString(b.contactName, "contactName", 120);
  if (b.instructions !== undefined) out.instructions = optionalString(b.instructions, "instructions", 500);
  if (b.isDefault !== undefined) out.isDefault = !!b.isDefault;
  return out;
};

const findLocation = (partner, id) => {
  const loc = isObjectId(String(id || "")) ? partner.pickupLocations.id(id) : null;
  if (!loc || !loc.isActive) throw new MerchantError(404, "PICKUP_LOCATION_NOT_FOUND", "Pickup location not found");
  return loc;
};

const onlyOneDefault = (partner, keep) => {
  for (const l of partner.pickupLocations) if (String(l._id) !== String(keep._id)) l.isDefault = false;
};

export const listLocations = async (req, res) => {
  ok(res, req.partner.activePickupLocations().map(pickupLocationView));
};

export const addLocation = async (req, res) => {
  const p = req.partner;
  if (p.activePickupLocations().length >= 50) throw new MerchantError(400, "TOO_MANY_LOCATIONS", "You can have up to 50 pickup locations");
  const data = readLocation(req.body || {});
  if (!p.activePickupLocations().length) data.isDefault = true;
  p.pickupLocations.push(data);
  const loc = p.pickupLocations[p.pickupLocations.length - 1];
  if (loc.isDefault) onlyOneDefault(p, loc);
  await p.save();
  ok(res, pickupLocationView(loc), 201);
};

export const updateLocation = async (req, res) => {
  const p = req.partner;
  const loc = findLocation(p, req.params.locationId);
  Object.assign(loc, readLocation(req.body || {}, true));
  if (loc.isDefault) onlyOneDefault(p, loc);
  await p.save();
  ok(res, pickupLocationView(loc));
};

/** DELETE: hidden, not erased (old quotes and deliveries keep their copy of the address). */
export const deleteLocation = async (req, res) => {
  const p = req.partner;
  const loc = findLocation(p, req.params.locationId);
  loc.isActive = false;
  const wasDefault = loc.isDefault;
  loc.isDefault = false;
  if (wasDefault) {
    const next = p.activePickupLocations()[0];
    if (next) next.isDefault = true;
  }
  await p.save();
  ok(res, { id: String(loc._id), deleted: true });
};

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export const getWebhooks = async (req, res) => {
  ok(res, req.partner.toPortalJSON().webhooks);
};

/**
 * PUT /webhooks/:mode { url } (url: null removes it). A signing secret is
 * created the first time and returned once.
 */
export const setWebhook = async (req, res) => {
  requireVerifiedEmail(req);
  const mode = parseMode(req.params.mode);
  const raw = req.body?.url;
  const p = await Partner.findById(req.partner._id).select(`+webhooks.${mode}.secret`);
  if (raw === null || raw === "") {
    p.webhooks[mode].url = null;
    await p.save();
    return ok(res, { mode, url: null });
  }
  if (mode === "live" && p.status !== "active") {
    throw new MerchantError(403, "LIVE_NOT_APPROVED", "You can set the live webhook once Riderr approves your business");
  }
  p.webhooks[mode].url = checkWebhookUrl(raw);
  let secret = null;
  if (!p.webhooks[mode].secret) {
    secret = Partner.newWebhookSecret();
    p.webhooks[mode].secret = secret;
    p.webhooks[mode].secretCreatedAt = new Date();
  }
  await p.save();
  ok(res, { mode, url: p.webhooks[mode].url, ...(secret ? { signingSecret: secret } : { hasSecret: true }) }, 200,
    secret ? { message: "Copy the signing secret now: it won't be shown again. Use it to check the Riderr-Signature header." } : {});
};

/** POST /webhooks/:mode/secret: replace the signing secret (shown once). */
export const rollWebhookSecret = async (req, res) => {
  requireVerifiedEmail(req);
  const mode = parseMode(req.params.mode);
  const secret = Partner.newWebhookSecret();
  await Partner.updateOne({ _id: req.partner._id }, { $set: { [`webhooks.${mode}.secret`]: secret, [`webhooks.${mode}.secretCreatedAt`]: new Date() } });
  ok(res, { mode, signingSecret: secret }, 201, { message: "Copy the new signing secret now. Webhooks are signed with it from now on." });
};

/** POST /webhooks/:mode/test: send a ping event now and show the result. */
export const testWebhook = async (req, res) => {
  ok(res, await sendTestPing(req.partner, parseMode(req.params.mode)));
};

/** GET /webhooks/events?mode=&status=&type=&deliveryId=&page= */
export const getWebhookEvents = async (req, res) => {
  const { events, pagination } = await listEvents(req.partner._id, parseMode(req.query.mode), req.query);
  ok(res, events, 200, { pagination });
};

export const postResendEvent = async (req, res) => {
  ok(res, await resendEvent(req.partner._id, req.params.eventId));
};

// ---------------------------------------------------------------------------
// Deliveries, quotes, billing
// ---------------------------------------------------------------------------

export const getDeliveries = async (req, res) => {
  const { deliveries, pagination } = await listOrders(req.partner, parseMode(req.query.mode), req.query);
  ok(res, deliveries, 200, { pagination });
};

export const getDelivery = async (req, res) => {
  ok(res, await getOrder(req.partner, parseMode(req.query.mode), req.params.deliveryId));
};

export const getDeliveryCodes = async (req, res) => {
  ok(res, await getOrderCodes(req.partner, parseMode(req.query.mode), req.params.deliveryId));
};

export const postCancelDelivery = async (req, res) => {
  ok(res, await cancelOrder(req.partner, parseMode(req.query.mode), req.params.deliveryId, req.body || {}));
};

/** POST /quotes: a fee calculator in the portal (test mode: doesn't affect anything). */
export const postQuote = async (req, res) => {
  ok(res, await createQuote(req.partner, "test", req.body || {}), 201);
};

/** GET /billing: what the merchant owes Riderr (live mode). */
export const getBilling = async (req, res) => {
  ok(res, await getBillingSummary(req.partner));
};

/** GET /billing/ledger?type=&from=&to=&page= */
export const getLedger = async (req, res) => {
  const { entries, pagination } = await listEntries(req.partner._id, req.query);
  ok(res, entries, 200, { pagination });
};

/** POST /billing/payments { amount?, redirectUrl? }: open a Flutterwave checkout to pay Riderr. */
export const postPayment = async (req, res) => {
  ok(res, await startPayment(req.partner, req.user, req.body || {}), 201);
};

/** GET /billing/payments?status=&page= */
export const getPayments = async (req, res) => {
  const { payments, pagination } = await listPayments(req.partner._id, req.query);
  ok(res, payments, 200, { pagination });
};

/** GET /billing/payments/:reference: checks with Flutterwave if still pending. */
export const getPaymentStatus = async (req, res) => {
  ok(res, await getPayment(req.partner, req.params.reference));
};

// ---------------------------------------------------------------------------
// Commission and rates
// ---------------------------------------------------------------------------

/** GET /commission */
export const getCommission = async (req, res) => {
  ok(res, { type: req.partner.commission?.type || "none", value: req.partner.commission?.value || 0 });
};

/** PUT /commission { type: none|fixed|percent, value } */
export const putCommission = async (req, res) => {
  const c = readCommission(req.body || {}, "body");
  req.partner.commission = c;
  await req.partner.save();
  ok(res, c);
};

/** GET /billing/settings : how the business pays (prepaid or postpaid). */
export const getBillingSettings = async (req, res) => {
  ok(res, billingSettingsView(req.partner));
};

/** PUT /billing/settings { billingMode?, billingPeriod? } : the merchant chooses, no approval needed. */
export const putBillingSettings = async (req, res) => {
  const { modeChanged } = await applyMerchantBillingChoice(req.partner, req.body || {});
  await req.partner.save();
  ok(res, { ...billingSettingsView(req.partner), ...(await getBillingSummary(req.partner)) }, 200, {
    message: modeChanged
      ? (req.partner.billing.mode === "postpaid"
        ? "You're now on postpaid: deliveries are invoiced at the end of each billing period."
        : "You're now on prepaid: top up your wallet to send live deliveries.")
      : "Billing settings saved",
  });
};

/** GET /pricing : the rates Riderr prices merchant deliveries with (read-only). */
export const getMerchantRates = async (req, res) => {
  const { updatedBy, ...rates } = ratesView(await getRates());
  // City rate cards: deliveries picked up inside one are priced with it instead.
  const rateCards = (await activeCards()).filter((c) => c.vehicleType === "bike").map((c) => {
    const { updatedBy: _u, active: _a, ...v } = cardView(c);
    return v;
  });
  ok(res, { ...rates, rateCards });
};

// ---------------------------------------------------------------------------
// Postpaid invoices
// ---------------------------------------------------------------------------

/** GET /billing/invoices?status=open|overdue|paid&page= */
export const getInvoices = async (req, res) => {
  const { invoices, pagination } = await listInvoices(req.query, req.partner._id);
  ok(res, invoices.map(({ partnerId, ...i }) => i), 200, { pagination });
};

/** GET /billing/invoices/:invoiceId : with its charges. */
export const getInvoiceById = async (req, res) => {
  await applyPayments(req.partner);
  const { partnerId, ...inv } = await getInvoice(req.params.invoiceId, req.partner._id);
  ok(res, inv);
};
