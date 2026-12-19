// jobs/payoutRetry.js
// Every 5 minutes: retry rider payouts that failed for a reason Riderr can fix
// (empty payout balance, IP whitelist, transfers not enabled...), once their
// retry time comes. See services/payments/payoutIssues.service.js.
import cron from "../utils/jobLeader.js"; // node-cron, but runs only on the leader server
import { retryFailedPayouts } from "../services/payments/payout.service.js";

let running = false;

const startPayoutRetryJob = () => {
  cron.schedule("*/5 * * * *", async () => {
    if (running) return;
    running = true;
    try {
      const r = await retryFailedPayouts();
      if (r.due) console.log(` Payout retries: ${r.due} due, ${r.paid} sent, ${r.failed} still failing`);
    } catch (error) {
      console.error(" Payout retry job error:", error.message);
    } finally {
      running = false;
    }
  });
};

export default startPayoutRetryJob;
