import mongoose from "mongoose";

/**
 * Test-mode merchant deliveries (keys starting sk_test_).
 *
 * Kept in their own collection on purpose: they never reach riders, dispatch,
 * payments, payouts, admin reports or the merchant's balance. The merchant
 * moves them through the statuses itself
 * (POST /api/partner/v1/test/deliveries/:deliveryId/simulate) to try out its
 * webhooks. The shape matches the fields of Delivery that the Merchant API
 * shows, so both modes return the same JSON.
 */
const PlaceSchema = new mongoose.Schema(
  { address: String, lat: Number, lng: Number, name: String, phone: String, instructions: String },
  { _id: false }
);

const PartnerTestDeliverySchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    referenceId: { type: String, required: true, unique: true },
    partnerOrderRef: { type: String, default: null },
    customerName: String,
    recipientName: String,
    recipientPhone: String,
    pickup: PlaceSchema,
    dropoff: PlaceSchema,
    itemDetails: { type: { type: String }, description: String, weight: Number, value: Number },
    fare: { baseFare: Number, distanceFare: Number, totalFare: Number, currency: { type: String, default: "NGN" }, breakdown: { type: mongoose.Schema.Types.Mixed, default: undefined } },
    estimatedDistanceKm: Number,
    estimatedDurationMin: Number,
    status: {
      type: String,
      enum: ["created", "assigned", "picked_up", "delivered", "cancelled", "completed", "failed", "rescue_requested"],
      default: "created",
    },
    driverId: { type: mongoose.Schema.Types.ObjectId, default: null },
    driverDetails: {
      name: String,
      phone: String,
      vehicle: { type: { type: String }, make: String, model: String, plateNumber: String },
      currentLocation: { lat: Number, lng: Number, updatedAt: Date },
    },
    handover: {
      pickupCodeRequired: { type: Boolean, default: false },
      pickup: { code: String },
      dropoff: { code: String },
    },
    redispatchCount: { type: Number, default: 0 },
    assignedAt: Date,
    pickedUpAt: Date,
    deliveredAt: Date,
    completedAt: Date,
    cancelledAt: Date,
    cancelledBy: { role: String, reason: String },
    partner: {
      quoteId: { type: mongoose.Schema.Types.ObjectId, default: null },
      idempotencyKey: { type: String, default: null },
      emitted: { type: [String], default: [] },
      closed: { type: Boolean, default: false },
      cancellationFee: { type: Number, default: null },
      commission: { type: Number, default: null },
    },
  },
  { timestamps: true }
);

PartnerTestDeliverySchema.index(
  { partnerId: 1, "partner.idempotencyKey": 1 },
  { unique: true, partialFilterExpression: { "partner.idempotencyKey": { $type: "string" } } }
);
PartnerTestDeliverySchema.index({ partnerId: 1, createdAt: -1 });
// Test deliveries are removed after 30 days.
PartnerTestDeliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export default mongoose.model("PartnerTestDelivery", PartnerTestDeliverySchema);
