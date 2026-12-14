// services/partner/billingPeriods.js
// Postpaid billing periods, in Lagos time (UTC+1, no daylight saving).
// weekly: Monday 00:00 to the next Monday; monthly: the calendar month.
export const LAGOS_OFFSET_MS = 60 * 60 * 1000;
export const DAY = 86400000;

/** The end of the last completed billing period (00:00 Lagos time). */
export const lastPeriodEnd = (period, now = new Date()) => {
  const l = new Date(now.getTime() + LAGOS_OFFSET_MS); // Lagos wall clock in UTC fields
  if (period === "weekly") {
    const sinceMonday = (l.getUTCDay() + 6) % 7;
    return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() - sinceMonday) - LAGOS_OFFSET_MS);
  }
  return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), 1) - LAGOS_OFFSET_MS);
};

/** When the current period ends (its invoice is issued then). */
export const nextPeriodEnd = (period, now = new Date()) => {
  const last = lastPeriodEnd(period, now);
  if (period === "weekly") return new Date(last.getTime() + 7 * DAY);
  const l = new Date(last.getTime() + LAGOS_OFFSET_MS);
  return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth() + 1, 1) - LAGOS_OFFSET_MS);
};
