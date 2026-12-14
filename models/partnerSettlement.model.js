import mongoose from "mongoose";

/**
 * Riderr's delivery fee for one live merchant order, paid by splitting the
 * shopper's payment on the merchant's own gateway (Paystack / Flutterwave).
 * Created when the order is sent (the split is checked first), then matched
 * against the gateway's settlements to Riderr's subaccount.
 * See services/partner/settlement.service.js.
 *
 *   verified     the gateway confirmed the payment and Riderr's share; the
 *                money is on its way to Riderr's bank
 *   unconfirmed  the payment is confirmed but the gateway didn't show the
 *                split; reconciliation will tell
 *   settled      the gateway settled it to Riderr's bank (or an admin confirmed it)
 *   written_off  an admin decided it won't be collected this way (note says why)
 */
const PartnerSettlementSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, ref: "Delivery", default: null },
    referenceId: { type: String, default: null }, // the delivery's RID-... reference
    merchantOrderRef: { type: String, default: null },
    gateway: { type: String, enum: ["paystack", "flutterwave"], required: true },
    paymentReference: { type: String, required: true },
    transactionId: { type: String, default: null },
    subaccountCode: { type: String, default: null },
    orderAmount: { type: Number, default: null }, // what the shopper paid in total
    expectedFee: { type: Number, required: true }, // Riderr's quoted fee
    verifiedShare: { type: Number, default: null }, // Riderr's share per the gateway (null = not shown)
    status: { type: String, enum: ["claimed", "verified", "unconfirmed", "settled", "written_off"], default: "claimed", index: true },
    paidAt: { type: Date, default: null },
    gatewaySettlementId: { type: String, default: null },
    settledAt: { type: Date, default: null },
    settledBy: { type: String, default: null }, // reconciliation | admin
    lastReconciledAt: { type: Date, default: null },
    note: { type: String, default: null },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

// One shopper payment pays for one delivery.
PartnerSettlementSchema.index({ gateway: 1, paymentReference: 1 }, { unique: true });
PartnerSettlementSchema.index({ deliveryId: 1 }, { unique: true, partialFilterExpression: { deliveryId: { $type: "objectId" } } });
PartnerSettlementSchema.index({ partnerId: 1, status: 1, createdAt: -1 });

export default mongoose.model("PartnerSettlement", PartnerSettlementSchema);
