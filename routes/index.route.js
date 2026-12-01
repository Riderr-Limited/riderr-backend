 // routes/index.route.js
import express from "express";
import authRoutes from "./auth.routes.js";
import userRoutes from "./user.routes.js";
import deliveryRoutes from "./delivery.routes.js";
import rideRoutes from "./ride.routes.js";
import driverRoutes from "./driver.routes.js";
import companyRoutes from "./company.routes.js";
import paymentRoutes from "./payment.routes.js";
import notificationRoutes from "./notification.routes.js";
import chatRoutes from "./chat.routes.js";
import voiceCallRoutes from "./voiceCall.routes.js";
import supportTicketRoutes from "./supportTicket.routes.js";
import adminChatRoutes from "./adminChat.routes.js";
import contactRoutes from "./contact.routes.js";
import adminRoutes from "./admin.routes.js";
import rescueRoutes from "./rescue.routes.js";
import riderRoutes from "./rider.routes.js";
import podRoutes from "./pod.routes.js";
import errandRoutes from "./errand.routes.js";
import companyDashboardRoutes from "./companyDashboard.routes.js";
import { riderKycRouter, guarantorRouter, adminKycRouter } from "./kyc.routes.js";
import { authenticate } from "../middlewares/auth.middleware.js";
import { getActiveCompanies } from "../controllers/company.controller.js";
import { validateObjectIds } from "../middlewares/validateObjectIds.js";
import documentsRoutes from "./documents.routes.js";

const router = express.Router();
validateObjectIds(router);

/**
 * @route   GET /api/health
 * @desc    Health check endpoint
 * @access  Public
 */
router.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "API is healthy and running",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
  });
});

/**
 * @route   GET /api
 * @desc    API information
 * @access  Public
 */
router.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Delivery & Ride Service API",
    version: "1.0.0",
    endpoints: {
      // ... your endpoints documentation
    },
    documentation: "https://api-docs.example.com",
  });
});

// ============ MOUNT ALL ROUTES HERE ============
// Mount route modules BEFORE the 404 handler

router.use("/auth", authRoutes);
router.use("/users", userRoutes);
router.use("/deliveries", deliveryRoutes);
router.use("/rides", rideRoutes);
router.use("/driver", driverRoutes);
router.use("/company", companyRoutes);
router.use("/payments", paymentRoutes);
router.use("/notifications", notificationRoutes);
router.use("/chat", chatRoutes);
router.use("/voice-call", voiceCallRoutes);
router.use("/v1/support", supportTicketRoutes);
router.use("/rescue", rescueRoutes);
router.use("/rider", riderRoutes);
router.use("/documents", documentsRoutes); // rider document files (private)

// Public companies list  for customer to pick a company before creating order
router.get("/companies", authenticate, getActiveCompanies);

router.use("/pod", podRoutes);
router.use("/errands", errandRoutes);
router.use("/company-dashboard", companyDashboardRoutes);

// Individual rider KYC (NIN, selfie, guarantors)
router.use("/kyc", riderKycRouter);
router.use("/guarantors", guarantorRouter); // public, token-based

// Admin chat routes (mounted before /admin so it isn't shadowed by
// admin.routes.js). Kept at both paths: /admin-chat is the original path,
// /admin/chat is an alias for the admin dashboard, which was calling this
// path and getting 404s because only /admin-chat existed.
router.use("/admin-chat", adminChatRoutes);
router.use("/admin/chat", adminChatRoutes);

// Admin KYC review (before /admin so admin.routes.js doesn't shadow it)
router.use("/admin/kyc", adminKycRouter);

// Admin routes
router.use("/admin", adminRoutes);

// Contact form routes
router.use("/contact", contactRoutes);

// ============ 404 HANDLER (MUST BE LAST) ============
/**
 * @route   ALL *
 * @desc    404 handler for undefined API routes
 * @access  Public
 */
router.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found",
    path: req.originalUrl,
    method: req.method,
    timestamp: new Date().toISOString(),
  });
});

export default router;