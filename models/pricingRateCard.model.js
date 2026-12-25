import mongoose from "mongoose";

/**
 * A delivery rate card: how deliveries are priced in one city for one vehicle
 * type (services/pricing/fareEngine.js). Used by the customer app and the
 * Merchant API when the pickup is inside the card's area; elsewhere the older
 * pricing applies.
 *
 *   F = max(minimumFare, roundUp((B + Dr + P + T + S + X) x M, roundTo))
 *
 *   B  baseFare (covers the first includedKm)
 *   Dr max(0, km - includedKm) x pricePerKm
 *   P  pickupDifficultyCharge
 *   T  trafficAllowance (heavyTrafficAllowance in heavy traffic, if set)
 *   S  serviceCharge
 *   X  extraStopCharge x (drop-offs - 1)
 *   M  demandMultiplier
 *
 * Admins manage cards at /api/admin/pricing/rate-cards.
 */
const PricingRateCardSchema = new mongoose.Schema(
  {
    city: { type: String, required: true, lowercase: true, trim: true }, // e.g. "kano"
    cityName: { type: String, trim: true }, // e.g. "Kano"
    vehicleType: { type: String, required: true, enum: ["bike", "car", "van", "truck"] },
    active: { type: Boolean, default: true },
    // Where the card applies: pickups within radiusKm of this point.
    area: {
      lat: { type: Number, required: true, min: -90, max: 90 },
      lng: { type: Number, required: true, min: -180, max: 180 },
      radiusKm: { type: Number, required: true, min: 1, max: 500 },
    },
    baseFare: { type: Number, required: true, min: 0 },
    includedKm: { type: Number, default: 0, min: 0 },
    pricePerKm: { type: Number, required: true, min: 0 },
    pickupDifficultyCharge: { type: Number, default: 0, min: 0 },
    trafficAllowance: { type: Number, default: 0, min: 0 },
    // In heavy traffic (route slower than heavyTrafficSpeedKmh). null: same as trafficAllowance.
    heavyTrafficAllowance: { type: Number, default: null, min: 0 },
    heavyTrafficSpeedKmh: { type: Number, default: 12, min: 1, max: 100 },
    serviceCharge: { type: Number, default: 0, min: 0 },
    // Added for each drop-off after the first (deliveries with several stops).
    extraStopCharge: { type: Number, default: 500, min: 0 },
    demandMultiplier: { type: Number, default: 1, min: 0.5, max: 5 },
    minimumFare: { type: Number, required: true, min: 0 },
    roundTo: { type: Number, default: 50, min: 1 },
    // Negotiated customer deliveries: offers between max(minimumFare, recommended x
    // negotiationMinRatio) and recommended x negotiationMaxRatio.
    negotiationMinRatio: { type: Number, default: 0.7, min: 0.1, max: 1 },
    negotiationMaxRatio: { type: Number, default: 2, min: 1, max: 10 },
    currency: { type: String, default: "NGN" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

PricingRateCardSchema.index({ city: 1, vehicleType: 1 }, { unique: true });

export default mongoose.model("PricingRateCard", PricingRateCardSchema);
