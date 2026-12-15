/**
 * @swagger
 * tags:
 *   name: Pricing Admin
 *   description: Delivery rate cards by city and vehicle type (customer app and Merchant API)
 */
import express from "express";
import { authenticate, adminOnly } from "../middlewares/auth.middleware.js";
import { merchantErrorHandler } from "../services/partner/common.js";
import { listCards, getCard, createCard, updateCard, previewCard, VEHICLE_TYPES } from "../services/pricing/fareEngine.js";

const router = express.Router();
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });

router.use(authenticate, adminOnly);

/**
 * @swagger
 * /admin/pricing/rate-cards:
 *   get:
 *     tags: [Pricing Admin]
 *     summary: All rate cards (the Kano motorcycle card is created on first use)
 *   post:
 *     tags: [Pricing Admin]
 *     summary: Create a rate card for a city and vehicle type
 */
router.get("/rate-cards", async (req, res) => ok(res, { vehicleTypes: VEHICLE_TYPES, rateCards: await listCards() }));
router.post("/rate-cards", async (req, res) => ok(res, await createCard(req.body || {}, req.user._id), 201));

/**
 * @swagger
 * /admin/pricing/rate-cards/{cardId}:
 *   get:
 *     tags: [Pricing Admin]
 *     summary: One rate card
 *   patch:
 *     tags: [Pricing Admin]
 *     summary: Change a rate card's values (only the fields sent)
 */
router.get("/rate-cards/:cardId", async (req, res) => ok(res, await getCard(req.params.cardId)));
router.patch("/rate-cards/:cardId", async (req, res) => ok(res, await updateCard(req.params.cardId, req.body || {}, req.user._id)));

/**
 * @swagger
 * /admin/pricing/rate-cards/{cardId}/preview:
 *   get:
 *     tags: [Pricing Admin]
 *     summary: What a delivery of ?km= would cost on this card (?traffic=normal|heavy)
 */
router.get("/rate-cards/:cardId/preview", async (req, res) => ok(res, await previewCard(req.params.cardId, req.query)));

router.use(merchantErrorHandler);

export default router;
