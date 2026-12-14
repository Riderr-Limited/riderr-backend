/**
 * @swagger
 * tags:
 *   name: Driver
 *   description: Driver profile, status, deliveries & earnings
 */
import express from 'express';
import { getMyScheduledDeliveries, getScheduledSummary } from '../controllers/delivery.controller.js';
import multer from 'multer';
import { UPLOAD_FIELDS as DOC_UPLOAD_FIELDS, MAX_BYTES as DOC_MAX_BYTES } from '../services/rider/documents.service.js';
import {
  getDriverProfile,
  updateDriverProfile,
  uploadDriverDocuments,
  updateDriverLocation,
  toggleDriverOnlineStatus,
  updateDriverAvailability,
  getCurrentDelivery,
  getDriverEarnings,
  getDriverEarningsHistory,
  getMyDocuments,
  getMyActiveJobs,
  getDriverStats,
  getDriverDeliveries,
  getDeliveryRequests,
  updateDriverSettings,
  getNearbyDeliveryRequests,
  acceptDelivery,
  startDelivery,
  completeDelivery,
  rejectDelivery,
} from '../controllers/driver.controller.js';

import { protect, authorize } from '../middlewares/auth.middleware.js';
import { getMyBankAccount, setMyBankAccount } from '../controllers/payout.controller.js';
import { getMyCommission, payMyCommission } from '../controllers/finance.controller.js';
import upload, { handleUploadError } from '../middlewares/upload.middleware.js';
import { validateObjectIds } from "../middlewares/validateObjectIds.js";
import {
  getRiderDashboard, updateGoals, getRiderHotspots, getWorkSchedule, updateWorkSchedule, updateWorkZones,
  pauseWork, resumeWork, getRiderIncentives, getRiderRewards, withdrawRiderRewards,
  getEarningsBalance, withdrawEarnings, listEarningsWithdrawals, getRiderReferral, getRiderPerformance,
} from "../controllers/riderPrograms.controller.js";

const router = express.Router();
validateObjectIds(router);

router.use(protect);
router.use(authorize('driver'));

/**
 * @swagger
 * /driver/profile:
 *   get:
 *     tags: [Driver]
 *     summary: Get driver profile
 *     responses:
 *       200:
 *         description: Driver profile
 *   put:
 *     tags: [Driver]
 *     summary: Update driver profile
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               phone: { type: string }
 *               vehicleType: { type: string }
 *     responses:
 *       200:
 *         description: Profile updated
 */
router.get('/profile', getDriverProfile);
router.put('/profile', updateDriverProfile);

/**
 * @swagger
 * /driver/documents:
 *   post:
 *     tags: [Driver]
 *     summary: Upload driver documents
 *     requestBody:
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               document: { type: string, format: binary }
 *               documentType: { type: string }
 *     responses:
 *       200:
 *         description: Documents uploaded
 */
// Files are kept in memory and stored encrypted in the database (not on disk).
const documentUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: DOC_MAX_BYTES, files: 7 } })
  .fields(DOC_UPLOAD_FIELDS.map((name) => ({ name, maxCount: 1 })));
const uploadDocuments = (req, res, next) =>
  documentUpload(req, res, (err) => {
    if (!err) return next();
    const message = err.code === "LIMIT_FILE_SIZE" ? "Each file must be under 8 MB" : err.code === "LIMIT_UNEXPECTED_FILE" ? `Unknown field "${err.field}". Use: ${DOC_UPLOAD_FIELDS.join(", ")}` : err.message;
    res.status(400).json({ success: false, code: "INVALID_FILE", message });
  });
const flattenFiles = (req, res, next) => {
  req.files = req.files && !Array.isArray(req.files) ? Object.values(req.files).flat() : req.files || [];
  next();
};
router.get('/documents', getMyDocuments);
router.post('/documents', uploadDocuments, flattenFiles, uploadDriverDocuments);

/**
 * @swagger
 * /driver/location:
 *   post:
 *     tags: [Driver]
 *     summary: Update driver location
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [lat, lng]
 *             properties:
 *               lat: { type: number }
 *               lng: { type: number }
 *     responses:
 *       200:
 *         description: Location updated
 */
router.post('/location', updateDriverLocation);

/**
 * @swagger
 * /driver/online-status:
 *   post:
 *     tags: [Driver]
 *     summary: Toggle online/offline status
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isOnline: { type: boolean }
 *     responses:
 *       200:
 *         description: Status updated
 */
router.post('/online-status', toggleDriverOnlineStatus);
router.post('/availability', updateDriverAvailability);

/**
 * @swagger
 * /driver/deliveries:
 *   get:
 *     tags: [Driver]
 *     summary: Get driver delivery history
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *     responses:
 *       200:
 *         description: Driver deliveries
 */
router.get('/deliveries', getDriverDeliveries);
router.get('/current-delivery', getCurrentDelivery);
router.get('/requests', getDeliveryRequests);
router.get('/nearby-requests', getNearbyDeliveryRequests);
router.post('/deliveries/accept/:deliveryId', acceptDelivery);
router.post('/deliveries/start/:deliveryId', startDelivery);
router.post('/deliveries/complete/:deliveryId', completeDelivery);
router.post('/deliveries/reject/:deliveryId', rejectDelivery);

/**
 * @swagger
 * /driver/earnings:
 *   get:
 *     tags: [Driver]
 *     summary: Get driver earnings
 *     parameters:
 *       - in: query
 *         name: period
 *         schema: { type: string, enum: [today, week, month, all] }
 *     responses:
 *       200:
 *         description: Earnings data
 */
/**
 * @swagger
 * /driver/earnings/history:
 *   get:
 *     tags: [Driver]
 *     summary: "Each job with fare, commission, earnings and payout status. Query: page, limit, type=delivery|ride, method=cash|app, period or startDate+endDate"
 */
router.get('/earnings/history', getDriverEarningsHistory);
/**
 * @swagger
 * /driver/earnings/balance:
 *   get:
 *     tags: [Driver]
 *     summary: "Job earnings in the rider's Riderr balance, what can be withdrawn now, and why not (blockedReason)"
 * /driver/earnings/withdraw:
 *   post:
 *     tags: [Driver]
 *     summary: "Send the whole earnings balance to the rider's bank account (individual riders). Errors: BANK_ACCOUNT_REQUIRED, BELOW_MINIMUM, WITHDRAWAL_IN_PROGRESS, WITHDRAWAL_FAILED, INDIVIDUAL_ONLY"
 * /driver/earnings/withdrawals:
 *   get:
 *     tags: [Driver]
 *     summary: "The rider's earnings withdrawals, newest first. Query page, limit"
 */
router.get('/earnings/balance', getEarningsBalance);
router.post('/earnings/withdraw', withdrawEarnings);
router.get('/earnings/withdrawals', listEarningsWithdrawals);
router.get('/earnings', getDriverEarnings);
router.get('/stats', getDriverStats);
router.put('/settings', updateDriverSettings);

// Payout bank account (individual riders are paid here for card/transfer jobs)
router.get('/bank-account', getMyBankAccount);
router.put('/bank-account', setMyBankAccount);
router.get('/commission', getMyCommission);
router.post('/commission/pay', payMyCommission);

// ---------------------------------------------------------------------------
// Rider programmes (RIDERR_APP_API.md)
// ---------------------------------------------------------------------------
/**
 * @swagger
 * /driver/dashboard:
 *   get:
 *     tags: [Driver]
 *     summary: "Earnings dashboard: today/week/month, per job and per active hour, bonuses, goals, pending and withdrawable"
 * /driver/goals:
 *   put:
 *     tags: [Driver]
 *     summary: "Set earnings goals. Body { daily, weekly } in NGN (0 removes)"
 * /driver/hotspots:
 *   get:
 *     tags: [Driver]
 *     summary: "Demand map near the rider. Query lat, lng (default current location), radiusKm (1-25, default 10)"
 * /driver/schedule:
 *   get:
 *     tags: [Driver]
 *     summary: "Work schedule, zones, pause status, goals"
 *   put:
 *     tags: [Driver]
 *     summary: "Body { schedule: [{ day, start, end }], shiftReminders, autoOfflineAtShiftEnd }"
 * /driver/zones:
 *   put:
 *     tags: [Driver]
 *     summary: "Body { preferredZones: [{ name, lat, lng, radiusKm }], onlyPreferredZones }"
 * /driver/pause:
 *   post:
 *     tags: [Driver]
 *     summary: "Stop new offers for a while. Body { minutes (5-480), reason? }"
 * /driver/resume:
 *   post:
 *     tags: [Driver]
 *     summary: "End a pause"
 * /driver/incentives:
 *   get:
 *     tags: [Driver]
 *     summary: "Active and upcoming challenges, peak pay and referral programmes with the rider's progress"
 * /driver/rewards:
 *   get:
 *     tags: [Driver]
 *     summary: "Bonuses earned, balance, withdrawable amount and recent withdrawals. Query page, limit, status"
 * /driver/rewards/withdraw:
 *   post:
 *     tags: [Driver]
 *     summary: "Send the bonus balance to the rider's bank account (individual riders)"
 * /driver/referral:
 *   get:
 *     tags: [Driver]
 *     summary: "The rider's referral code and referral earnings (individual riders)"
 * /driver/performance:
 *   get:
 *     tags: [Driver]
 *     summary: "Ratings, acceptance, completion, on-time and cancellation rates, history. Query period or startDate+endDate"
 */
router.get('/dashboard', getRiderDashboard);
router.put('/goals', updateGoals);
router.get('/hotspots', getRiderHotspots);
router.get('/schedule', getWorkSchedule);
router.put('/schedule', updateWorkSchedule);
router.put('/zones', updateWorkZones);
router.post('/pause', pauseWork);
router.post('/resume', resumeWork);
router.get('/incentives', getRiderIncentives);
router.get('/rewards', getRiderRewards);
router.post('/rewards/withdraw', withdrawRiderRewards);
router.get('/referral', getRiderReferral);
router.get('/performance', getRiderPerformance);
router.get('/active-jobs', getMyActiveJobs);
router.get('/scheduled', getMyScheduledDeliveries);
// { openCount, mineCount, nextBooked }: drives the "Scheduled" badge in the app.
router.get('/scheduled/summary', getScheduledSummary);

export default router;
