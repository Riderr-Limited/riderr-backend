import mongoose from "mongoose";

/**
 * A payment a merchant makes to Riderr online, from the developer portal
 * (Flutterwave checkout). Once Flutterwave confirms it, a "settlement" entry
 * is added to the merchant's ledger, so the balance updates by itself.
 * See services/partner/payment.service.js.
 *
 *   pending     checkout opened, not paid yet
 *   successful  paid; ledgerEntryId is the settlement it created
 *   failed      Flutterwave says it failed or was cancelled
 *   expired     nothing paid within 24 hours
 */
const PartnerPaymentSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    reference: { type: String, required: true, unique: true }, // Flutterwave tx_ref, "RMB-..."
    amount: { type: Number, required: true, min: 1 },
    currency: { type: String, default: "NGN" },
    status: { type: String, enum: ["pending", "successful", "failed", "expired"], default: "pending", index: true },
    checkoutUrl: { type: String, default: null },
    flwRef: { type: String, default: null },
    channel: { type: String, default: null },
    paidAt: { type: Date, default: null },
    failureReason: { type: String, default: null },
    confirmedBy: { type: String, default: null }, // webhook | status_check | job
    ledgerEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "PartnerLedgerEntry", default: null },
    lastCheckedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

PartnerPaymentSchema.index({ partnerId: 1, createdAt: -1 });

export default mongoose.model("PartnerPayment", PartnerPaymentSchema);
