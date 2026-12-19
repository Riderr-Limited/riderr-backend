// jobs/paymentReconcile.js
// Every 2 minutes: ask Flutterwave about payments that have been pending for
// 1 minute to 24 hours, so a payment is confirmed even if the webhook never
// arrives and the customer has closed the app.
// See services/payments/paymentConfirm.service.js.
import cron from "../utils/jobLeader.js"; // node-cron, but runs only on the leader server
import { reconcilePendingPayments } from "../services/payments/paymentConfirm.service.js";

let running = false;

const startPaymentReconcileJob = () => {
  cron.schedule("*/2 * * * *", async () => {
    if (running) return;
    running = true;
    try {
      const r = await reconcilePendingPayments();
      if (r.paid || r.failed || r.mismatched) {
        console.log(` Payment check: ${r.checked} checked, ${r.paid} confirmed, ${r.failed} failed, ${r.mismatched} wrong amount`);
      }
    } catch (error) {
      console.error(" Payment check job error:", error.message);
    } finally {
      running = false;
    }
  });
};

export default startPaymentReconcileJob;
