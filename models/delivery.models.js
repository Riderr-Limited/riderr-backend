import mongoose from "mongoose";
import crypto from "crypto";
import { closeStops } from "../services/delivery/stops.service.js";

const deliverySchema = new mongoose.Schema({
  // Reference ID
  referenceId: {
    type: String,
    unique: true,
    required: true,
  },

  //  driver 
  driverDetails: {
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver" },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    name: String,
    phone: String,
    avatarUrl: String,
    rating: { type: Number, default: 0 },
    vehicle: {
      type: { type: String },  
      make: String,
      model: String,
      plateNumber: String,
    },
    currentLocation: {
      lat: Number,
      lng: Number,
      updatedAt: Date
    }
  },
  companyDetails: {
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
    name: String,
    logo: String,
    contactPhone: String,
    address: String,
    email: String,
    rating: { type: Number, default: 0 }
  },  

  // Main relationships
  customerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  driverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Driver",
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Company",
  },

  // Where this delivery originated from. Existing app/website deliveries
  // are untouched and default to "app"; deliveries created through the
  // external Partner API are tagged "partner_api" for reporting/scoping.
  source: {
    type: String,
    enum: ["app", "partner_api"],
    default: "app",
  },
  partnerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Partner",
    default: null,
  },
  partnerOrderRef: {
    type: String,
    default: null,
  },
  // Set once an admin alert has been sent for a partner_api delivery that
  // sat unassigned too long, so the background job doesn't re-alert on it.
  partnerUnassignedAlertSentAt: {
    type: Date,
    default: null,
  },
  // Merchant API orders (services/partner/). The fee comes from the quote the
  // shopper saw; `emitted` lists the webhook events already created, and
  // `closed` is set once nothing more can happen (delivered, cancelled, failed).
  partner: {
    // (No defaults, so app deliveries don't get an empty `partner` object.)
    quoteId: { type: mongoose.Schema.Types.ObjectId, ref: "PartnerQuote", default: undefined },
    idempotencyKey: { type: String, default: undefined },
    emitted: { type: [String], default: undefined },
    closed: { type: Boolean, default: undefined },
    cancellationFee: { type: Number, default: undefined },
    commission: { type: Number, default: undefined }, // the merchant's own commission (not Riderr's)
  },

  // Customer details
  customerName: {
    type: String,
    required: true,
  },
  customerPhone: {
    type: String,
    required: true,
  },

  // Recipient details
  recipientName: {
    type: String,
    required: true,
  },
  recipientPhone: {
    type: String,
    required: true,
  },
  waitingForPayment: {
    type: Boolean,
    default: false,
  },
  // Pickup location
  pickup: {
    address: String,
    lat: Number,
    lng: Number,
    name: String,
    phone: String,
    instructions: String,
  },

  // Dropoff location
  dropoff: {
    address: String,
    lat: Number,
    lng: Number,
    name: String,
    phone: String,
    instructions: String,
    // Several stops: which one this is (services/delivery/stops.service.js).
    stopId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
  },

  // Several drop-offs, in the customer's order. Not set for a single drop-off.
  // `dropoff` and the recipient fields mirror the stop the rider is heading to.
  stops: {
    default: undefined,
    type: [{
      order: Number, // 1, 2, 3...
      address: String,
      lat: Number,
      lng: Number,
      name: String,
      phone: String,
      itemDescription: String,
      instructions: String,
      status: { type: String, enum: ["pending", "delivered"], default: "pending" },
      deliveredAt: Date,
      // This recipient's delivery code (hidden unless selected, like handover codes).
      code: { type: String, select: false },
      attempts: { type: Number, default: 0 },
      verifiedAt: Date,
      lockedAt: Date,
    }],
  },

  // Item details
  itemDetails: {
    type: {
      type: String,
      default: "parcel",
    },
    description: String,
    weight: {
      type: Number,
      default: 1,
    },
    value: {
      type: Number,
      default: 0,
    },
  },

  // Fare details
  fare: {
    baseFare: Number,
    distanceFare: Number,
    totalFare: Number,
    currency: {
      type: String,
      default: "NGN",
    },
    // Rate-card pricing (services/pricing/fareEngine.js): every component, the
    // calculated fare before rounding and the minimum, and the adjustments.
    breakdown: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },

  // Delivery estimates
  estimatedDistanceKm: Number,
  estimatedDurationMin: Number,

  // Payment information
  payment: {
    method: String,
    status: {
      type: String,
      default: "pending",
    },
    reference: String,
    paidAt: Date,
  },

  // Status
  status: {
    type: String,
    enum: [
      "created",
      "assigned",
      "picked_up",
      "delivered",
      "cancelled",
      "completed",
      "failed",
      "rescue_requested",
    ],
    default: "created",
  },

  //  NEW: Track driver rejections
  rejectedByDrivers: [
    {
      driverId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Driver",
        required: true
      },
      rejectedAt: {
        type: Date,
        default: Date.now
      },
      reason: {
        type: String,
        default: "No reason provided"
      }
    }
  ],

  // Riders who accepted and then cancelled before pickup. Each time, the
  // delivery goes back out to other riders (see DISPATCH.md).
  driverCancellations: [
    {
      _id: false,
      driverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver" },
      reason: String,
      at: { type: Date, default: Date.now },
    },
  ],
  redispatchCount: { type: Number, default: 0 },

  // Scheduled deliveries (services/delivery/scheduled.service.js). While
  // hold is true the delivery waits in the rider marketplace; at releaseAt it
  // is assigned to the rider who claimed it, or sent out to riders.
  schedule: {
    scheduledFor: Date,
    releaseAt: Date,
    hold: { type: Boolean, default: false },
    claimedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Driver", default: null },
    claimedAt: Date,
    releasedAt: Date,
    // When nearby riders were told it's in the marketplace (announceNewScheduled).
    announcedAt: { type: Date, default: null },
    unclaims: [{ _id: false, driverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver" }, at: Date, reason: String }],
  },

  // Pickup and drop-off codes (services/delivery/handover.service.js). Codes
  // are hidden unless selected; the customer reads them via /codes.
  // Negotiated price (services/delivery/negotiation.service.js; customer app only).
  negotiation: {
    enabled: { type: Boolean, default: false },
    // open: riders are making offers. awaiting_payment: a rider was chosen and
    // the customer is paying. agreed: paid and assigned. expired: nobody chosen
    // or not paid in time.
    status: { type: String, enum: ["open", "awaiting_payment", "agreed", "expired"], default: undefined },
    recommendedFare: Number,
    customerOffer: Number,
    minOffer: Number,
    maxOffer: Number,
    agreedFare: Number,
    expiresAt: Date,
    selectedOfferId: mongoose.Schema.Types.ObjectId,
    selectedDriverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver" },
    selectedAt: Date,
    // Hidden unless selected ("+negotiation.offers"): riders must never see each other's prices.
    offers: {
      select: false,
      type: [{
        driverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver" },
        driverUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        type: { type: String, enum: ["accept", "counter"] },
        amount: Number,
        status: { type: String, enum: ["pending", "selected", "declined", "withdrawn"], default: "pending" },
        createdAt: Date,
        expiresAt: Date,
      }],
    },
  },

  handover: {
    // false for Merchant API deliveries: no pickup code, only the drop-off one.
    pickupCodeRequired: { type: Boolean, default: true },
    pickup: {
      code: { type: String, select: false },
      attempts: { type: Number, default: 0 },
      verifiedAt: Date,
      lockedAt: Date,
    },
    dropoff: {
      code: { type: String, select: false },
      attempts: { type: Number, default: 0 },
      verifiedAt: Date,
      lockedAt: Date,
    },
  },

  // Auto-cancel: set when delivery is created with non-cash payment
  paymentExpiresAt: {
    type: Date,
    default: null,
  },

  // Tracks last time admin was alerted about this delivery being unassigned
  lastAdminAlertAt: {
    type: Date,
    default: null,
  },

  cancelledBy: {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    role: String,
    reason: String,
  },

  // Timestamps
  assignedAt: Date,
  pickedUpAt: Date,
  deliveredAt: Date,
  completedAt: Date,
  cancelledAt: Date,

  // Rating
  rating: {
    type: Number,
    min: 1,
    max: 5,
  },
  review: String,
  ratedAt: Date,

  // Tip
  tip: {
    amount: Number,
    addedAt: Date,
  },

  // Priority dispatch (services/dispatch/dispatch.service.js). Best-ranked
  // riders nearby are offered the job first, in waves. Deliveries without
  // dispatch.enabled (older ones) stay visible to every nearby rider.
  dispatch: {
    enabled: { type: Boolean, default: false },
    startedAt: { type: Date, default: null },
    wave: { type: Number, default: 0 },
    nextWaveAt: { type: Date, default: null },
    openToAll: { type: Boolean, default: false },
    notifiedDriverIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Driver" }],
    // Snapshot of the latest ranking, for admins to see why a rider got it.
    lastRanking: [
      {
        _id: false,
        driverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver" },
        score: Number,
        distanceKm: Number,
        rating: Number,
        ratingCount: Number,
        reliability: Number,
        wave: Number,
      },
    ],
  },

  // Created and updated timestamps
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
});

// Indexes for better query performance
deliverySchema.index({ customerId: 1, status: 1 });
deliverySchema.index({ driverId: 1, status: 1 });
deliverySchema.index({ companyId: 1, status: 1 });
deliverySchema.index({ status: 1 });
deliverySchema.index({ createdAt: -1 });
//  NEW: Index for rejection filtering
deliverySchema.index({ 'rejectedByDrivers.driverId': 1 });
deliverySchema.index({ partnerId: 1, status: 1 });
deliverySchema.index({ partnerId: 1, createdAt: -1 });
// Merchant orders still being followed (jobs/partnerEvents.js).
deliverySchema.index({ partnerId: 1, "partner.closed": 1 }, { partialFilterExpression: { partnerId: { $type: "objectId" } } });
deliverySchema.index(
  { partnerId: 1, "partner.idempotencyKey": 1 },
  { unique: true, partialFilterExpression: { "partner.idempotencyKey": { $type: "string" } } }
);
deliverySchema.index({ status: 1, "dispatch.enabled": 1, "dispatch.nextWaveAt": 1 });
deliverySchema.index({ status: 1, "schedule.hold": 1, "schedule.releaseAt": 1 });

// Generate reference ID before saving
deliverySchema.pre("save", async function () {
  if (!this.referenceId) {
    this.referenceId = `RID-${Date.now()}-${crypto
      .randomBytes(3)
      .toString("hex")
      .toUpperCase()}`;
  }
  // Marked delivered by an admin or company: no stop is left open.
  if (["delivered", "completed"].includes(this.status) && this.isModified("status")) closeStops(this);
  this.updatedAt = new Date();
});

const Delivery = mongoose.model("Delivery", deliverySchema);

export default Delivery;