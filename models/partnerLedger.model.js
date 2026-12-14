import mongoose from "mongoose";

/**
 * What a merchant owes Riderr, one row per money event (live mode only).
 *   delivery_fee      +fee      the delivery was delivered
 *   cancellation_fee  +fee      the merchant (or an admin) cancelled after a rider was assigned
 *   settlement        -amount   the merchant paid Riderr (recorded by an admin)
 *   adjustment        +/-amount a correction made by an admin
 * The balance owed is the sum of `amount` (positive = merchant owes Riderr).
 * `key` makes each automatic entry happen once (e.g. "delivery_fee:<deliveryId>").
 */
const PartnerLedgerEntrySchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    type: {
      type: String,
      enum: ["delivery_fee", "cancellation_fee", "settlement", "adjustment"],
      required: true,
    },
    amount: { type: Number, required: true },
    currency: { type: String, default: "NGN" },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, ref: "Delivery", default: null },
    referenceId: { type: String, default: null }, // the delivery's RID-... reference
    merchantOrderRef: { type: String, default: null },
    key: { type: String, default: null },
    description: { type: String, default: null },
    // Settlements: how and when the merchant paid.
    paymentReference: { type: String, default: null },
    paidAt: { type: Date, default: null },
    note: { type: String, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    // Postpaid: the invoice this charge was billed on (models/partnerInvoice.model.js).
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "PartnerInvoice", default: null },
  },
  { timestamps: true }
);

PartnerLedgerEntrySchema.index({ key: 1 }, { unique: true, partialFilterExpression: { key: { $type: "string" } } });
PartnerLedgerEntrySchema.index({ partnerId: 1, createdAt: -1 });
PartnerLedgerEntrySchema.index({ partnerId: 1, invoiceId: 1, createdAt: 1 });

export default mongoose.model("PartnerLedgerEntry", PartnerLedgerEntrySchema);
