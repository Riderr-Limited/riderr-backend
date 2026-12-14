// jobs/partnerEvents.js
// Merchant API background work:
//   - every 5 s: bring every open live merchant order up to date (webhook
//     events, finishing delivered orders, the merchant's balance);
//   - every 5 s: send due webhooks, with retries;
//   - a change stream, so updates normally go out within a second.
// All of it is safe on several servers. See services/partner/events.service.js.
import cron from "node-cron";
import Partner from "../models/partner.model.js";
import { syncOpenPartnerDeliveries, watchPartnerDeliveries } from "../services/partner/events.service.js";
import { processWebhookQueue } from "../services/partner/webhook.service.js";

let syncing = false;
let sending = false;

const startPartnerEventsJob = () => {
  // The old Partner API's indexes (apiKey, unique contactEmail) would block
  // new merchant accounts: make the collection's indexes match the model.
  Partner.syncIndexes().catch((e) => console.error(" Partner index sync failed:", e.message));

  cron.schedule("*/5 * * * * *", async () => {
    if (syncing) return;
    syncing = true;
    try {
      await syncOpenPartnerDeliveries();
    } catch (e) {
      console.error(" Merchant order sync job error:", e.message);
    } finally {
      syncing = false;
    }
  });

  cron.schedule("*/5 * * * * *", async () => {
    if (sending) return;
    sending = true;
    try {
      const r = await processWebhookQueue();
      if (r.failed) console.warn(` Merchant webhooks: ${r.failed} gave up after retries`);
    } catch (e) {
      console.error(" Merchant webhook job error:", e.message);
    } finally {
      sending = false;
    }
  });

  if (process.env.MERCHANT_CHANGE_STREAM !== "false") watchPartnerDeliveries();
  console.log(" Merchant API jobs started (order sync + webhooks every 5s)");
};

export default startPartnerEventsJob;
