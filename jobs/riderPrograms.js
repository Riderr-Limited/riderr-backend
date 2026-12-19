// jobs/riderPrograms.js
// Every minute: record riders' active time and handle schedules (shift
// reminders, auto-offline at shift end, end of breaks).
// Every 5 minutes: award bonuses earned from completed jobs.
// See services/rider/*.js.
import cron from "../utils/jobLeader.js"; // node-cron, but runs only on the leader server
import { syncOnlineSessions } from "../services/rider/onlineTime.service.js";
import { processSchedules } from "../services/rider/schedule.service.js";
import { evaluateIncentives } from "../services/rider/incentives.service.js";

let minuteRunning = false;
let incentivesRunning = false;

const startRiderProgramsJob = () => {
  cron.schedule("* * * * *", async () => {
    if (minuteRunning) return;
    minuteRunning = true;
    try {
      await syncOnlineSessions();
      const s = await processSchedules();
      if (s.reminded || s.wentOffline || s.resumed) {
        console.log(` Rider schedules: ${s.reminded} reminded, ${s.wentOffline} taken offline, ${s.resumed} back from a break`);
      }
    } catch (error) {
      console.error(" Rider programmes job error:", error.message);
    } finally {
      minuteRunning = false;
    }
  });

  cron.schedule("*/5 * * * *", async () => {
    if (incentivesRunning) return;
    incentivesRunning = true;
    try {
      const t = await evaluateIncentives();
      const n = t.challenge + t.peak_pay + t.referral;
      if (n) console.log(` Rider bonuses awarded: ${t.challenge} challenge, ${t.peak_pay} peak pay, ${t.referral} referral`);
    } catch (error) {
      console.error(" Rider incentives job error:", error.message);
    } finally {
      incentivesRunning = false;
    }
  });
};

export default startRiderProgramsJob;
