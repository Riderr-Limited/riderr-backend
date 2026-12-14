import User from "../models/user.models.js";
import Company from "../models/company.models.js";
import Driver from "../models/riders.models.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { validationResult } from "express-validator";
import { findReferrer } from "../services/rider/incentives.service.js";
import { resolveReferralCode } from "../utils/referral.js";
import { normalizePlate, plateInUse } from "../services/kyc/plate.service.js";
import { 
  generateOTP, 
  sendVerificationEmail, 
  sendPasswordResetEmail 
} from "../services/email.service.js";

/**
 * ============================================================================
 * UTILITY FUNCTIONS
 * ============================================================================
 */

// Generate random verification code
const generateVerificationCode = (length = 6) => {
  return generateOTP();
};

// Generate JWT tokens
export const generateAccessToken = (payload) => {
  return jwt.sign(
    payload,
    process.env.JWT_SECRET || "fallback-secret-key-change-in-production",
    { expiresIn: process.env.ACCESS_TOKEN_EXPIRY || "30d" },
  );
};

export const generateRefreshToken = (payload) => {
  return jwt.sign(
    payload,
    process.env.JWT_REFRESH_SECRET ||
      process.env.JWT_SECRET ||
      "fallback-secret-key-change-in-production",
    { expiresIn: process.env.REFRESH_TOKEN_EXPIRY || "30d" },
  );
};

/**
 * ============================================================================
 * AUTH CONTROLLERS
 * ============================================================================
 */

/**
 * @desc    Check verification status
 * @route   GET /api/auth/check-verification
 * @access  Public
 */
export const checkVerificationStatus = async (req, res) => {
  try {
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const user = await User.findOne({ email: email.toLowerCase() }).select(
      "emailVerifiedAt isVerified",
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      data: {
        isVerified: user.isVerified,
        emailVerifiedAt: user.emailVerifiedAt,
        requiresVerification: !user.isVerified,
      },
    });
  } catch (error) {
    console.error(" Check verification error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to check verification status",
    });
  }
};

/**
 * @desc    Sign up a new user
 * @route   POST /api/auth/signup
 * @access  Public
 */
export const signUp = async (req, res) => {
  // Only customers, companies and company riders sign up here. Admin accounts
  // are never created through the public API.
  const requestedRole = req.body?.role;
  if (requestedRole && !["customer", "company_admin", "driver"].includes(requestedRole)) {
    return res.status(403).json({ success: false, code: "ROLE_NOT_ALLOWED", message: "That account type can't be created here" });
  }

  // Optional invite code for customers (a customer's or a rider's code).
  // Checked before anything is written so a typo can be fixed and resent.
  let referredBy = null;
  if (req.body?.referralCode && (!requestedRole || requestedRole === "customer")) {
    const owner = await resolveReferralCode(req.body.referralCode).catch(() => null);
    if (!owner) {
      return res.status(400).json({
        success: false,
        code: "INVALID_REFERRAL_CODE",
        field: "referralCode",
        message: "That referral code isn't valid. Check it, or sign up without one.",
      });
    }
    referredBy = owner.userId;
  }

  const session = await mongoose.startSession();

  let newUser;
  let emailCode;
  let requiresVerification = true;

  try {
    await session.withTransaction(async () => {
      // Validate input
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new Error("VALIDATION_FAILED");
      }

      const { name, email, password, role, phone } = req.body;

      console.log(" Signup request:", { name, email, role, phone });

      // Check existing user
      const existingUser = await User.findOne({
        $or: [{ email: email.toLowerCase() }, { phone }],
      }).session(session);

      if (existingUser) {
        throw new Error("USER_EXISTS");
      }

      // Generate verification code
      emailCode = generateVerificationCode();
      const emailExpiry = Date.now() + 10 * 60 * 1000;
      const hashedPassword = await bcrypt.hash(password, 10);
      console.log(' Generated verification code:', emailCode);

      if (role === "company_admin") {
        const {
          companyName,
          address,
          city,
          state,
          lga,
          businessLicense,
          taxId,
          bankName,
          accountName,
          accountNumber,
          companyPhone,
        } = req.body;

        if (!companyName || !city || !state || !businessLicense) {
          throw new Error("COMPANY_DETAILS_REQUIRED");
        }

        const existingCompany = await Company.findOne({
          $or: [
            { name: companyName },
            { contactEmail: email },
            { businessLicense },
          ],
        }).session(session);

        if (existingCompany) {
          throw new Error("COMPANY_EXISTS");
        }

        const [company] = await Company.create(
          [
            {
              name: companyName,
              address,
              city,
              state,
              lga,
              businessLicense,
              taxId,
              contactPhone: companyPhone,
              contactEmail: email,
              password: hashedPassword,
              status: "pending",
              bankDetails: { bankName, accountName, accountNumber },
            },
          ],
          { session },
        );

        [newUser] = await User.create(
          [
            {
              name: name.trim(),
              email: email.toLowerCase().trim(),
              password: hashedPassword,
              phone,
              role: "company_admin",
              companyId: company._id,
              emailVerificationToken: emailCode,
              emailVerificationExpires: emailExpiry,
              isActive: true,
              isVerified: false,
            },
          ],
          { session },
        );
      } else if (role === "driver") {
        const { companyId } = req.body;
        if (!companyId) throw new Error("COMPANY_ID_REQUIRED");

        const company = await Company.findById(companyId).session(session);
        if (!company) throw new Error("COMPANY_NOT_FOUND");

        [newUser] = await User.create(
          [
            {
              name: name.trim(),
              email: email.toLowerCase().trim(),
              password: hashedPassword,
              phone,
              role: "driver",
              companyId,
              emailVerificationToken: emailCode,
              emailVerificationExpires: emailExpiry,
              isActive: true,
              isVerified: false,
            },
          ],
          { session },
        );

        const { vehicleType, plateNumber, vehicleColor } = req.body;

        if (!vehicleType || !plateNumber || !vehicleColor) {
          throw new Error("DRIVER_DETAILS_REQUIRED");
        }

        await Driver.create(
          [
            {
              userId: newUser._id,
              companyId,
              vehicleType,
              plateNumber,
              vehicleColor,
              approvalStatus: "pending",
              selfRegistered: true,
            },
          ],
          { session },
        );
      } else {
        [newUser] = await User.create(
          [
            {
              name: name.trim(),
              email: email.toLowerCase().trim(),
              password: hashedPassword,
              phone,
              role: role || "customer",
              ...(referredBy ? { metadata: { referredBy } } : {}),
              emailVerificationToken: emailCode,
              emailVerificationExpires: emailExpiry,
              isActive: true,
              isVerified: false,
            },
          ],
          { session },
        );
      }

      // Tokens INSIDE transaction (DB-only)
      const refreshToken = generateRefreshToken({ userId: newUser._id });
      newUser.refreshToken = refreshToken;
      await newUser.save({ session });

      requiresVerification = true;
    });

    session.endSession();

    // SEND EMAIL AFTER COMMIT
    let emailResult = null;
    if (requiresVerification) {
      emailResult = await sendVerificationEmail(
        newUser.email,
        emailCode,
        newUser.name
      );

      // In development, log if email fails but don't block signup
      if (process.env.NODE_ENV === 'development' && !emailResult.success && !emailResult.devMode) {
        console.warn(' Email sending failed, but signup completed. Check email configuration.');
      }
    }

    // Generate access token AFTER commit
    const accessToken = generateAccessToken({
      userId: newUser._id,
      role: newUser.role,
      isVerified: false,
    });

    return res.status(201).json({
      success: true,
      message: emailResult?.success 
        ? "Account created. Email verification code sent."
        : "Account created. Check logs for verification code (email not configured).",
      data: {
        accessToken,
        refreshToken: newUser.refreshToken,
        user: {
          _id: newUser._id,
          name: newUser.name,
          email: newUser.email,
          phone: newUser.phone,
          role: newUser.role,
          companyId: newUser.companyId,
        },
        ...(process.env.NODE_ENV === 'development' && {
          debug: {
            verificationCode: emailCode,
            emailSent: emailResult?.success || false,
          },
        }),
      },
    });
  } catch (error) {
    session.endSession();

    console.error(" Signup error:", error);

    if (error.message === "USER_EXISTS") {
      return res
        .status(409)
        .json({ success: false, message: "User already exists" });
    }

    if (error.message === "COMPANY_EXISTS") {
      return res
        .status(409)
        .json({ success: false, message: "Company already exists" });
    }

    if (error.message === "COMPANY_DETAILS_REQUIRED") {
      return res
        .status(400)
        .json({ success: false, message: "Company details required" });
    }

    if (error.message === "DRIVER_DETAILS_REQUIRED") {
      return res
        .status(400)
        .json({ success: false, message: "Driver vehicle details required" });
    }

    return res.status(500).json({
      success: false,
      message: "Signup failed",
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};

/**
 * @desc    Sign up company driver (for company admins)
 * @route   POST /api/auth/signup-company-driver
 * @access  Private (Company Admin only)
 */
export const signUpCompanyDriver = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    // Check if user is company admin
    if (req.user.role !== "company_admin") {
      await session.abortTransaction();
      session.endSession();
      return res.status(403).json({
        success: false,
        message: "Only company admins can register drivers",
      });
    }

    const { name, email, password, phone, vehicleType, plateNumber, vehicleColor } = req.body;

    // Validate required fields
    if (!name || !email || !password || !phone || !vehicleType || !plateNumber || !vehicleColor) {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({
        success: false,
        message: "Name, email, password, phone, vehicle type, plate number, and vehicle color are required",
      });
    }

    console.log(" Company driver signup request:", {
      name,
      email,
      vehicleType,
      plateNumber,
      companyId: req.user.companyId,
    });

    // Check existing user
    const existingUser = await User.findOne({
      $or: [{ email: email.toLowerCase() }, { phone }],
    }).session(session);

    if (existingUser) {
      await session.abortTransaction();
      session.endSession();
      return res.status(409).json({
        success: false,
        message: "User with this email or phone already exists",
      });
    }

    // Check if plate number already exists
    const existingDriver = await Driver.findOne({
      plateNumber: plateNumber.toUpperCase().trim(),
    }).session(session);

    if (existingDriver) {
      await session.abortTransaction();
      session.endSession();
      return res.status(409).json({
        success: false,
        message: "Vehicle with this plate number already exists",
      });
    }

    // Generate email verification code
    const emailCode = generateVerificationCode();
    const emailExpiry = Date.now() + 10 * 60 * 1000; // 10 minutes
    console.log(" Generated email code:", emailCode);

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create driver user
    const [newUser] = await User.create(
      [
        {
          name: name.trim(),
          email: email.toLowerCase().trim(),
          password: hashedPassword,
          phone,
          role: "driver",
          companyId: req.user.companyId,
          emailVerificationToken: emailCode,
          emailVerificationExpires: emailExpiry,
          failedLoginAttempts: 0,
          isActive: true,
          isVerified: false,
        },
      ],
      { session },
    );

    console.log(" Company driver created:", newUser._id);

    // Generate a temporary license number (can be updated later by driver)
    const tempLicenseNumber = `TEMP-${Date.now()}-${Math.random().toString(36).substring(7).toUpperCase()}`;
    
    // Set a default license expiry (1 year from now - can be updated later)
    const defaultLicenseExpiry = new Date();
    defaultLicenseExpiry.setFullYear(defaultLicenseExpiry.getFullYear() + 1);

    // Create driver profile with minimal required fields
    await Driver.create(
      [
        {
          userId: newUser._id,
          companyId: req.user.companyId,
          licenseNumber: tempLicenseNumber,
          vehicleType,
          vehicleColor,
          plateNumber: plateNumber.toUpperCase().trim(),
          licenseExpiry: defaultLicenseExpiry,
          approvalStatus: "pending",
          isOnline: false,
          isAvailable: false,
          stats: {
            totalTrips: 0,
            completedTrips: 0,
            cancelledTrips: 0,
            totalEarnings: 0,
            todayEarnings: 0,
            weekEarnings: 0,
            monthEarnings: 0,
            acceptanceRate: 100,
          },
          rating: {
            average: 5.0,
            totalRatings: 0,
          },
        },
      ],
      { session },
    );

    await session.commitTransaction();
    session.endSession();

    // Send verification email AFTER commit
    const emailResult = await sendVerificationEmail(
      email, 
      emailCode, 
      name
    );

    res.status(201).json({
      success: true,
      message: emailResult?.success
        ? "Driver account created successfully. Verification code sent to driver's email."
        : "Driver account created. Check logs for verification code (email not configured).",
      data: {
        driverId: newUser._id,
        email: newUser.email,
        phone: newUser.phone,
        name: newUser.name,
        vehicleType,
        plateNumber: plateNumber.toUpperCase(),
        vehicleColor,
        requiresVerification: true,
        ...(process.env.NODE_ENV === "development" && {
          debug: {
            verificationCode: emailCode,
            tempLicenseNumber,
            emailSent: emailResult?.success || false,
          },
        }),
      },
    });
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    console.error(" Company driver signup error:", error);

    res.status(500).json({
      success: false,
      message: "Driver registration failed",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

/**
 * @desc    Sign up an INDIVIDUAL rider (no company). They can log in straight
 *          away but can't go online until they pass KYC (see /api/kyc/*).
 * @route   POST /api/auth/signup-individual-driver
 * @access  Public
 */
export const signUpIndividualDriver = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { name, email, password, phone, vehicleType, plateNumber, vehicleColor, referralCode } = req.body;

    // Same rules as the User/Driver models, so bad input gets a clear 400 here
    // instead of a validation crash (500) at save time. `field` tells the app
    // which input to highlight.
    const cleanName = String(name || "").trim().replace(/\s+/g, " ");
    const cleanEmail = String(email || "").toLowerCase().trim();
    const cleanPhone = String(phone || "").replace(/[\s\-()]/g, "");
    const cleanPlate = normalizePlate(plateNumber);
    const cleanColor = String(vehicleColor || "").trim().replace(/\s+/g, " ").slice(0, 40);

    const fieldErrors = [];
    const bad = (field, message) => fieldErrors.push({ field, message });
    if (cleanName.split(" ").length < 2 || cleanName.length > 100) bad("name", "Enter your full name exactly as it appears on your NIN");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) bad("email", "Enter a valid email address");
    if (!/^(\+234|0)[7-9][0-1]\d{8}$/.test(cleanPhone)) bad("phone", "Enter a valid Nigerian phone number, e.g. 08012345678");
    if (!password || String(password).length < 8) bad("password", "Password must be at least 8 characters");
    if (!["bike", "car", "van", "truck"].includes(vehicleType)) bad("vehicleType", "Choose bike, car, van or truck");
    if (cleanPlate.length < 5) bad("plateNumber", "Enter a valid plate number");
    if (cleanColor.length < 2) bad("vehicleColor", "Choose your vehicle's colour");
    if (fieldErrors.length) {
      session.endSession();
      return res.status(400).json({
        success: false,
        code: "VALIDATION_FAILED",
        field: fieldErrors[0].field,
        message: fieldErrors[0].message,
        errors: fieldErrors.map((e) => e.message),
        fieldErrors
      });
    }

    // Optional code from the rider who referred them.
    let referredBy = null;
    if (referralCode) {
      referredBy = await findReferrer(referralCode);
      if (!referredBy) {
        session.endSession();
        return res.status(400).json({ success: false, message: "That referral code isn't valid. Check it, or sign up without one.", code: "INVALID_REFERRAL_CODE", field: "referralCode" });
      }
    }

    // "0803..." and "+234803..." are the same number.
    const phoneForms = cleanPhone.startsWith("+234")
      ? [cleanPhone, `0${cleanPhone.slice(4)}`]
      : [cleanPhone, `+234${cleanPhone.slice(1)}`];

    let newUser;
    let emailCode;
    await session.withTransaction(async () => {
      const conflict = (code, field, message) => Object.assign(new Error(message), { statusCode: 409, code, field });
      if (await User.exists({ email: cleanEmail }).session(session)) {
        throw conflict("EMAIL_IN_USE", "email", "An account with this email already exists. Sign in instead, or use another email.");
      }
      if (await User.exists({ phone: { $in: phoneForms } }).session(session)) {
        throw conflict("PHONE_IN_USE", "phone", "This phone number is already used by another account.");
      }
      // Older records may store the plate with spaces or dashes.
      if (await plateInUse(cleanPlate, null)) {
        throw conflict("PLATE_IN_USE", "plateNumber", "A vehicle with this plate number is already registered.");
      }

      emailCode = generateVerificationCode();
      const hashedPassword = await bcrypt.hash(password, 10);

      [newUser] = await User.create(
        [
          {
            name: cleanName,
            email: cleanEmail,
            password: hashedPassword,
            phone: cleanPhone,
            role: "driver",
            companyId: null,
            emailVerificationToken: emailCode,
            emailVerificationExpires: Date.now() + 10 * 60 * 1000,
            isActive: true,
            isVerified: false
          }
        ],
        { session }
      );

      await Driver.create(
        [
          {
            userId: newUser._id,
            companyId: null,
            onboardingType: "individual",
            vehicleType,
            vehicleColor: cleanColor,
            plateNumber: cleanPlate,
            approvalStatus: "pending",
            isVerified: false,
            isOnline: false,
            isAvailable: false,
            kyc: { status: "not_started" },
            referredBy
          }
        ],
        { session }
      );

      newUser.refreshToken = generateRefreshToken({ userId: newUser._id });
      await newUser.save({ session });
    });
    session.endSession();

    const emailResult = await sendVerificationEmail(newUser.email, emailCode, newUser.name);
    const accessToken = generateAccessToken({ userId: newUser._id, role: newUser.role, isVerified: false });

    return res.status(201).json({
      success: true,
      message: "Account created. Verify your email, then complete identity verification to start working.",
      data: {
        accessToken,
        refreshToken: newUser.refreshToken,
        user: {
          _id: newUser._id,
          name: newUser.name,
          email: newUser.email,
          phone: newUser.phone,
          role: newUser.role,
          companyId: null,
          onboardingType: "individual"
        },
        kyc: { status: "not_started", nextStep: "submit_nin" },
        ...(process.env.NODE_ENV === "development" && {
          debug: { verificationCode: emailCode, emailSent: emailResult?.success || false }
        })
      }
    });
  } catch (error) {
    session.endSession();
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code, field: error.field });
    }
    if (error.code === 11000) {
      // Lost a race with another sign-up; say which value collided.
      const key = Object.keys(error.keyPattern || error.keyValue || {})[0] || "";
      const map = {
        email: ["EMAIL_IN_USE", "email", "An account with this email already exists."],
        phone: ["PHONE_IN_USE", "phone", "This phone number is already used by another account."],
        plateNumber: ["PLATE_IN_USE", "plateNumber", "A vehicle with this plate number is already registered."]
      };
      const [code, field, message] = map[key] || ["ACCOUNT_EXISTS", undefined, "Account or plate number already exists"];
      return res.status(409).json({ success: false, code, field, message });
    }
    if (error.name === "ValidationError") {
      const first = Object.values(error.errors || {})[0];
      return res.status(400).json({ success: false, code: "VALIDATION_FAILED", field: first?.path, message: first?.message || "Check your details" });
    }
    console.error(" Individual driver signup error:", error);
    return res.status(500).json({
      success: false,
      message: "Signup failed",
      error: process.env.NODE_ENV === "development" ? error.message : undefined
    });
  }
};

/**
 * @desc    Sign in user
 * @route   POST /api/auth/login
 * @access  Public
 */
export const signIn = async (req, res) => {
  try {
    const { email, phone, password, emailOrPhone } = req.body;

    // Determine the identifier
    let userIdentifier;

    if (emailOrPhone) {
      userIdentifier = emailOrPhone;
    } else if (email) {
      userIdentifier = email;
    } else if (phone) {
      userIdentifier = phone;
    }

    if (!userIdentifier || !password) {
      return res.status(400).json({
        success: false,
        message: "Email/Phone and password are required",
      });
    }

    // Find user
    const query = {
      $or: [
        { email: userIdentifier.toLowerCase().trim() },
        { phone: userIdentifier.trim() },
      ],
    };

    const user = await User.findOne(query)
      .select(
        "+password +failedLoginAttempts +isLocked +refreshToken +emailVerificationToken",
      )
      .populate("companyId");

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    // Check if account is locked
    if (user.isLocked) {
      return res.status(403).json({
        success: false,
        message: "Account is locked due to too many failed attempts",
      });
    }

    // Check if account is active
    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Account is deactivated",
      });
    }

    // Accounts created with Google/Apple have no password until one is set
    // through "Forgot password". Say how to get in rather than "wrong password".
    if (!user.password) {
      const providers = ["google", "apple"]
        .filter((p) => user.authProviders?.[p]?.sub)
        .map((p) => (p === "google" ? "Google" : "Apple"));
      const via = providers.length ? providers.join(" or ") : "Google or Apple";
      return res.status(400).json({
        success: false,
        code: "PASSWORD_NOT_SET",
        providers: providers.map((p) => p.toLowerCase()),
        message: `This account uses ${via} sign-in. Continue with ${via}, or use "Forgot password" to create a password.`,
      });
    }

    // Check password
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      // Increment failed attempts
      user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
      user.lastFailedLogin = new Date();

      // Lock account after 5 failed attempts
      if (user.failedLoginAttempts >= 5) {
        user.isLocked = true;
      }

      await user.save();

      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    // Reset failed attempts on successful login
    user.failedLoginAttempts = 0;
    user.isLocked = false;
    user.lastLoginAt = new Date();

    // Generate tokens
    const accessToken = generateAccessToken({
      userId: user._id,
      role: user.role,
      isVerified: user.isVerified,
    });

    const refreshToken = generateRefreshToken({
      userId: user._id,
    });

    user.refreshToken = refreshToken;
    await user.save();

    // Remove sensitive data
    const userObject = user.toObject();
    delete userObject.password;
    delete userObject.refreshToken;
    delete userObject.emailVerificationToken;
    delete userObject.resetPasswordToken;
    delete userObject.resetPasswordExpires;

    // For drivers, fetch driver profile
    let driverProfile = null;
    if (user.role === "driver") {
      driverProfile = await Driver.findOne({
        userId: user._id,
        companyId: user.companyId,
      });
    }

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        accessToken,
        refreshToken,
        user: {
          ...userObject,
          driverProfile: driverProfile
            ? {
                _id: driverProfile._id,
                licenseNumber: driverProfile.licenseNumber,
                licenseExpiry: driverProfile.licenseExpiry,
                vehicleType: driverProfile.vehicleType,
                vehicleMake: driverProfile.vehicleMake,
                vehicleModel: driverProfile.vehicleModel,
                vehicleYear: driverProfile.vehicleYear,
                vehicleColor: driverProfile.vehicleColor,
                plateNumber: driverProfile.plateNumber,
                approvalStatus: driverProfile.approvalStatus,
                isOnline: driverProfile.isOnline,
                isAvailable: driverProfile.isAvailable,
                canAcceptDeliveries: driverProfile.canAcceptDeliveries,
                currentLocation: driverProfile.currentLocation,
                rating: driverProfile.rating,
                totalRides: driverProfile.totalRides,
                earnings: driverProfile.earnings,
              }
            : null,
        },
      },
    });
  } catch (error) {
    console.error(" Login error:", error);
    res.status(500).json({
      success: false,
      message: "Login failed",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

/**
 * @desc    Verify email
 * @route   POST /api/auth/verify-email
 * @access  Public
 */
export const verifyEmail = async (req, res) => {
  try {
    const { email, token } = req.body;

    if (!email || !token) {
      return res.status(400).json({
        success: false,
        message: "Email and code are required",
      });
    }

    // Find user
    const user = await User.findOne({ email: email.toLowerCase() }).select(
      "+emailVerificationToken",
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (user.emailVerifiedAt) {
      return res.status(400).json({
        success: false,
        message: "Email already verified",
        alreadyVerified: true,
      });
    }

    if (!user.emailVerificationToken || !user.emailVerificationExpires) {
      return res.status(400).json({
        success: false,
        message: "No active verification found",
      });
    }

    if (Date.now() > user.emailVerificationExpires) {
      return res.status(400).json({
        success: false,
        message: "Verification code expired",
      });
    }

    if (user.emailVerificationToken !== token) {
      return res.status(400).json({
        success: false,
        message: "Invalid verification code",
      });
    }

    // Update user
    user.emailVerifiedAt = new Date();
    user.emailVerificationToken = null;
    user.emailVerificationExpires = null;
    user.isVerified = true;

    await user.save();

    // Generate new token for verified user
    const newAccessToken = generateAccessToken({
      userId: user._id,
      role: user.role,
      isVerified: true,
    });

    res.status(200).json({
      success: true,
      message: "Email verified successfully!",
      data: {
        user: {
          _id: user._id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: user.role,
          isVerified: true,
          companyId: user.companyId,
        },
        accessToken: newAccessToken,
      },
    });
  } catch (error) {
    console.error(" Email verification error:", error);
    res.status(500).json({
      success: false,
      message: "Verification failed",
    });
  }
};

/**
 * @desc    Forgot password
 * @route   POST /api/auth/forgot-password
 * @access  Public
 */
export const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const user = await User.findOne({ email: email.toLowerCase() });

    if (!user) {
      // Don't reveal that user doesn't exist for security
      return res.status(200).json({
        success: true,
        message:
          "If an account exists with this email, a reset code will be sent",
      });
    }

    // Generate OTP
    const otp = generateVerificationCode();
    const otpExpiry = Date.now() + 10 * 60 * 1000; // 10 minutes
    console.log(' Generated password reset OTP:', otp);

    // Save OTP to user
    user.resetPasswordToken = otp;
    user.resetPasswordExpires = otpExpiry;
    await user.save();

    // Send OTP email
    const emailResult = await sendPasswordResetEmail(email, otp, user.name);

    if (!emailResult.success && !emailResult.devMode) {
      console.error(' Failed to send password reset email');
    }

    res.status(200).json({
      success: true,
      message: "Password reset code sent to your email",
      ...(process.env.NODE_ENV === "development" && {
        debug: {
          otp,
          emailSent: emailResult?.success || false,
        },
      }),
    });
  } catch (error) {
    console.error(" Forgot password error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to process request",
    });
  }
};

/**
 * @desc    Reset password
 * @route   POST /api/auth/reset-password
 * @access  Public
 */
export const resetPassword = async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Email, OTP and new password are required",
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters",
      });
    }

    const user = await User.findOne({
      email: email.toLowerCase(),
      resetPasswordToken: otp,
      resetPasswordExpires: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired OTP",
      });
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    // Update password and clear reset tokens
    user.password = hashedPassword;
    user.hasPassword = true;
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    user.failedLoginAttempts = 0;
    user.isLocked = false;
    user.refreshToken = null; // Force re-login on all devices

    await user.save();

    res.status(200).json({
      success: true,
      message:
        "Password reset successfully. Please login with your new password.",
    });
  } catch (error) {
    console.error(" Reset password error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to reset password",
    });
  }
};

/**
 * @desc    Change password (authenticated)
 * @route   POST /api/auth/change-password
 * @access  Private
 */
export const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user._id;

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: !newPassword ? "New password is required" : "Password must be at least 6 characters",
      });
    }

    const user = await User.findById(userId).select("+password");

    // Google/Apple accounts without a password can set one directly: they
    // are already signed in and have no current password to confirm.
    const settingFirstPassword = !user.password;

    if (!settingFirstPassword) {
      if (!currentPassword) {
        return res.status(400).json({
          success: false,
          message: "Current and new passwords are required",
        });
      }
      if (currentPassword === newPassword) {
        return res.status(400).json({
          success: false,
          message: "New password must be different",
        });
      }
      const isMatch = await bcrypt.compare(currentPassword, user.password);
      if (!isMatch) {
        return res.status(401).json({
          success: false,
          message: "Current password is incorrect",
        });
      }
    }

    // Hash and save new password
    user.password = await bcrypt.hash(newPassword, 10);
    user.hasPassword = true;
    if (!settingFirstPassword) user.refreshToken = null; // Force re-login
    await user.save({ validateModifiedOnly: true });

    res.status(200).json({
      success: true,
      message: settingFirstPassword ? "Password set successfully" : "Password changed successfully",
    });
  } catch (error) {
    console.error(" Change password error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to change password",
    });
  }
};

/**
 * @desc    Resend verification code
 * @route   POST /api/auth/resend-verification
 * @access  Public
 */
export const resendVerification = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const user = await User.findOne({ email: email.toLowerCase() });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (user.isVerified) {
      return res.status(400).json({
        success: false,
        message: "User already verified",
      });
    }

    // Generate new email verification code
    const newCode = generateVerificationCode();
    console.log(' Generated new verification code:', newCode);
    
    user.emailVerificationToken = newCode;
    user.emailVerificationExpires = Date.now() + 10 * 60 * 1000;
    await user.save();

    // Send verification email
    const emailResult = await sendVerificationEmail(email, newCode, user.name);

    res.status(200).json({
      success: true,
      message: emailResult?.success
        ? "Verification code resent to your email"
        : "Verification code generated. Check logs (email not configured).",
      ...(process.env.NODE_ENV === "development" && {
        debug: {
          verificationCode: newCode,
          emailSent: emailResult?.success || false,
        },
      }),
    });
  } catch (error) {
    console.error(" Resend verification error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to resend code",
    });
  }
};

/**
 * @desc    Refresh access token
 * @route   POST /api/auth/refresh
 * @access  Public
 */
export const refreshToken = async (req, res) => {
  try {
    const { refreshToken: oldRefreshToken } = req.body;

    if (!oldRefreshToken) {
      return res.status(400).json({
        success: false,
        message: "Refresh token required",
      });
    }

    // Verify refresh token
    let decoded;
    try {
      decoded = jwt.verify(
        oldRefreshToken,
        process.env.JWT_REFRESH_SECRET ||
          process.env.JWT_SECRET ||
          "fallback-secret-key-change-in-production",
      );
    } catch (err) {
      return res.status(401).json({
        success: false,
        message: "Invalid refresh token",
      });
    }

    // Find user
    const user = await User.findOne({
      _id: decoded.userId,
      refreshToken: oldRefreshToken,
    });

    if (!user || !user.isActive) {
      return res.status(401).json({
        success: false,
        message: "Invalid token or account deactivated",
      });
    }

    // Generate new tokens
    const newAccessToken = generateAccessToken({
      userId: user._id,
      role: user.role,
      isVerified: user.isVerified,
    });

    const newRefreshToken = generateRefreshToken({
      userId: user._id,
    });

    user.refreshToken = newRefreshToken;
    await user.save();

    res.status(200).json({
      success: true,
      data: {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
      },
    });
  } catch (error) {
    console.error(" Token refresh error:", error);
    res.status(500).json({
      success: false,
      message: "Token refresh failed",
    });
  }
};

/**
 * @desc    Logout user
 * @route   POST /api/auth/logout
 * @access  Private
 */
export const logout = async (req, res) => {
  try {
    const userId = req.user?._id;

    if (userId) {
      await User.findByIdAndUpdate(userId, { refreshToken: null });
    }

    res.status(200).json({
      success: true,
      message: "Logged out successfully",
    });
  } catch (error) {
    console.error(" Logout error:", error);
    res.status(500).json({
      success: false,
      message: "Logout failed",
    });
  }
};

/**
 * @desc    Get current user
 * @route   GET /api/auth/me
 * @access  Private
 */
export const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .populate("companyId")
      .select(
        "-password -refreshToken -emailVerificationToken -resetPasswordToken",
      );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // For drivers, fetch driver profile
    let driverProfile = null;
    if (user.role === "driver") {
      driverProfile = await Driver.findOne({
        userId: user._id,
        companyId: user.companyId,
      });
    }

    const userObject = user.toObject();

    res.status(200).json({
      success: true,
      data: {
        ...userObject,
        hasPassword: user.hasPassword !== false,
        linkedProviders: ["google", "apple"].filter((p) => user.authProviders?.[p]?.sub),
        needsProfile: !user.phone,
        driverProfile: driverProfile
          ? {
              _id: driverProfile._id,
              licenseNumber: driverProfile.licenseNumber,
              licenseExpiry: driverProfile.licenseExpiry,
              vehicleType: driverProfile.vehicleType,
              vehicleMake: driverProfile.vehicleMake,
              vehicleModel: driverProfile.vehicleModel,
              vehicleYear: driverProfile.vehicleYear,
              vehicleColor: driverProfile.vehicleColor,
              plateNumber: driverProfile.plateNumber,
              approvalStatus: driverProfile.approvalStatus,
              isOnline: driverProfile.isOnline,
              isAvailable: driverProfile.isAvailable,
              canAcceptDeliveries: driverProfile.canAcceptDeliveries,
              currentLocation: driverProfile.currentLocation,
              rating: driverProfile.rating,
              totalRides: driverProfile.totalRides,
              earnings: driverProfile.earnings,
            }
          : null,
      },
    });
  } catch (error) {
    console.error(" Get me error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get user data",
    });
  }
};

/**
 * @desc    Update profile
 * @route   PUT /api/auth/profile
 * @access  Private
 */
export const updateProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { name, phone, avatarUrl } = req.body;

    const updates = {};

    if (name && name.trim().length >= 2) {
      updates.name = name.trim();
    }

    if (phone) {
      // Check if phone is already taken
      const existingUser = await User.findOne({
        phone,
        _id: { $ne: userId },
      });

      if (existingUser) {
        return res.status(409).json({
          success: false,
          message: "Phone number already in use",
        });
      }
      updates.phone = phone;
    }

    if (avatarUrl !== undefined) {
      updates.avatarUrl = avatarUrl;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid fields to update",
      });
    }

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $set: updates },
      { new: true, runValidators: true },
    ).select("-password -refreshToken");

    res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: updatedUser,
    });
  } catch (error) {
    // Bad input is the caller's to fix: say what, instead of a generic 500.
    if (error?.name === "ValidationError") {
      const message = Object.values(error.errors || {})[0]?.message || "Invalid profile details";
      return res.status(400).json({ success: false, message });
    }
    if (error?.code === 11000) {
      return res.status(409).json({ success: false, message: "Phone number already in use" });
    }
    console.error(" Update profile error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update profile",
    });
  }
};

/**
 * @desc    Test endpoint
 * @route   GET /api/auth/test
 * @access  Public
 */
export const testEndpoint = async (req, res) => {
  // Public health check. Don't reveal mail-server settings in production.
  if (process.env.NODE_ENV === "production") {
    return res.status(200).json({ success: true, message: "Auth endpoint is working!", timestamp: new Date().toISOString() });
  }
  res.status(200).json({
    success: true,
    message: "Auth endpoint is working!",
    timestamp: new Date().toISOString(),
    emailConfig: {
      smtp: {
        configured: !!(process.env.EMAIL_HOST && process.env.EMAIL_USER && process.env.EMAIL_PASSWORD),
        host: process.env.EMAIL_HOST || 'Not configured',
      },
      resend: {
        configured: !!process.env.RESEND_API_KEY,
      },
    },
  });
};