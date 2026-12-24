import cron from "../utils/jobLeader.js"; // node-cron, but runs only on the leader server
import Delivery from '../models/delivery.models.js';
import User from '../models/user.models.js';
import { sendNotification } from '../utils/notification.js';
import Payment from '../models/payments.models.js';
import { reconcilePayment } from '../services/payments/paymentConfirm.service.js';

const notifyAdmins = async (title, message, data = {}) => {
  try {
    const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
    await Promise.all(admins.map((admin) =>
      sendNotification({ userId: admin._id, type: "delivery", subType: "alert", title, message, data, priority: "urgent" })
    ));
  } catch (err) {
    console.error("notifyAdmins error:", err.message);
  }
};

/** Cancel unpaid deliveries whose payment window has passed (asks Flutterwave first). */
export const expireUnpaidDeliveries = async () => {
  try {
    const expired = await Delivery.find({
      status: 'created',
      'payment.status': 'pending_payment',
      paymentExpiresAt: { $lte: new Date() },
    }).select('_id customerId referenceId').lean();

    if (expired.length === 0) return 0;

    console.log(` Checking ${expired.length} unpaid delivery(ies) before cancelling...`);

    let cancelled = 0;
    for (const candidate of expired) {
      // The customer may have paid without the webhook arriving: ask
      // Flutterwave before cancelling.
      const pay = await Payment.findOne({
        deliveryId: candidate._id,
        purpose: { $ne: 'commission' },
        status: { $in: ['pending', 'processing', 'failed'] },
      }).sort({ createdAt: -1 });
      if (pay) {
        const r = await reconcilePayment(pay).catch((e) => {
          console.error(`   Payment check failed for ${candidate.referenceId}:`, e.message);
          return null;
        });
        if (r?.status === 'successful') {
          console.log(`   ${candidate.referenceId} was paid; not cancelling`);
          continue;
        }
      }

      // Only if it is still unpaid (a payment may have just landed).
      const delivery = await Delivery.findOneAndUpdate(
        { _id: candidate._id, status: 'created', 'payment.status': 'pending_payment' },
        {
          $set: {
            status: 'cancelled',
            cancelledAt: new Date(),
            updatedAt: new Date(),
            cancelledBy: { userId: candidate.customerId, role: 'system', reason: 'Payment not completed in time' },
          },
        },
        { new: true }
      );
      if (!delivery) continue;
      cancelled++;

      await sendNotification({
        userId: delivery.customerId,
        title: 'Delivery Cancelled',
        message: 'Your delivery was cancelled because payment was not completed in time. Book again whenever you are ready.',
        data: {
          type: 'delivery_auto_cancelled',
          deliveryId: delivery._id,
          referenceId: delivery.referenceId,
        },
      });

      console.log(`   Cancelled delivery ${delivery.referenceId}`);
    }
    return cancelled;
  } catch (error) {
    console.error(' Auto-expire job error:', error.message);
    return 0;
  }
};

const startAutoExpireJob = () => {

  // ── Job 1: Auto-cancel unpaid deliveries ──────────────────────────────────
  cron.schedule('* * * * *', async () => {
    await expireUnpaidDeliveries();
    // Negotiated bookings: nobody chosen in time, or the chosen rider's payment lapsed.
    try {
      const { expireNegotiations } = await import('../services/delivery/negotiation.service.js');
      await expireNegotiations();
    } catch (e) {
      console.error('Negotiation expiry failed:', e.message);
    }
  });

  // ── Job 2: Re-alert admins every minute for unassigned deliveries ─────────
  cron.schedule('* * * * *', async () => {
    try {
      const oneMinuteAgo = new Date(Date.now() - 60 * 1000);

      // Deliveries that are still unassigned (no driverId) and were created at least 1 min ago
      const unassigned = await Delivery.find({
        status: 'created',
        driverId: null, // matches missing too (re-dispatched deliveries)
        'schedule.hold': { $ne: true }, // scheduled: waiting in the marketplace
        createdAt: { $lte: oneMinuteAgo },
        // Only alert once per minute — skip if already alerted in the last 55 seconds
        $or: [
          { lastAdminAlertAt: { $exists: false } },
          { lastAdminAlertAt: { $lte: new Date(Date.now() - 55 * 1000) } },
        ],
      }).lean();

      if (unassigned.length === 0) return;

      console.log(` ${unassigned.length} unassigned delivery(ies) — alerting admins...`);

      for (const delivery of unassigned) {
        await notifyAdmins(
          "Unassigned Delivery Alert",
          `Delivery #${delivery.referenceId} still has no driver assigned. Customer: ${delivery.customerName}. Pickup: ${delivery.pickup?.address || "N/A"}. Fare: ${delivery.fare?.totalFare?.toLocaleString() || "N/A"}`,
          { type: "unassigned_delivery", deliveryId: delivery._id, referenceId: delivery.referenceId, pickup: delivery.pickup, fare: delivery.fare }
        );

        // Stamp the alert time so we don't spam every second
        await Delivery.findByIdAndUpdate(delivery._id, { lastAdminAlertAt: new Date() });

        console.log(`   Alerted admins for unassigned delivery ${delivery.referenceId}`);
      }
    } catch (error) {
      console.error(' Unassigned delivery alert job error:', error.message);
    }
  });

  console.log(' Auto-expire + unassigned delivery alert jobs started (run every minute)');
};

export default startAutoExpireJob;
