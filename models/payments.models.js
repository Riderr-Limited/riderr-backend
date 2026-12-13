// models/payments.models.js - FIXED
import mongoose from "mongoose";

const paymentSchema = new mongoose.Schema(
  {
    // Reference IDs
    // A payment belongs to either a delivery or a ride.
    deliveryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Delivery",
      required: function () {
        return !this.rideId && !this.errandId && this.purpose !== "commission";
      },
      index: true,
    },
    // "job": a customer paying for a delivery/ride (default).
    // "commission": a rider paying Riderr the commission they owe from cash jobs.
    purpose: {
      type: String,
      // errand_unused: a record of unused errand item money to refund to the customer.
      enum: ["job", "commission", "errand_unused"],
      default: "job",
      index: true,
    },
    rideId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ride",
      index: true,
      default: null,
    },
    // Errands: the customer pays item money + delivery fee up front. The item
    // money goes to the rider when they start; the fee after completion.
    errandId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Errand",
      index: true,
      default: null,
    },
    // Extra Flutterwave checkout references for this payment (a new one is
    // made if a checkout page has to be opened again). The webhook matches them.
    checkoutRefs: { type: [String], index: true, default: undefined },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    driverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Driver",
      index: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      index: true,
    },

    // Payment Details
    amount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: "NGN",
    },

    gateway: {
      type: String,
      enum: ["paystack", "flutterwave", "merchant"],
      default:
        process.env.PAYMENT_PROVIDER === "flutterwave"
          ? "flutterwave"
          : "paystack",
      index: true,
    },
    gatewayReference: {
      type: String,
      index: true,
    },

    // Payment Type
    paymentType: {
      type: String,
      enum: ["escrow", "direct", "cash"],
      default: "escrow",
      index: true,
    },

    // Paystack Details
    paystackReference: {
      type: String,
      unique: true,
      sparse: true,
    },
    paystackAccessCode: String,
    paystackAuthorizationUrl: String,

    // Payment Status
    status: {
      type: String,
      enum: ["pending", "processing", "successful", "failed", "refunded"],
      default: "pending",
      index: true,
    },

    // Payment Method
    paymentMethod: {
      type: String,
      enum: [
        "card",
        "bank_transfer",
        "bank_transfer_dedicated",
        "company_bank_transfer",
        "manual_bank_transfer",
        "ussd",
        "qr",
        "mobile_money",
        "opay",
        "checkout", // Flutterwave payment page; the channel used is saved on payment
        "cash",
        // Merchant API order: the merchant collected the fee from its shopper
        // and pays Riderr later (PartnerLedgerEntry). No gateway, no refund here.
        "merchant_billed",
      ],
      default: "card",
    },

    // Transaction Details
    paidAt: Date,
    verifiedAt: Date,

    // Split Payment Details (ESCROW)
    companyAmount: {
      type: Number,
      required: true,
    },
    platformFee: {
      type: Number,
      required: true,
    },

    // Escrow Details
    escrowDetails: {
      subaccountCode: String,
      splitType: {
        type: String,
        enum: ["subaccount", "percentage", "flat"],
        default: "subaccount",
      },
      platformPercentage: {
        type: Number,
        default: 10,
      },
      settledToCompany: {
        type: Boolean,
        default: false,
      },
      settlementDate: Date,
      paystackTransferId: String,
    },

    //  FIXED: metadata is now Mixed so ALL dynamic fields are saved.
    // The old strict-field definition was silently dropping requiresOtp,
    // chargeReference, escrowStatus, bankTransferDetails, and many others.
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },

    // Refund Details
    refund: {
      status: {
        type: String,
        enum: ["none", "pending", "processing", "completed", "refunded", "failed"],
        default: "none",
      },
      refundId: String,
      amount: Number,
      refundedAt: Date,
      requestedAt: Date,
      reason: String,
      error: String,
      paystackResponse: mongoose.Schema.Types.Mixed,
      // Manual refunds: an admin pays the customer back (Flutterwave
      // dashboard or bank transfer), then records it here.
      cancellationFee: Number,
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      processedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      reference: String,
      note: String,
    },

    // Error Tracking
    errorMessage: String,
    failureReason: String,

    // Webhook Data
    webhookData: mongoose.Schema.Types.Mixed,

    // Audit Trail
    auditLog: [
      {
        action: String,
        performedBy: mongoose.Schema.Types.ObjectId,
        timestamp: {
          type: Date,
          default: Date.now,
        },
        details: mongoose.Schema.Types.Mixed,
      },
    ],
  },
  {
    timestamps: true,
  },
);

// Indexes
paymentSchema.index({ createdAt: -1 });
paymentSchema.index({ "escrowDetails.subaccountCode": 1 });
paymentSchema.index({ paymentType: 1, status: 1 });

// Virtuals
paymentSchema.virtual("formattedAmount").get(function () {
  return `${this.amount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
});
paymentSchema.virtual("formattedCompanyAmount").get(function () {
  return `${this.companyAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
});
paymentSchema.virtual("formattedPlatformFee").get(function () {
  return `${this.platformFee.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
});

// Methods
paymentSchema.methods.markAsPaid = function () {
  this.status = "successful";
  this.paidAt = new Date();
  this.auditLog.push({
    action: "payment_successful",
    timestamp: new Date(),
    details: { amount: this.amount },
  });
  return this.save();
};

paymentSchema.methods.markAsFailed = function (reason) {
  this.status = "failed";
  this.failureReason = reason;
  this.auditLog.push({
    action: "payment_failed",
    timestamp: new Date(),
    details: { reason },
  });
  return this.save();
};

paymentSchema.methods.markAsSettled = function (transferId) {
  this.escrowDetails.settledToCompany = true;
  this.escrowDetails.settlementDate = new Date();
  this.escrowDetails.paystackTransferId = transferId;
  this.auditLog.push({
    action: "settled_to_company",
    timestamp: new Date(),
    details: { transferId },
  });
  return this.save();
};

// Statics
paymentSchema.statics.getTotalEarnings = async function (
  companyId,
  startDate,
  endDate,
) {
  const match = { companyId, status: "successful" };
  if (startDate || endDate) {
    match.paidAt = {};
    if (startDate) match.paidAt.$gte = new Date(startDate);
    if (endDate) match.paidAt.$lte = new Date(endDate);
  }
  const result = await this.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        totalAmount: { $sum: "$amount" },
        totalCompanyAmount: { $sum: "$companyAmount" },
        totalPlatformFee: { $sum: "$platformFee" },
        count: { $sum: 1 },
      },
    },
  ]);
  return (
    result[0] || {
      totalAmount: 0,
      totalCompanyAmount: 0,
      totalPlatformFee: 0,
      count: 0,
    }
  );
};

paymentSchema.statics.getPlatformEarnings = async function (
  startDate,
  endDate,
) {
  const match = { status: "successful" };
  if (startDate || endDate) {
    match.paidAt = {};
    if (startDate) match.paidAt.$gte = new Date(startDate);
    if (endDate) match.paidAt.$lte = new Date(endDate);
  }
  const result = await this.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        totalPlatformFee: { $sum: "$platformFee" },
        totalTransactions: { $sum: 1 },
        totalVolume: { $sum: "$amount" },
      },
    },
  ]);
  return (
    result[0] || { totalPlatformFee: 0, totalTransactions: 0, totalVolume: 0 }
  );
};

//  FIXED: next() was commented out  this caused every payment.save()
// to hang forever and never resolve, breaking the entire payment flow.
paymentSchema.pre("save", async function () {
  if (this.isModified("amount") && !this.platformFee) {
    this.platformFee = Math.round((this.amount * 10) / 100);
    this.companyAmount = this.amount - this.platformFee;
  }
  if (this.metadata?.companySubaccount && !this.escrowDetails?.subaccountCode) {
    this.escrowDetails.subaccountCode = this.metadata.companySubaccount;
  }
});

// When a ride's payment succeeds (card, OTP, PIN, webhook, verify... every
// path saves the Payment), mark the ride as paid so dispatch can start.
paymentSchema.pre("save", function () {
  this.$locals.becameSuccessful = this.isModified("status") && this.status === "successful";
  this.$locals.becameRefunded = this.isModified("status") && this.status === "refunded";
});

/**
 * Update the job a payment belongs to after its status changes (commission
 * applied, errand / ride marked paid or refunded). Runs after every save, and
 * is called directly by code that changes the status with an atomic update
 * (services/payments/paymentConfirm.service.js), which skips save hooks.
 */
export async function syncLinkedJob(doc, { becameSuccessful = false, becameRefunded = false } = {}) {
  if (doc.purpose === "commission") {
    if (becameSuccessful) {
      try {
        const { applyCommissionPayment } = await import("../services/payments/commission.service.js");
        await applyCommissionPayment(doc._id);
      } catch (e) {
        console.error("Commission payment apply failed:", e.message);
      }
    }
    return;
  }
  // Errands paid in the app: mark the errand paid / refunded.
  if (doc.errandId && doc.metadata?.kind === "errand") {
    try {
      const Errand = mongoose.model("Errand");
      if (becameSuccessful) {
        await Errand.updateOne({ _id: doc.errandId, paymentStatus: { $ne: "PAID" } }, { $set: { paymentStatus: "PAID" } });
      } else if (becameRefunded) {
        await Errand.updateOne({ _id: doc.errandId }, { $set: { paymentStatus: "REFUNDED" } });
      }
    } catch (e) {
      console.error("Payment -> errand sync failed:", e.message);
    }
    return;
  }
  if (!doc.rideId) return;
  try {
    const Ride = mongoose.model("Ride");
    if (becameSuccessful) {
      await Ride.updateOne(
        { _id: doc.rideId, "payment.status": { $ne: "paid" } },
        { $set: { "payment.status": "paid", "payment.paidAt": doc.paidAt || new Date(), "payment.transactionId": doc.paystackReference } }
      );
    } else if (becameRefunded) {
      await Ride.updateOne({ _id: doc.rideId }, { $set: { "payment.status": "refunded", "payment.refundedAt": new Date() } });
    }
  } catch (e) {
    console.error("Payment -> ride sync failed:", e.message);
  }
}

paymentSchema.post("save", async function (doc) {
  await syncLinkedJob(doc, { becameSuccessful: doc.$locals.becameSuccessful, becameRefunded: doc.$locals.becameRefunded });
});

const Payment = mongoose.model("Payment", paymentSchema);

export default Payment;
