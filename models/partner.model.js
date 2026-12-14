import mongoose from "mongoose";
import crypto from "crypto";

/**
 * Partner = a merchant (online shop, marketplace...) that sends deliveries to
 * Riderr from its own website through the Merchant API (/api/partner/v1).
 *
 * A merchant signs up in the developer portal (role "merchant" user, see
 * controllers/merchantPortal.controller.js). It gets test keys straight away;
 * live keys once a Riderr admin approves the business (status "active").
 *
 * Money: the merchant collects the delivery fee from its shopper together with
 * the goods, and pays Riderr afterwards. What it owes is the sum of its
 * PartnerLedgerEntry rows (services/partner/ledger.service.js).
 *
 * See MERCHANT_API.md and DEVELOPER_PORTAL_API.md.
 */

export const MODES = ["test", "live"];

// API keys: "sk_test_..." / "sk_live_...". Only a SHA-256 hash is stored (the
// keys are long and random, so a slow hash adds nothing). The key is shown once.
const KeySchema = new mongoose.Schema(
  {
    hash: { type: String, default: null },
    prefix: { type: String, default: null }, // first characters, to recognise it in the portal
    last4: { type: String, default: null },
    createdAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { _id: false }
);

const WebhookSchema = new mongoose.Schema(
  {
    url: { type: String, default: null },
    // Used to sign every webhook (HMAC-SHA256). Riderr needs the plain value to
    // sign, so it is stored as is and never returned after it is created.
    secret: { type: String, default: null, select: false },
    secretCreatedAt: { type: Date, default: null },
  },
  { _id: false }
);

const PickupLocationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  address: { type: String, required: true, trim: true },
  lat: { type: Number, required: true, min: -90, max: 90 },
  lng: { type: Number, required: true, min: -180, max: 180 },
  contactName: { type: String, trim: true },
  contactPhone: { type: String, required: true, trim: true },
  instructions: { type: String, trim: true },
  isDefault: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
});

const PartnerSchema = new mongoose.Schema(
  {
    // The merchant's developer-portal login (User with role "merchant").
    ownerUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },

    businessName: { type: String, required: [true, "Business name is required"], trim: true },
    contactName: { type: String, required: [true, "Contact name is required"], trim: true },
    contactEmail: { type: String, required: [true, "Contact email is required"], lowercase: true, trim: true },
    contactPhone: { type: String, required: [true, "Contact phone is required"], trim: true },
    website: { type: String, trim: true, default: null },
    businessAddress: { type: String, trim: true, default: null },
    cacNumber: { type: String, trim: true, default: null }, // company registration number, for the admin review

    // pending_review: signed up, test mode only, waiting for a Riderr admin
    // active:         approved, live keys allowed
    // rejected:       not approved (test keys stop working too)
    // suspended:      stopped by an admin (no API access in either mode)
    status: {
      type: String,
      enum: ["pending_review", "active", "rejected", "suspended"],
      default: "pending_review",
      index: true,
    },
    review: {
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      reviewedAt: Date,
      note: String,
    },
    suspendedReason: { type: String, default: null },

    keys: {
      test: { type: KeySchema, default: () => ({}) },
      live: { type: KeySchema, default: () => ({}) },
    },

    webhooks: {
      test: { type: WebhookSchema, default: () => ({}) },
      live: { type: WebhookSchema, default: () => ({}) },
    },

    pickupLocations: [PickupLocationSchema],

    // How Riderr is paid for live orders: the shopper's payment is split on
    // the merchant's own gateway and Riderr's fee goes to Riderr's subaccount
    // (services/partner/settlement.service.js).
    settlement: {
      gateway: { type: String, enum: ["paystack", "flutterwave", null], default: null },
      secretKeyEnc: { type: String, default: null, select: false }, // utils/secretBox.js
      keyLast4: { type: String, default: null },
      keyMode: { type: String, enum: ["live", "test", null], default: null },
      subaccountCode: { type: String, default: null }, // Riderr's subaccount on the merchant's gateway
      subaccountCreatedByRiderr: { type: Boolean, default: false },
      connectedAt: { type: Date, default: null },
      lastError: { type: String, default: null },
    },

    billing: {
      // Live orders without a gateway split are billed to the merchant (the
      // ledger) only if Riderr allows it; otherwise they are refused.
      allowBilled: { type: Boolean, default: false },
      // New live orders are refused once what the merchant owes (plus the fees
      // of its live orders still in progress) would go past this. 0 = no limit.
      creditLimit: { type: Number, default: 0, min: 0 },
    },

    lastUsedAt: { type: Date, default: null },
    requestCount: { type: Number, default: 0 },
  },
  { timestamps: true }
);

PartnerSchema.index({ "keys.test.hash": 1 }, { unique: true, partialFilterExpression: { "keys.test.hash": { $type: "string" } } });
PartnerSchema.index({ "keys.live.hash": 1 }, { unique: true, partialFilterExpression: { "keys.live.hash": { $type: "string" } } });

export const hashKey = (key) => crypto.createHash("sha256").update(String(key)).digest("hex");

/** A fresh secret key for a mode. The plain key is returned only from here. */
PartnerSchema.statics.newApiKey = (mode) => {
  const key = `sk_${mode}_${crypto.randomBytes(24).toString("base64url")}`;
  return {
    key,
    record: { hash: hashKey(key), prefix: key.slice(0, 12), last4: key.slice(-4), createdAt: new Date(), lastUsedAt: null },
  };
};

PartnerSchema.statics.newWebhookSecret = () => `whsec_${crypto.randomBytes(24).toString("base64url")}`;

/** Can this mode be used right now? Returns null, or { status, code, message }. */
PartnerSchema.methods.modeBlock = function (mode) {
  if (this.status === "suspended") {
    return { status: 403, code: "MERCHANT_SUSPENDED", message: "This merchant account is suspended. Contact Riderr." };
  }
  if (this.status === "rejected") {
    return { status: 403, code: "MERCHANT_REJECTED", message: "This merchant account was not approved. Contact Riderr." };
  }
  if (mode === "live" && this.status !== "active") {
    return { status: 403, code: "LIVE_NOT_APPROVED", message: "Live mode opens once Riderr approves your business. Use your test key until then." };
  }
  return null;
};

PartnerSchema.methods.activePickupLocations = function () {
  return (this.pickupLocations || []).filter((l) => l.isActive);
};

const maskedKey = (k) => (k?.hash ? { prefix: k.prefix, last4: k.last4, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt } : null);

PartnerSchema.methods.toPortalJSON = function () {
  return {
    id: this._id,
    businessName: this.businessName,
    contactName: this.contactName,
    contactEmail: this.contactEmail,
    contactPhone: this.contactPhone,
    website: this.website,
    businessAddress: this.businessAddress,
    cacNumber: this.cacNumber,
    status: this.status,
    reviewNote: this.review?.note || null,
    reviewedAt: this.review?.reviewedAt || null,
    suspendedReason: this.status === "suspended" ? this.suspendedReason : null,
    liveEnabled: this.status === "active",
    keys: { test: maskedKey(this.keys?.test), live: maskedKey(this.keys?.live) },
    webhooks: {
      test: { url: this.webhooks?.test?.url || null, hasSecret: !!this.webhooks?.test?.secretCreatedAt },
      live: { url: this.webhooks?.live?.url || null, hasSecret: !!this.webhooks?.live?.secretCreatedAt },
    },
    pickupLocations: this.activePickupLocations().map(pickupLocationView),
    settlement: settlementView(this),
    allowBilled: !!this.billing?.allowBilled,
    creditLimit: this.billing?.creditLimit || 0,
    createdAt: this.createdAt,
  };
};

/** The merchant's gateway connection, without the key. */
export function settlementView(p) {
  const s = p.settlement || {};
  return {
    connected: !!(s.gateway && s.subaccountCode),
    gateway: s.gateway || null,
    keyLast4: s.keyLast4 || null,
    keyMode: s.keyMode || null,
    subaccountCode: s.subaccountCode || null,
    subaccountCreatedByRiderr: !!s.subaccountCreatedByRiderr,
    connectedAt: s.connectedAt || null,
    lastError: s.lastError || null,
  };
}

export const pickupLocationView = (l) => ({
  id: l._id,
  name: l.name,
  address: l.address,
  lat: l.lat,
  lng: l.lng,
  contactName: l.contactName || null,
  contactPhone: l.contactPhone,
  instructions: l.instructions || null,
  isDefault: !!l.isDefault,
});

const Partner = mongoose.model("Partner", PartnerSchema);
export default Partner;
