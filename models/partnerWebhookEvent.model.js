import mongoose from "mongoose";

/**
 * One delivery update for a merchant (delivery.assigned, delivery.picked_up...).
 * Created once per change (unique deliveryId + key), then sent to the
 * merchant's webhook URL by jobs/partnerWebhooks.js, with retries.
 * Merchants can also read them with GET /api/partner/v1/events.
 *
 * status:
 *   pending      waiting to be sent (or to be retried at nextAttemptAt)
 *   sending      being sent now (lockedUntil guards against two servers)
 *   delivered    the merchant answered 2xx
 *   failed       gave up after the retries (can be resent from the portal)
 *   no_endpoint  the merchant has no webhook URL for this mode
 */
const PartnerWebhookEventSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    mode: { type: String, enum: ["test", "live"], required: true },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, default: null },
    key: { type: String, required: true },
    type: { type: String, required: true },
    sequence: { type: Number, default: 0 },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },

    status: {
      type: String,
      enum: ["pending", "sending", "delivered", "failed", "no_endpoint"],
      default: "pending",
      index: true,
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    // Retries stop 24 hours after this (reset when the merchant resends it).
    retryWindowStartedAt: { type: Date, default: Date.now },
    lockedUntil: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    lastResponseStatus: { type: Number, default: null },
    lastError: { type: String, default: null },
    deliveredAt: { type: Date, default: null },
    url: { type: String, default: null }, // where it was last sent
  },
  { timestamps: true }
);

PartnerWebhookEventSchema.index({ deliveryId: 1, key: 1 }, { unique: true });
PartnerWebhookEventSchema.index({ status: 1, nextAttemptAt: 1 });
PartnerWebhookEventSchema.index({ partnerId: 1, mode: 1, createdAt: -1 });
// Kept for 90 days.
PartnerWebhookEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

export default mongoose.model("PartnerWebhookEvent", PartnerWebhookEventSchema);
