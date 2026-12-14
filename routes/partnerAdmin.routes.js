/**
 * @swagger
 * tags:
 *   name: Merchant Admin
 *   description: Admin-only management of merchants using the Merchant API (approval, credit limit, balance, settlements)
 */
import express from "express";
import { authenticate, adminOnly } from "../middlewares/auth.middleware.js";
import {
  listPartners,
  getBillingOverview,
  getPartner,
  approvePartner,
  rejectPartner,
  suspendPartner,
  activatePartner,
  setCreditLimit,
  setBilling,
  getSettlements,
  getSettlementsSummary,
  postResolveMany,
  patchSettlement,
  getPartnerLedger,
  addSettlement,
  addAdjustment,
  getPartnerWebhookEvents,
} from "../controllers/partnerAdmin.controller.js";
import { validateObjectIds } from "../middlewares/validateObjectIds.js";
import { merchantErrorHandler } from "../services/partner/common.js";

const router = express.Router();
validateObjectIds(router);

router.use(authenticate, adminOnly);

router.get("/", listPartners);
router.get("/billing/summary", getBillingOverview);
router.get("/settlements", getSettlements);
router.get("/settlements/summary", getSettlementsSummary);
router.post("/settlements/resolve", postResolveMany);
router.patch("/settlements/:settlementId", patchSettlement);
router.get("/:partnerId", getPartner);
router.patch("/:partnerId/approve", approvePartner);
router.patch("/:partnerId/reject", rejectPartner);
router.patch("/:partnerId/suspend", suspendPartner);
router.patch("/:partnerId/activate", activatePartner);
router.patch("/:partnerId/credit-limit", setCreditLimit);
router.patch("/:partnerId/billing", setBilling);
router.get("/:partnerId/ledger", getPartnerLedger);
router.post("/:partnerId/settlements", addSettlement);
router.post("/:partnerId/adjustments", addAdjustment);
router.get("/:partnerId/webhook-events", getPartnerWebhookEvents);

router.use(merchantErrorHandler);

export default router;
