/**
 * @swagger
 * tags:
 *   name: Merchant Portal
 *   description: >
 *     Developer portal for merchants (log in with /auth/login as a "merchant").
 *     Full guide: DEVELOPER_PORTAL_API.md.
 */
import express from "express";
import rateLimit from "express-rate-limit";
import { authenticate, authorize } from "../middlewares/auth.middleware.js";
import { validateObjectIds } from "../middlewares/validateObjectIds.js";
import { merchantErrorHandler } from "../services/partner/common.js";
import {
  signupMerchant, loadMerchant, getAccount, updateAccount, getKeys, rollKey,
  listLocations, addLocation, updateLocation, deleteLocation,
  getWebhooks, setWebhook, rollWebhookSecret, testWebhook, getWebhookEvents, postResendEvent,
  getDeliveries, getDelivery, getDeliveryCodes, postCancelDelivery, postQuote, getBilling, getLedger, postPayment, getPayments, getPaymentStatus, getCommission, putCommission, getMerchantRates, getInvoices, getInvoiceById, getBillingSettings, putBillingSettings,
} from "../controllers/merchantPortal.controller.js";

const router = express.Router();
validateObjectIds(router);

/**
 * @swagger
 * /merchant/signup:
 *   post:
 *     tags: [Merchant Portal]
 *     summary: Create a merchant account (then verify the email and log in)
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [businessName, contactName, email, phone, password]
 *             properties:
 *               businessName: { type: string }
 *               contactName: { type: string }
 *               email: { type: string }
 *               phone: { type: string }
 *               password: { type: string, minLength: 8 }
 *               website: { type: string }
 *               billingMode: { type: string, enum: [prepaid, postpaid], description: "How the business pays Riderr. Default prepaid" }
 *               billingPeriod: { type: string, enum: [weekly, monthly], description: "Postpaid invoice period. Default monthly" }
 */
router.post(
  "/signup",
  // By IP. The app trusts X-Forwarded-For (it runs behind a proxy), so this
  // only slows down casual abuse.
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, validate: { trustProxy: false }, message: { success: false, code: "RATE_LIMITED", message: "Too many sign-up attempts. Try again later." } }),
  signupMerchant
);

router.use(authenticate, authorize("merchant"), loadMerchant);

router.get("/account", getAccount);
router.put("/account", updateAccount);

router.get("/keys", getKeys);
router.post("/keys/:mode/roll", rollKey);

router.get("/pickup-locations", listLocations);
router.post("/pickup-locations", addLocation);
router.put("/pickup-locations/:locationId", updateLocation);
router.delete("/pickup-locations/:locationId", deleteLocation);

router.get("/webhooks", getWebhooks);
router.get("/webhooks/events", getWebhookEvents);
router.post("/webhooks/events/:eventId/resend", postResendEvent);
router.put("/webhooks/:mode", setWebhook);
router.post("/webhooks/:mode/secret", rollWebhookSecret);
router.post("/webhooks/:mode/test", testWebhook);

router.post("/quotes", postQuote);
router.get("/pricing", getMerchantRates);
router.get("/commission", getCommission);
router.put("/commission", putCommission);

router.get("/deliveries", getDeliveries);
router.get("/deliveries/:deliveryId", getDelivery);
router.get("/deliveries/:deliveryId/codes", getDeliveryCodes);
router.post("/deliveries/:deliveryId/cancel", postCancelDelivery);

router.get("/billing", getBilling);
router.get("/billing/settings", getBillingSettings);
router.put("/billing/settings", putBillingSettings);
router.get("/billing/ledger", getLedger);
router.get("/billing/invoices", getInvoices);
router.get("/billing/invoices/:invoiceId", getInvoiceById);
router.post("/billing/payments", postPayment);
router.get("/billing/payments", getPayments);
router.get("/billing/payments/:reference", getPaymentStatus);

router.use((req, res) => res.status(404).json({ success: false, code: "NOT_FOUND", message: `No portal endpoint ${req.method} ${req.originalUrl}` }));
router.use(merchantErrorHandler);

export default router;
