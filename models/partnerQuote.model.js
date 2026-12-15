import mongoose from "mongoose";

/**
 * A delivery fee quoted to a merchant while its shopper is at checkout
 * (POST /api/partner/v1/quotes). The order (POST /deliveries) uses the quote's
 * addresses and fee, so the fee charged is exactly the one the shopper saw.
 * A quote can be used for one order, until expiresAt.
 */
const PlaceSchema = new mongoose.Schema(
  {
    name: String,
    address: String,
    lat: Number,
    lng: Number,
    contactName: String,
    phone: String,
    instructions: String,
  },
  { _id: false }
);

const PartnerQuoteSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    mode: { type: String, enum: ["test", "live"], required: true },
    pickupLocationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    pickup: PlaceSchema,
    dropoff: PlaceSchema,
    item: {
      type: { type: String, default: "parcel" },
      weight: { type: Number, default: 1 },
    },
    fare: {
      baseFare: Number,
      distanceFare: Number,
      weightFare: Number,
      itemSurcharge: Number,
      minimumApplied: Boolean,
      totalFare: Number, // Riderr's fee: what the merchant is charged
      currency: { type: String, default: "NGN" },
      breakdown: { type: mongoose.Schema.Types.Mixed, default: undefined }, // rate-card pricing
    },
    // The merchant's own commission on top of Riderr's fee (kept by the merchant).
    commission: {
      type: { type: String, enum: ["none", "fixed", "percent"], default: "none" },
      value: { type: Number, default: 0 },
      amount: { type: Number, default: 0 },
    },
    shopperTotal: Number, // fee + commission: what the shopper is shown
    pricing: { type: mongoose.Schema.Types.Mixed, default: null }, // the rates used (merchantPricing)
    straightLineKm: Number,
    distanceKm: Number,
    durationMin: Number,
    routeProvider: String,
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

// Quotes are removed 30 days after they expire. Orders keep their own copy.
PartnerQuoteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export default mongoose.model("PartnerQuote", PartnerQuoteSchema);
