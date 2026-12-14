import mongoose from "mongoose";

/**
 * A postpaid merchant's invoice for one billing period (weekly or monthly):
 * every charge in its ledger for the period (delivery fees, cancellation
 * fees, adjustments). Ledger entries point back with invoiceId.
 * Payments are applied to the oldest invoices first
 * (services/partner/invoice.service.js), so amountPaid and status follow.
 *
 *   open  not fully paid (overdue once dueDate has passed)
 *   paid  fully paid
 */
const PartnerInvoiceSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: "Partner", required: true, index: true },
    number: { type: String, required: true, unique: true }, // INV-20261201-1A2B3C
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    issuedAt: { type: Date, default: Date.now },
    dueDate: { type: Date, required: true },
    totals: {
      deliveries: { type: Number, default: 0 },
      deliveryFees: { type: Number, default: 0 },
      cancellationFees: { type: Number, default: 0 },
      adjustments: { type: Number, default: 0 },
    },
    total: { type: Number, required: true },
    amountPaid: { type: Number, default: 0 },
    status: { type: String, enum: ["open", "paid"], default: "open", index: true },
    paidAt: { type: Date, default: null },
    overdueNotifiedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // set when an admin issued it by hand
  },
  { timestamps: true }
);

PartnerInvoiceSchema.index({ partnerId: 1, issuedAt: -1 });

export default mongoose.model("PartnerInvoice", PartnerInvoiceSchema);
