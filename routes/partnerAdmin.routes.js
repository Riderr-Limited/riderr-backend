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
  getInvoices,
  getInvoiceById,
  getPartnerInvoices,
  postPartnerInvoice,
  getPricing,
  patchPricing,
  getPricingPreview,
  getPartnerPayments,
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
router.get("/pricing", getPricing);
router.patch("/pricing", patchPricing);
router.get("/pricing/preview", getPricingPreview);
router.get("/invoices", getInvoices);
router.get("/invoices/:invoiceId", getInvoiceById);
router.get("/:partnerId", getPartner);
router.patch("/:partnerId/approve", approvePartner);
router.patch("/:partnerId/reject", rejectPartner);
router.patch("/:partnerId/suspend", suspendPartner);
router.patch("/:partnerId/activate", activatePartner);
router.patch("/:partnerId/credit-limit", setCreditLimit);
router.patch("/:partnerId/billing", setBilling);
router.get("/:partnerId/invoices", getPartnerInvoices);
router.post("/:partnerId/invoices", postPartnerInvoice);
router.get("/:partnerId/payments", getPartnerPayments);
router.get("/:partnerId/ledger", getPartnerLedger);
router.post("/:partnerId/settlements", addSettlement);
router.post("/:partnerId/adjustments", addAdjustment);
router.get("/:partnerId/webhook-events", getPartnerWebhookEvents);

router.use(merchantErrorHandler);

export default router;
