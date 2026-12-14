import mongoose from "mongoose";

/**
 * The rates merchant deliveries are priced with (Merchant API quotes only;
 * the customer app has its own pricing). One document, key "default",
 * changed by admins (PATCH /api/admin/partners/pricing).
 *
 * fee = max(minimumFare, baseFare + km x pricePerKm + chargeable kg x pricePerKg + item surcharge)
 * rounded up to roundTo. km is the straight-line (Haversine) distance between
 * pickup and drop-off, times distanceMultiplier (1 = straight line; e.g. 1.3
 * to allow for roads).
 */
const MerchantPricingSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    baseFare: { type: Number, default: 200, min: 0 },
    pricePerKm: { type: Number, default: 50, min: 0 },
    minimumFare: { type: Number, default: 300, min: 0 },
    pricePerKg: { type: Number, default: 20, min: 0 },
    freeWeightKg: { type: Number, default: 0, min: 0 }, // kilograms included before pricePerKg applies
    itemSurcharges: {
      parcel: { type: Number, default: 0, min: 0 },
      document: { type: Number, default: 0, min: 0 },
      fragile: { type: Number, default: 100, min: 0 },
      electronic: { type: Number, default: 150, min: 0 },
      perishable: { type: Number, default: 80, min: 0 },
      furniture: { type: Number, default: 200, min: 0 },
    },
    distanceMultiplier: { type: Number, default: 1, min: 1, max: 3 },
    minDistanceMeters: { type: Number, default: 100, min: 0 },
    maxDistanceKm: { type: Number, default: 100, min: 1 },
    roundTo: { type: Number, default: 10, min: 1 },
    averageSpeedKmh: { type: Number, default: 20, min: 1 }, // for the time estimate
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default mongoose.model("MerchantPricing", MerchantPricingSchema);
