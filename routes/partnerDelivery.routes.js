/**
 * @swagger
 * tags:
 *   name: Merchant API
 *   description: >
 *     For merchants' servers (online shops, marketplaces). Authenticate with
 *     `Authorization: Bearer sk_test_...` or `sk_live_...`. Full guide: MERCHANT_API.md.
 */
import express from "express";
import rateLimit from "express-rate-limit";
import { apiKeyAuth } from "../middlewares/apiKeyAuth.middleware.js";
import {
  getMe,
  listPickupLocations,
  postQuote,
  getQuoteById,
  postDelivery,
  getDeliveries,
  getDelivery,
  getDeliveryCodes,
  postCancel,
  getEvents,
  postSimulate,
} from "../controllers/partnerDelivery.controller.js";
import { validateObjectIds } from "../middlewares/validateObjectIds.js";
import { merchantErrorHandler } from "../services/partner/common.js";

const router = express.Router();
validateObjectIds(router);

router.use(apiKeyAuth);

// Per merchant and mode (not per IP: the caller is the merchant's server).
router.use(
  rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.MERCHANT_API_RATE_LIMIT_PER_MIN) || 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${req.partner._id}:${req.partnerMode}`,
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, code: "RATE_LIMITED", message: "Too many requests. Slow down and retry shortly." },
  })
);

/**
 * @swagger
 * /partner/v1/me:
 *   get:
 *     tags: [Merchant API]
 *     summary: The merchant this key belongs to, its mode and pickup locations
 */
router.get("/me", getMe);
router.get("/pickup-locations", listPickupLocations);

/**
 * @swagger
 * /partner/v1/quotes:
 *   post:
 *     tags: [Merchant API]
 *     summary: Delivery fee for a drop-off address, to show at checkout (valid 24 hours)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [dropoff]
 *             properties:
 *               pickupLocationId: { type: string }
 *               dropoff:
 *                 type: object
 *                 properties:
 *                   address: { type: string }
 *                   lat: { type: number }
 *                   lng: { type: number }
 *               item:
 *                 type: object
 *                 properties:
 *                   type: { type: string, example: parcel }
 *                   weight: { type: number, example: 1 }
 */
router.post("/quotes", postQuote);
router.get("/quotes/:quoteId", getQuoteById);

/**
 * @swagger
 * /partner/v1/deliveries:
 *   post:
 *     tags: [Merchant API]
 *     summary: Send a paid order for delivery (needs an Idempotency-Key header)
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [quoteId, recipient]
 *             properties:
 *               quoteId: { type: string }
 *               merchantOrderRef: { type: string }
 *               recipient:
 *                 type: object
 *                 properties:
 *                   name: { type: string }
 *                   phone: { type: string }
 *               item:
 *                 type: object
 *                 properties:
 *                   description: { type: string }
 *                   value: { type: number }
 *   get:
 *     tags: [Merchant API]
 *     summary: List deliveries (filters status, merchantOrderRef, from, to)
 */
router.post("/deliveries", postDelivery);
router.get("/deliveries", getDeliveries);
router.get("/deliveries/:deliveryId", getDelivery);
router.get("/deliveries/:deliveryId/codes", getDeliveryCodes);
router.post("/deliveries/:deliveryId/cancel", postCancel);

router.get("/events", getEvents);

/**
 * @swagger
 * /partner/v1/test/deliveries/{deliveryId}/simulate:
 *   post:
 *     tags: [Merchant API]
 *     summary: "Test keys only: move a test delivery to the next status (assigned, rider_reassigned, picked_up, delayed, delivered, failed)"
 */
router.post("/test/deliveries/:deliveryId/simulate", postSimulate);

router.use((req, res) => res.status(404).json({ success: false, code: "NOT_FOUND", message: `No Merchant API endpoint ${req.method} ${req.originalUrl}` }));
router.use(merchantErrorHandler);

export default router;
