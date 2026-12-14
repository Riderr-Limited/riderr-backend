import mongoose from "mongoose";

/**
 * Riderr's delivery fee for one live merchant order, paid by splitting the
 * shopper's payment on the merchant's own gateway (Paystack / Flutterwave):
 * the gateway sends the fee straight to Riderr's bank account.
 * See services/partner/settlement.service.js.
 *
 *   claimed      reserved while the order is being created (internal)
 *   pending      the order was accepted; the fee should reach Riderr's bank
 *                with the gateway's next settlement
 *   settled      an admin saw it on Riderr's bank statement
 *   written_off  it never arrived: the fee was billed to the merchant instead
 */
const PartnerSettlementSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, ref: "Delivery", default: null },
    referenceId: { type: String, default: null }, // the delivery's RID-... reference
    merchantOrderRef: { type: String, default: null },
    gateway: { type: String, enum: ["paystack", "flutterwave"], required: true },
    subaccountCode: { type: String, default: null },
    paymentReference: { type: String, default: null }, // the shopper's payment on the merchant's gateway
    expectedFee: { type: Number, required: true },
    status: { type: String, enum: ["claimed", "pending", "settled", "written_off"], default: "claimed", index: true },
    settledAt: { type: Date, default: null },
    bankReference: { type: String, default: null },
    note: { type: String, default: null },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

// One shopper payment pays for one delivery.
PartnerSettlementSchema.index({ gateway: 1, paymentReference: 1 }, { unique: true, partialFilterExpression: { paymentReference: { $type: "string" } } });
PartnerSettlementSchema.index({ deliveryId: 1 }, { unique: true, partialFilterExpression: { deliveryId: { $type: "objectId" } } });
PartnerSettlementSchema.index({ partnerId: 1, status: 1, createdAt: -1 });

export default mongoose.model("PartnerSettlement", PartnerSettlementSchema);
