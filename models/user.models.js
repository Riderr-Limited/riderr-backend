import mongoose from "mongoose";
import validator from "validator";
import bcrypt from "bcrypt";

// Phone and password are optional only for accounts that can sign in with
// Google or Apple. In update-validator context `this` is a Query, so fall
// back to "required" there.
function requiredUnlessSocial() {
  return typeof this?.hasSocialLogin === "function" ? !this.hasSocialLogin() : true;
}

const UserSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      // merchant: a business using the Merchant API (developer portal login)
      enum: ["customer", "company_admin", "driver", "admin", "merchant"],
      required: [true, "Role is required"]
    },

    name: { 
      type: String, 
      required: [true, "Name is required"],
      trim: true,
      minlength: [2, "Name must be at least 2 characters"],
      maxlength: [100, "Name cannot exceed 100 characters"]
    },

    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      trim: true,
      lowercase: true,
      validate: {
        validator: validator.isEmail,
        message: "Please provide a valid email address"
      }
    },

    // Required for password accounts. Accounts created through Google or
    // Apple start without one and the app collects it before use (see
    // POST /auth/complete-profile). Uniqueness is enforced by a partial index
    // below so any number of those accounts can exist without a phone.
    phone: {
      type: String,
      required: [requiredUnlessSocial, "Phone number is required"],
      trim: true,
      validate: {
        validator: function(value) {
          return /^(\+234|0)[7-9][0-1]\d{8}$/.test(value.replace(/[\s\-\(\)]/g, ''));
        },
        message: "Please provide a valid Nigerian phone number"
      }
    },

    password: {
      type: String,
      required: [requiredUnlessSocial, "Password is required"],
      minlength: [6, "Password must be at least 6 characters"],
      select: false
    },

    // False for accounts created through Google/Apple until the user sets a
    // password (forgot-password or change-password). Lets the app hide
    // password prompts the user can't answer, without selecting the hash.
    hasPassword: {
      type: Boolean,
      default: true
    },

    // Linked "Continue with Google / Apple" identities. `sub` is the
    // provider's stable user id; the email can change or be a relay address.
    authProviders: {
      google: {
        sub: { type: String },
        email: { type: String },
        linkedAt: { type: Date }
      },
      apple: {
        sub: { type: String },
        email: { type: String },
        linkedAt: { type: Date },
        // Used to revoke the Apple grant when the account is deleted
        // (App Store guideline 5.1.1(v)).
        refreshToken: { type: String, select: false }
      }
    },

    //  ADD BOTH FIELDS FOR COMPATIBILITY
    avatarUrl: {
      type: String,
      default: null
    },

    profileImage: { //  Add this field
      type: String,
      default: null
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null
    },

    driverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Driver",
      default: null
    },

    // Account status
    isVerified: {
      type: Boolean,
      default: false
    },

    // Marks lightweight accounts auto-created for an external partner's
    // end-customer through the Partner API (no app login, no password use).
    isGuest: {
      type: Boolean,
      default: false
    },

    guestSourcePartnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Partner",
      default: null
    },

    isActive: {
      type: Boolean,
      default: true
    },

    isDeleted: {
      type: Boolean,
      default: false
    },

    // Authentication
    refreshToken: {
      type: String,
      default: null,
      select: false
    },

    resetPasswordToken: {
      type: String,
      default: null,
      select: false
    },

    resetPasswordExpires: {
      type: Date,
      default: null,
      select: false
    },

    lastLoginAt: {
      type: Date,
      default: null
    },

    lastSeenAt: {
      type: Date,
      default: Date.now
    },

    loginAttempts: {
      type: Number,
      default: 0
    },

    lockUntil: {
      type: Date,
      default: null
    },

    // Email verification
    emailVerificationToken: {
      type: String,
      default: null,
      select: false
    },

    emailVerificationExpires: {
      type: Date,
      default: null
    },

    emailVerifiedAt: {
      type: Date,
      default: null
    },

    verificationAttempts: {
      type: Number,
      default: 0
    },

 pushToken: {
    type: String,
    default: null,
  },
  
  deviceTokens: [{
    type: String,
  }],
  
  devicePlatform: {
    type: String,
    enum: ['ios', 'android', 'web'],
    default: null,
  },
  
  notificationSettings: {
    pushEnabled: {
      type: Boolean,
      default: true,
    },
    emailEnabled: {
      type: Boolean,
      default: true,
    },
    smsEnabled: {
      type: Boolean,
      default: false,
    },
    // Notification preferences
    deliveryUpdates: {
      type: Boolean,
      default: true,
    },
    paymentAlerts: {
      type: Boolean,
      default: true,
    },
    promotions: {
      type: Boolean,
      default: false,
    },
  },    
    // User preferences
    preferences: {
      language: {
        type: String,
        default: 'en',
        enum: ['en', 'yo', 'ig', 'ha']
      },
      notifications: {
        email: { type: Boolean, default: true },
        sms: { type: Boolean, default: true },
        push: { type: Boolean, default: true }
      }
    },

    // Additional metadata
    metadata: {
      signupSource: {
        type: String,
        enum: ['web', 'android', 'ios'],
        default: 'web'
      },
      referralCode: String,
      referredBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
      }
    }
  },
  { 
    timestamps: true,
    toJSON: { 
      virtuals: true,
      transform: function(doc, ret) {
        delete ret.password;
        delete ret.refreshToken;
        delete ret.emailVerificationToken;
        delete ret.resetPasswordToken;
        if (ret.authProviders?.apple) delete ret.authProviders.apple.refreshToken;
        return ret;
      }
    },
    toObject: { virtuals: true }
  }
);

// ========== INDEXES ==========
UserSchema.index({ email: 1 }, { unique: true });
// Partial: only real phone numbers must be unique, so accounts created via
// Google/Apple (no phone yet) don't collide. Existing databases are moved
// from the old full index by utils/migrateUserIndexes.js at startup.
UserSchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: "string" } } }
);
UserSchema.index(
  { "authProviders.google.sub": 1 },
  { unique: true, partialFilterExpression: { "authProviders.google.sub": { $type: "string" } } }
);
UserSchema.index(
  { "authProviders.apple.sub": 1 },
  { unique: true, partialFilterExpression: { "authProviders.apple.sub": { $type: "string" } } }
);
UserSchema.index({ role: 1, isActive: 1, isDeleted: 1 });
UserSchema.index({ isVerified: 1, isActive: 1 });
UserSchema.index({ companyId: 1, role: 1 });
UserSchema.index({ driverId: 1 });
UserSchema.index({ 'metadata.referralCode': 1 }, { sparse: true });
// Counting who a customer invited (GET /users/referral).
UserSchema.index({ 'metadata.referredBy': 1 }, { sparse: true });

// ========== VIRTUAL FIELDS ==========
UserSchema.virtual('isLocked').get(function() {
  return !!(this.lockUntil && this.lockUntil > Date.now());
});

UserSchema.virtual('isEmailVerified').get(function() {
  return !!this.emailVerifiedAt;
});

UserSchema.virtual('fullName').get(function() {
  return this.name;
});

 // ========== PRE-SAVE MIDDLEWARE ==========
UserSchema.pre('save', async function(next) {
  try {
    // Trim and normalize strings
    if (this.name) this.name = this.name.trim();
    if (this.email) this.email = this.email.trim().toLowerCase();
    if (this.phone) {
      this.phone = this.phone.trim().replace(/[\s\-\(\)]/g, '');
    }
    // An empty string would count as a phone in the unique index.
    if (this.phone === '' || this.phone === null) this.phone = undefined;
    
    //  Sync avatarUrl and profileImage for backward compatibility
    if (this.avatarUrl && !this.profileImage) {
      this.profileImage = this.avatarUrl;
    }
    if (this.profileImage && !this.avatarUrl) {
      this.avatarUrl = this.profileImage;
    }
    
    // Set defaults based on role
    if (this.isNew) {
      if (this.role === 'admin') {
        this.isVerified = true;
        this.isActive = true;
        this.emailVerifiedAt = new Date();
      }
      
      // Generate referral code for customers
      if (this.role === 'customer' && !this.metadata.referralCode) {
        this.metadata.referralCode = this._id.toString().slice(-8).toUpperCase();
      }
    }
    
    // Validate companyId for company_admin. Drivers may be individuals
    // (onboarded directly by Riderr) and have no company.
    if (this.role === 'company_admin') {
      if (!this.companyId) {
        throw new Error(`${this.role} must have a companyId`);
      }
    }
    
   } catch (error) {
    console.log(error);
   }
});

// ========== INSTANCE METHODS ==========

// True when the account can sign in with Google or Apple.
UserSchema.methods.hasSocialLogin = function() {
  return !!(this.authProviders?.google?.sub || this.authProviders?.apple?.sub);
};

// Compare password
UserSchema.methods.comparePassword = async function(candidatePassword) {
  try {
    if (!this.password) {
      const user = await mongoose.model('User').findById(this._id).select('+password');
      return await bcrypt.compare(candidatePassword, user.password);
    }
    return await bcrypt.compare(candidatePassword, this.password);
  } catch (error) {
    console.error('Password comparison error:', error);
    throw error;
  }
};

// Get safe user object
UserSchema.methods.toSafeObject = function() {
  return {
    id: this._id,
    role: this.role,
    name: this.name,
    email: this.email,
    phone: this.phone,
    avatarUrl: this.avatarUrl || this.profileImage, //  Return whichever is available
    profileImage: this.profileImage || this.avatarUrl, //  Return both
    isVerified: this.isVerified,
    isActive: this.isActive,
    companyId: this.companyId,
    driverId: this.driverId,
    isEmailVerified: this.isEmailVerified,
    preferences: this.preferences,
    createdAt: this.createdAt
  };
};

const User = mongoose.model("User", UserSchema);

export default User;