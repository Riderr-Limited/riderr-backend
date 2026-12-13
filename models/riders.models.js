import mongoose from 'mongoose';

const CHECK_STATUSES = ["not_started", "pending", "passed", "failed", "manual_review"];

const KycSchema = new mongoose.Schema(
  {
    // not_started -> in_progress -> pending_review -> approved | rejected
    status: {
      type: String,
      enum: ["not_started", "in_progress", "pending_review", "approved", "rejected"],
      default: "not_started",
      index: true
    },
    consentAt: Date,
    consentIp: String,

    nin: {
      status: { type: String, enum: CHECK_STATUSES, default: "not_started" },
      encrypted: { type: String, select: false }, // AES-256-GCM, see utils/kycCrypto.js
      hash: { type: String, select: false },      // HMAC, used to stop one NIN on many accounts
      last4: String,
      providerName: {                              // name returned by NIMC via provider
        firstName: String,
        middleName: String,
        lastName: String
      },
      dateOfBirth: String,
      nameMatchScore: Number,
      providerRef: String,
      attempts: { type: Number, default: 0 },
      failureReason: String,
      verifiedAt: Date
    },

    face: {
      status: { type: String, enum: CHECK_STATUSES, default: "not_started" },
      selfieFileId: { type: mongoose.Schema.Types.ObjectId, ref: "KycFile", select: false }, // encrypted, in the database
      selfiePath: { type: String, select: false }, // legacy: older selfies saved on the server's disk
      livenessScore: Number,
      matchScore: Number,
      providerRef: String,
      attempts: { type: Number, default: 0 },
      failureReason: String,
      verifiedAt: Date
    },

    // Step 3: vehicle. The rider uploads the vehicle documents
    // (KYC_VEHICLE_DOCS); an admin checks them with the rest of the
    // application. pending = uploaded, waiting for review.
    vehicle: {
      status: { type: String, enum: CHECK_STATUSES, default: "not_started" },
      submittedAt: Date,
      failureReason: String,
      verifiedAt: Date,
      // Latest plate-number lookup on the national register (Prembly), see
      // services/kyc/plate.service.js. Only informs the admin; never approves.
      plate: {
        status: { type: String, enum: ["verified", "mismatch", "not_found", "unavailable"] },
        plateNumber: String,
        vehicleName: String,
        vehicleColor: String,
        matches: { make: { type: Boolean, default: null }, color: { type: Boolean, default: null } },
        message: String,
        checkedAt: Date,
        providerRef: String
      },
      // When paid lookups were made (for the daily limit).
      plateLookups: { type: [Date], default: undefined, select: false }
    },

    // Off by default (KYC_REQUIRED_GUARANTORS=0); set it to 2 to require them again.
    guarantors: {
      status: { type: String, enum: CHECK_STATUSES, default: "not_started" },
      required: { type: Number, default: 0 },
      confirmedCount: { type: Number, default: 0 }
    },

    submittedAt: Date,
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reviewedAt: Date,
    rejectionReason: String,

    history: [
      {
        action: String,
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        note: String,
        at: { type: Date, default: Date.now }
      }
    ]
  },
  { _id: false }
);

const DriverSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User ID is required"],
      unique: true
    },

    // Optional: individual riders onboarded directly by Riderr have no company.
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
      index: true
    },

    // "company"    = added by a company, the company vouches for them (no KYC)
    // "individual" = signed up directly, must pass Riderr KYC before working
    // Existing records default to "company" (they all have a companyId).
    onboardingType: {
      type: String,
      enum: ["company", "individual"],
      default: "company",
      index: true
    },

    kyc: { type: KycSchema, default: () => ({}) },

    

    
    // Vehicle Information - SIMPLIFIED
    vehicleType: {
      type: String,
      enum: ["bike", "car", "van", "truck"],
      required: [true, "Vehicle type is required"],
      index: true
    },

    vehicleMake: {
      type: String,
      trim: true,
      default: null // Optional - can be updated later
    },

    vehicleModel: {
      type: String,
      trim: true,
      default: null // Optional - can be updated later
    },

    vehicleYear: {
      type: Number,
      // Same range the app and POST /api/kyc/vehicle accept.
      min: 1980,
      max: new Date().getFullYear() + 1,
      default: null // Optional - can be updated later
    },

    vehicleColor: {
      type: String,
      required: [true, "Vehicle color is required"],
      trim: true
    },

    plateNumber: {
      type: String,
      required: [true, "Plate number is required"],
      unique: true,
      uppercase: true,
      trim: true
    },

    // Availability & Status
    isAvailable: {
      type: Boolean,
      default: false,
      index: true
    },

    isOnline: {
      type: Boolean,
      default: false,
      index: true
    },

    isActive: {
      type: Boolean,
      default: true,
      index: true
    },

    isVerified: {
      type: Boolean,
      default: false,
      index: true
    },

    currentStatus: {
      type: String,
      enum: ["offline", "online", "busy", "on_trip"],
      default: "offline",
      index: true
    },

    // Location with GeoJSON
    location: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point'
      },
      coordinates: {
        type: [Number], // [longitude, latitude]
        default: [0, 0],
        index: '2dsphere'
      },
      address: String,
      lastUpdated: {
        type: Date,
        default: Date.now
      }
    },

    // Deprecated location fields (for backward compatibility)
    lat: Number,
    lng: Number,

    // Ratings & Performance
    rating: {
      average: { 
        type: Number, 
        default: 5.0,
        min: 0,
        max: 5
      },
      totalRatings: { 
        type: Number, 
        default: 0 
      },
      breakdown: {
        5: { type: Number, default: 0 },
        4: { type: Number, default: 0 },
        3: { type: Number, default: 0 },
        2: { type: Number, default: 0 },
        1: { type: Number, default: 0 }
      }
    },

    // Statistics
    stats: {
      totalTrips: {
        type: Number,
        default: 0
      },
      completedTrips: {
        type: Number,
        default: 0
      },
      cancelledTrips: {
        type: Number,
        default: 0
      },
      totalEarnings: {
        type: Number,
        default: 0
      },
      todayEarnings: {
        type: Number,
        default: 0
      },
      weekEarnings: {
        type: Number,
        default: 0
      },
      monthEarnings: {
        type: Number,
        default: 0
      },
      acceptanceRate: {
        type: Number,
        default: 100,
        min: 0,
        max: 100
      },
      averageResponseTime: {
        type: Number, // in seconds
        default: 0
      }
    },

    // Documents - All optional, can be uploaded later
    documents: [
      {
        type: {
          type: String,
          enum: [
            "driver_license",
            "vehicle_registration",
            "insurance",
            "road_worthiness",
            "profile_photo",
            "vehicle_photo",
            "background_check",
            "id_card"
          ],
          required: true
        },
        url: {
          type: String,
          required: true
        },
        uploadedAt: {
          type: Date,
          default: Date.now
        },
        verified: {
          type: Boolean,
          default: false
        },
        verifiedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User"
        },
        verifiedAt: Date,
        expiryDate: Date,
        rejectionReason: String
      }
    ],

    // Banking Information - Optional
    bankDetails: {
      accountName: String,
      accountNumber: String,
      bankName: String,
      bankCode: String,
      verified: {
        type: Boolean,
        default: false
      }
    },

    // Riderr's commission on cash jobs. The rider keeps the cash, so they owe
    // the commission; it is taken out of their next in-app (card/transfer)
    // payout, or settled with an admin.
    commission: {
      owed: { type: Number, default: 0, min: 0 },
      totalCharged: { type: Number, default: 0 },
      totalDeducted: { type: Number, default: 0 },
      totalSettledManually: { type: Number, default: 0 },
      totalPaidByRider: { type: Number, default: 0 },
      lastChargedAt: Date,
      lastDeductedAt: Date
    },

    // Emergency Contact - Optional
    emergencyContact: {
      name: String,
      phone: String,
      relationship: String
    },

    // Operational Details - Optional
    workingHours: {
      start: String, // "08:00"
      end: String    // "20:00"
    },

    preferredAreas: [{
      type: String
    }],

    // Rider's own working preferences (services/rider/schedule.service.js).
    // Times are Nigeria time (Africa/Lagos), "HH:mm". A shift whose end is
    // before its start runs past midnight.
    work: {
      schedule: [{
        _id: false,
        day: { type: Number, min: 0, max: 6 }, // 0 = Sunday
        start: String,
        end: String
      }],
      shiftReminders: { type: Boolean, default: true },
      autoOfflineAtShiftEnd: { type: Boolean, default: false },
      lastShiftReminderAt: Date,
      preferredZones: [{
        _id: false,
        name: String,
        lat: Number,
        lng: Number,
        radiusKm: Number
      }],
      // Only offer jobs whose pickup is inside a preferred zone.
      onlyPreferredZones: { type: Boolean, default: false },
      // Paused riders stay online but get no new offers until this time.
      pausedUntil: { type: Date, default: null },
      pauseReason: String,
      goals: {
        daily: { type: Number, default: 0 },
        weekly: { type: Number, default: 0 }
      }
    },

    // Rider referral programme (services/rider/incentives.service.js).
    referralCode: { type: String, unique: true, sparse: true, uppercase: true, trim: true },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: "Driver", default: null },

    // Signed themselves up under a company via public signup: can't work
    // until the company (or an admin) approves them (approvalStatus "approved").
    selfRegistered: { type: Boolean, default: false },

    languages: [{
      type: String,
      enum: ['english', 'yoruba', 'igbo', 'hausa', 'pidgin']
    }],

    // Current Trip/Delivery Reference
    totalRequests: {
      type: Number,
      default: 0
    },

    acceptedRequests: {
      type: Number,
      default: 0
    },

    currentLocation: {
      lat: Number,
      lng: Number,
      updatedAt: Date
    },

    currentTripId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ride",
      default: null
    },

    currentDeliveryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Delivery",
      default: null
    },

    // Session Management
    lastOnlineAt: {
      type: Date,
      default: Date.now
    },

    lastLocationUpdate: {
      type: Date,
      default: Date.now
    },

    // Approval & Verification
    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
      index: true
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User"
    },

    approvedAt: Date,

    rejectionReason: String,

    // Flags
    isSuspended: {
      type: Boolean,
      default: false
    },

    suspensionReason: String,

    suspendedAt: Date,

    suspendedUntil: Date
  },
  { 
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
  }
);

// ========== INDEXES ==========
DriverSchema.index({ location: '2dsphere' });
DriverSchema.index({ companyId: 1, isActive: 1, isOnline: 1 });
DriverSchema.index({ companyId: 1, approvalStatus: 1 });
DriverSchema.index({ userId: 1 }, { unique: true });
DriverSchema.index({ plateNumber: 1 }, { unique: true });
DriverSchema.index({ isOnline: 1, isAvailable: 1, vehicleType: 1 });
DriverSchema.index({ currentStatus: 1, location: '2dsphere' });
DriverSchema.index({ 'kyc.nin.hash': 1 }, { unique: true, partialFilterExpression: { 'kyc.nin.hash': { $type: 'string' } } });
DriverSchema.index({ onboardingType: 1, 'kyc.status': 1 });

// ========== VIRTUAL FIELDS ==========
DriverSchema.virtual('isDocumentsComplete').get(function() {
  const requiredDocs = [
    'driver_license', 
    'vehicle_registration', 
    'insurance', 
    'profile_photo',
    'vehicle_photo'
  ];
  
  const uploadedDocs = (this.documents || []).map(d => d.type);
  return requiredDocs.every(doc => uploadedDocs.includes(doc));
});

DriverSchema.virtual('isDocumentsVerified').get(function() {
  if (!this.documents || this.documents.length === 0) return false;
  return this.documents.every(d => d.verified === true);
});

// Individual riders must pass Riderr KYC. Company riders are vouched for by
// their company, so this is always true for them (existing behaviour).
DriverSchema.methods.isKycCleared = function() {
  if (this.onboardingType !== 'individual') return true;
  return this.kyc?.status === 'approved';
};

DriverSchema.virtual('canAcceptRides').get(function() {
  return (
    this.isKycCleared() &&
    this.isActive &&
    this.isOnline &&
    this.isAvailable &&
    this.isVerified &&
    this.approvalStatus !== 'rejected' &&
    !this.isSuspended &&
    this.currentStatus !== 'on_trip'
  );
});

DriverSchema.virtual('completionRate').get(function() {
  if (this.stats.totalTrips === 0) return 0;
  return ((this.stats.completedTrips / this.stats.totalTrips) * 100).toFixed(2);
});

// ========== PRE-SAVE MIDDLEWARE ==========
DriverSchema.pre('save', async function() {
  // Update location from lat/lng if provided
  if (this.isModified('lat') || this.isModified('lng')) {
    if (this.lng && this.lat) {
      this.location.coordinates = [this.lng, this.lat];
      this.location.lastUpdated = new Date();
    }
  }

  // Update last location update time
  if (this.isModified('location.coordinates')) {
    this.lastLocationUpdate = new Date();
  }

  // Set status based on availability
  if (this.isModified('isOnline') || this.isModified('isAvailable')) {
    if (!this.isOnline) {
      this.currentStatus = 'offline';
      this.isAvailable = false;
    } else if (this.isOnline && !this.currentTripId) {
      this.currentStatus = 'online';
    }
  }

  // Update last online timestamp
  if (this.isModified('isOnline') && this.isOnline) {
    this.lastOnlineAt = new Date();
  }
  // Going online or offline ends any break.
  if (this.isModified('isOnline') && this.work?.pausedUntil) {
    this.set('work.pausedUntil', null);
    this.set('work.pauseReason', null);
  }

  // Normalize strings
  if (this.licenseNumber) {
    this.licenseNumber = this.licenseNumber.toUpperCase().trim();
  }
  if (this.plateNumber) {
    this.plateNumber = this.plateNumber.toUpperCase().trim();
  }

 });

// ========== INSTANCE METHODS ==========

// Update driver location
DriverSchema.methods.updateLocation = async function(latitude, longitude, address) {
  this.location.coordinates = [longitude, latitude];
  this.location.lastUpdated = new Date();
  this.lastLocationUpdate = new Date();
  
  if (address) {
    this.location.address = address;
  }
  
  // Also update deprecated fields for backward compatibility
  this.lat = latitude;
  this.lng = longitude;
  
  await this.save();
  return this.location;
};

// Toggle online status
DriverSchema.methods.goOnline = async function() {
  // canAcceptRides also requires being online already, so it can't be the
  // check for going online: use the conditions that actually matter here.
  const mayGoOnline = this.isKycCleared() && this.isActive && this.approvalStatus !== 'rejected' && !this.isSuspended;
  if (!mayGoOnline) {
    throw new Error('Driver cannot go online. Check verification and approval status.');
  }
  
  this.isOnline = true;
  this.isAvailable = true;
  this.currentStatus = 'online';
  this.lastOnlineAt = new Date();
  await this.save();
};

DriverSchema.methods.goOffline = async function() {
  if (this.currentTripId) {
    throw new Error('Cannot go offline while on a trip');
  }
  
  this.isOnline = false;
  this.isAvailable = false;
  this.currentStatus = 'offline';
  await this.save();
};

// Update rating. Pass { save: false, session } to save it yourself (e.g. in a transaction).
DriverSchema.methods.applyRating = function(ratingValue) {
  ratingValue = Number(ratingValue);
  if (!Number.isFinite(ratingValue) || ratingValue < 1 || ratingValue > 5) {
    throw new Error('Rating must be between 1 and 5');
  }
  const star = Math.round(ratingValue);
  const r = this.rating;
  r.breakdown[star] = (r.breakdown[star] || 0) + 1;
  // Running average over the actual values given (supports half stars).
  const prevTotal = r.totalRatings || 0;
  const prevAvg = prevTotal > 0 ? r.average : 0;
  r.totalRatings = prevTotal + 1;
  r.average = Math.round(((prevAvg * prevTotal + ratingValue) / r.totalRatings) * 100) / 100;
  return this.rating;
};

DriverSchema.methods.addRating = async function(ratingValue) {
  this.applyRating(ratingValue);
  await this.save();
  return this.rating;
};

// Update earnings
DriverSchema.methods.addEarnings = async function(amount) {
  this.stats.totalEarnings += amount;
  this.stats.todayEarnings += amount;
  this.stats.weekEarnings += amount;
  this.stats.monthEarnings += amount;
  await this.save();
};

// Reset daily earnings (call this daily via cron job)
DriverSchema.methods.resetDailyEarnings = async function() {
  this.stats.todayEarnings = 0;
  await this.save();
};

// Assign trip
DriverSchema.methods.assignTrip = async function(tripId) {
  this.currentTripId = tripId;
  this.currentStatus = 'busy';
  this.isAvailable = false;
  await this.save();
};

// Complete trip
DriverSchema.methods.completeTrip = async function() {
  this.currentTripId = null;
  this.currentStatus = 'online';
  this.isAvailable = true;
  this.stats.completedTrips += 1;
  this.stats.totalTrips += 1;
  await this.save();
};

// Cancel trip
DriverSchema.methods.cancelTrip = async function() {
  this.currentTripId = null;
  this.currentStatus = 'online';
  this.isAvailable = true;
  this.stats.cancelledTrips += 1;
  this.stats.totalTrips += 1;
  await this.save();
};

// Get safe driver info for customers
DriverSchema.methods.toPublicJSON = function() {
  return {
    id: this._id,
    name: this.userId?.name,
    phone: this.userId?.phone,
    vehicleType: this.vehicleType,
    vehicleMake: this.vehicleMake,
    vehicleModel: this.vehicleModel,
    vehicleColor: this.vehicleColor,
    plateNumber: this.plateNumber,
    rating: {
      average: this.rating.average,
      total: this.rating.totalRatings
    },
    profilePhoto: this.documents.find(d => d.type === 'profile_photo')?.url,
    vehiclePhoto: this.documents.find(d => d.type === 'vehicle_photo')?.url
  };
};

// ========== STATIC METHODS ==========

// Find available drivers near location
DriverSchema.statics.findNearby = function(longitude, latitude, maxDistance = 5000, vehicleType = null) {
  const query = {
    isOnline: true,
    isAvailable: true,
    isActive: true,
    isVerified: true,
    approvalStatus: { $ne: 'rejected' },
    isSuspended: false,
    currentStatus: { $in: ['online', 'busy'] },
    location: {
      $near: {
        $geometry: {
          type: 'Point',
          coordinates: [longitude, latitude]
        },
        $maxDistance: maxDistance // in meters
      }
    }
  };

  if (vehicleType) {
    query.vehicleType = vehicleType;
  }

  return this.find(query)
    .populate('userId', 'name phone')
    .limit(20);
};

// Find drivers by company
DriverSchema.statics.findByCompany = function(companyId, filters = {}) {
  return this.find({ companyId, ...filters })
    .populate('userId', 'name email phone')
    .sort({ createdAt: -1 });
};

// Find pending approval drivers
DriverSchema.statics.findPendingApproval = function(companyId = null) {
  const query = { approvalStatus: 'pending' };
  if (companyId) query.companyId = companyId;
  
  return this.find(query)
    .populate('userId', 'name email phone')
    .populate('companyId', 'name')
    .sort({ createdAt: 1 });
};

// Get online drivers count
DriverSchema.statics.getOnlineCount = async function(companyId = null) {
  const query = { isOnline: true, isActive: true };
  if (companyId) query.companyId = companyId;
  
  return this.countDocuments(query);
};

// A deleted rider's KYC selfies go with them.
DriverSchema.post("findOneAndDelete", async function (doc) {
  if (!doc || !mongoose.models.KycFile) return;
  try {
    await mongoose.models.KycFile.deleteMany({ driverId: doc._id }).session(this.getOptions().session || null);
  } catch (e) {
    console.error("KYC file cleanup failed:", e.message);
  }
});

const Driver = mongoose.model("Driver", DriverSchema);
export default Driver;