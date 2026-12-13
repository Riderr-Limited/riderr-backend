// routes/auth.routes.js (with validation)
import express from "express";
import {
  signUp,
  signUpCompanyDriver,
  signUpIndividualDriver,
  signIn,
  verifyEmail,
  forgotPassword,
  resetPassword,
  changePassword,
  resendVerification,
  refreshToken,
  logout,
  getMe,
  updateProfile,
  testEndpoint,
  checkVerificationStatus
} from "../controllers/auth.controller.js";
import { protect, authorize } from "../middlewares/auth.middleware.js";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { googleAuth, appleAuth, completeProfile } from "../controllers/socialAuth.controller.js";
import {
  validateSignup,
  validateLogin,
  validateVerifyEmail,
  validateForgotPassword,
  validateResetPassword,
  validateChangePassword,
  validateResendVerification,
  validateRefreshToken,
  validateSignUpCompanyDriver
} from "../middlewares/validation.middleware.js";
import { validateObjectIds } from "../middlewares/validateObjectIds.js";

const router = express.Router();
validateObjectIds(router);

// ==================== PUBLIC ROUTES ====================

/**
 * @swagger
 * tags:
 *   name: Auth
 *   description: Authentication endpoints
 */

/**
 * @swagger
 * /auth/signup:
 *   post:
 *     tags: [Auth]
 *     summary: Register a new user
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, phone, password, role]
 *             properties:
 *               name: { type: string, example: John Doe }
 *               email: { type: string, example: john@example.com }
 *               phone: { type: string, example: "08012345678" }
 *               password: { type: string, example: secret123 }
 *               role: { type: string, enum: [customer, company_admin], example: customer }
 *     responses:
 *       201:
 *         description: User registered successfully
 *       400:
 *         description: Validation error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
router.post("/signup", validateSignup, signUp);

/**
 * @swagger
 * /auth/signup-individual-driver:
 *   post:
 *     tags: [Auth]
 *     summary: Sign up as an individual rider (no company). Must pass KYC before going online.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, phone, password, vehicleType, plateNumber, vehicleColor]
 *             properties:
 *               name: { type: string, description: "Full name exactly as on NIN" }
 *               email: { type: string }
 *               phone: { type: string, example: "08012345678" }
 *               password: { type: string, minLength: 8 }
 *               vehicleType: { type: string, enum: [bike, car, van, truck] }
 *               plateNumber: { type: string }
 *               vehicleColor: { type: string }
 *     responses:
 *       201:
 *         description: Account created
 */
router.post("/signup-individual-driver", signUpIndividualDriver);

/**
 * @swagger
 * /auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Login
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email: { type: string, example: john@example.com }
 *               password: { type: string, example: secret123 }
 *     responses:
 *       200:
 *         description: Login successful, returns JWT tokens
 *       401:
 *         description: Invalid credentials
 */
router.post("/login", validateLogin, signIn);

/**
 * @swagger
 * /auth/verify-email:
 *   post:
 *     tags: [Auth]
 *     summary: Verify email with OTP
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, otp]
 *             properties:
 *               email: { type: string }
 *               otp: { type: string }
 *     responses:
 *       200:
 *         description: Email verified
 */
router.post("/verify-email", validateVerifyEmail, verifyEmail);

/**
 * @swagger
 * /auth/resend-verification:
 *   post:
 *     tags: [Auth]
 *     summary: Resend email verification OTP
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string }
 *     responses:
 *       200:
 *         description: Verification email sent
 */
router.post("/resend-verification", validateResendVerification, resendVerification);

/**
 * @swagger
 * /auth/forgot-password:
 *   post:
 *     tags: [Auth]
 *     summary: Request password reset
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string }
 *     responses:
 *       200:
 *         description: Reset email sent
 */
router.post("/forgot-password", validateForgotPassword, forgotPassword);

/**
 * @swagger
 * /auth/reset-password:
 *   post:
 *     tags: [Auth]
 *     summary: Reset password with token
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, password]
 *             properties:
 *               token: { type: string }
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Password reset successful
 */
router.post("/reset-password", validateResetPassword, resetPassword);

/**
 * @swagger
 * /auth/refresh:
 *   post:
 *     tags: [Auth]
 *     summary: Refresh access token
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [refreshToken]
 *             properties:
 *               refreshToken: { type: string }
 *     responses:
 *       200:
 *         description: New access token returned
 */
router.post("/refresh", validateRefreshToken, refreshToken);

router.get("/test", testEndpoint);
router.get("/check-verification", checkVerificationStatus);

// Verifying a provider token is cheap but each call can create an account.
const socialLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip || "")}`,
  message: { success: false, code: "RATE_LIMITED", message: "Too many sign-in attempts. Please wait a few minutes and try again." },
});

/**
 * @swagger
 * /auth/google:
 *   post:
 *     tags: [Auth]
 *     summary: Continue with Google (sign in, link by email, or sign up)
 *     description: |
 *       Verifies a Google ID token (audience must be one of GOOGLE_CLIENT_IDS).
 *       Signs in the account linked to this Google identity; otherwise links
 *       the account with the same (Google-verified) email; otherwise creates
 *       a customer account. New accounts have no phone yet: when
 *       `data.needsProfile` is true, call POST /auth/complete-profile.
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [idToken]
 *             properties:
 *               idToken: { type: string }
 *               platform: { type: string, enum: [ios, android, web] }
 *     responses:
 *       200: { description: Signed in (data.linked true if the Google identity was just linked) }
 *       201: { description: Account created }
 *       401: { description: "Token invalid or expired (code SOCIAL_TOKEN_INVALID / SOCIAL_TOKEN_EXPIRED)" }
 *       403: { description: "ACCOUNT_DEACTIVATED, ACCOUNT_DELETED, ACCOUNT_LOCKED or ROLE_NOT_ALLOWED" }
 *       409: { description: "EMAIL_NOT_VERIFIED_BY_PROVIDER or PROVIDER_ACCOUNT_MISMATCH" }
 *       503: { description: "PROVIDER_NOT_CONFIGURED" }
 */
router.post("/google", socialLimiter, googleAuth);

/**
 * @swagger
 * /auth/apple:
 *   post:
 *     tags: [Auth]
 *     summary: Continue with Apple (sign in, link by email, or sign up)
 *     description: |
 *       Verifies an Apple identity token (audience must be one of
 *       APPLE_CLIENT_IDS, default the iOS bundle id). `rawNonce` is the
 *       unhashed nonce whose SHA-256 the app passed to Apple. Apple sends the
 *       name only on first authorization, so pass `fullName` when present.
 *       `authorizationCode` lets the server revoke the Apple grant on
 *       account deletion (needs APPLE_TEAM_ID / APPLE_KEY_ID / APPLE_PRIVATE_KEY).
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [identityToken, rawNonce]
 *             properties:
 *               identityToken: { type: string }
 *               rawNonce: { type: string }
 *               authorizationCode: { type: string }
 *               fullName:
 *                 type: object
 *                 properties:
 *                   givenName: { type: string }
 *                   familyName: { type: string }
 *               platform: { type: string, enum: [ios, android, web] }
 *     responses:
 *       200: { description: Signed in }
 *       201: { description: Account created }
 *       400: { description: "SOCIAL_EMAIL_MISSING" }
 *       401: { description: "SOCIAL_TOKEN_INVALID / SOCIAL_TOKEN_EXPIRED" }
 *       403: { description: "ACCOUNT_DEACTIVATED, ACCOUNT_DELETED, ACCOUNT_LOCKED or ROLE_NOT_ALLOWED" }
 *       409: { description: "PROVIDER_ACCOUNT_MISMATCH" }
 */
router.post("/apple", socialLimiter, appleAuth);

// ==================== PROTECTED ROUTES ====================
router.use(protect);

/**
 * @swagger
 * /auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Get current user profile
 *     responses:
 *       200:
 *         description: Current user data
 *       401:
 *         description: Unauthorized
 */
router.get("/me", getMe);

/**
 * @swagger
 * /auth/complete-profile:
 *   post:
 *     tags: [Auth]
 *     summary: Add the phone (and optionally fix the name) after Google/Apple sign-up
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [phone]
 *             properties:
 *               phone: { type: string, example: "08012345678" }
 *               name: { type: string }
 *     responses:
 *       200: { description: Saved; returns data.user }
 *       400: { description: "INVALID_PHONE, INVALID_NAME or PHONE_REQUIRED" }
 *       409: { description: "PHONE_IN_USE" }
 */
router.post("/complete-profile", completeProfile);

/**
 * @swagger
 * /auth/profile:
 *   put:
 *     tags: [Auth]
 *     summary: Update profile
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               phone: { type: string }
 *               avatarUrl: { type: string }
 *     responses:
 *       200:
 *         description: Profile updated
 */
router.put("/profile", updateProfile);

/**
 * @swagger
 * /auth/change-password:
 *   post:
 *     tags: [Auth]
 *     summary: Change password
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword, newPassword]
 *             properties:
 *               currentPassword: { type: string }
 *               newPassword: { type: string }
 *     responses:
 *       200:
 *         description: Password changed
 */
router.post("/change-password", validateChangePassword, changePassword);

/**
 * @swagger
 * /auth/logout:
 *   post:
 *     tags: [Auth]
 *     summary: Logout
 *     responses:
 *       200:
 *         description: Logged out
 */
router.post("/logout", logout);

/**
 * @swagger
 * /auth/signup-company-driver:
 *   post:
 *     tags: [Auth]
 *     summary: Register a driver under a company (company_admin only)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, phone, password]
 *             properties:
 *               name: { type: string }
 *               email: { type: string }
 *               phone: { type: string }
 *               password: { type: string }
 *     responses:
 *       201:
 *         description: Driver registered
 *       403:
 *         description: Forbidden
 */
router.post("/signup-company-driver",
  authorize('company_admin'),
  validateSignUpCompanyDriver,
  signUpCompanyDriver
);

export default router;