// jobs/partnerEvents.js
// Merchant API background work:
//   - every 5 s: bring every open live merchant order up to date (webhook
//     events, finishing delivered orders, the merchant's balance);
//   - every 5 s: send due webhooks, with retries;
//   - every 30 s: confirm merchants' online payments the webhook missed;
//   - hourly: postpaid invoices at the end of each period, overdue reminders;
//   - a change stream, so updates normally go out within a second.
// All of it is safe on several servers. See services/partner/events.service.js.
import cron from "../utils/jobLeader.js"; // node-cron, but runs only on the leader server
import Partner from "../models/partner.model.js";
import { syncOpenPartnerDeliveries, watchPartnerDeliveries } from "../services/partner/events.service.js";
import { processWebhookQueue } from "../services/partner/webhook.service.js";
import { checkPendingPayments } from "../services/partner/payment.service.js";
import { runInvoicing } from "../services/partner/invoice.service.js";

let syncing = false;
let sending = false;
let checkingPayments = false;
let invoicing = false;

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

  // Merchants' online payments: confirm any the Flutterwave webhook missed.
  cron.schedule("*/30 * * * * *", async () => {
    if (checkingPayments) return;
    checkingPayments = true;
    try {
      const r = await checkPendingPayments();
      if (r.confirmed) console.log(` Merchant payments: ${r.confirmed} confirmed by the background check`);
    } catch (e) {
      console.error(" Merchant payment check job error:", e.message);
    } finally {
      checkingPayments = false;
    }
  });

  // Postpaid invoices: hourly, so an invoice goes out within an hour of the
  // period ending (00:00 Lagos time), and overdue reminders follow.
  cron.schedule("5 * * * *", async () => {
    if (invoicing) return;
    invoicing = true;
    try {
      const r = await runInvoicing();
      if (r.issued || r.failed) console.log(` Merchant invoices: ${r.issued} issued, ${r.failed} failed`);
    } catch (e) {
      console.error(" Merchant invoicing job error:", e.message);
    } finally {
      invoicing = false;
    }
  });

  if (process.env.MERCHANT_CHANGE_STREAM !== "false") watchPartnerDeliveries();
  console.log(" Merchant API jobs started (order sync + webhooks every 5s)");
};

export default startPartnerEventsJob;
