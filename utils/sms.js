// utils/sms.js
// Plain text messages through Twilio (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
// TWILIO_PHONE_NUMBER). Never throws: returns { sent, skipped?, error? }.
import twilio from "twilio";

let client = null;

export const smsConfigured = () =>
  Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER);

/** 08012345678 / 2348012345678 / +2348012345678 -> +2348012345678 */
export const toE164NG = (phone) => {
  const digits = String(phone || "").replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return digits;
  if (digits.startsWith("234")) return `+${digits}`;
  if (digits.startsWith("0")) return `+234${digits.slice(1)}`;
  return digits ? `+${digits}` : null;
};

export const sendSms = async (to, body) => {
  const number = toE164NG(to);
  if (!number) return { sent: false, error: "No phone number" };
  if (!smsConfigured()) {
    // The text can hold a delivery code: only show it outside production.
    const shown = process.env.NODE_ENV === "production" ? "" : `: ${body}`;
    console.warn(`[SMS] Twilio not configured; not sent to ${number.slice(0, 7)}***${shown}`);
    return { sent: false, skipped: true };
  }
  try {
    client = client || twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    const msg = await client.messages.create({ to: number, from: process.env.TWILIO_PHONE_NUMBER, body });
    return { sent: true, sid: msg.sid };
  } catch (e) {
    console.error("[SMS] send failed:", e.message);
    return { sent: false, error: e.message };
  }
};
