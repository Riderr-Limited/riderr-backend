// services/delivery/handover.service.js
// Pickup and drop-off verification for deliveries.
//
// Each delivery gets two 6-digit codes: one for pickup (the sender gives it to
// the rider) and one for drop-off (the recipient gives it). The customer sees
// both, as codes and QR codes, and shares the drop-off one with the recipient.
// The rider scans the QR or types the code to mark the delivery picked up /
// delivered. After MAX_ATTEMPTS wrong codes that step is locked and the
// customer is told; support or an admin can then complete it.
//
// Deliveries with several stops have one delivery code per stop instead
// (stops.service.js); the drop-off step checks the stop the rider is at.
import crypto from "crypto";
import Delivery from "../../models/delivery.models.js";
import { sendNotification } from "../../utils/notification.js";
import { hasStops, currentStop } from "./stops.service.js";

export const MAX_ATTEMPTS = Number(process.env.HANDOVER_MAX_ATTEMPTS || 5);
export const codesRequired = () => process.env.DELIVERY_REQUIRE_CODES !== "false";

const STAGES = { pickup: "P", dropoff: "D" };
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");

/**
 * Fields to set on a new delivery. Merchant API deliveries have no pickup
 * code ({ pickup: false }): the rider collects from the shop without one,
 * and only the drop-off code is checked. { dropoff: false }: several stops,
 * which carry their own codes.
 */
export const newHandoverCodes = ({ pickup = true, dropoff = true } = {}) => ({
  ...(pickup ? { pickup: { code: newCode(), attempts: 0 } } : {}),
  ...(dropoff ? { dropoff: { code: newCode(), attempts: 0 } } : {}),
  pickupCodeRequired: !!pickup,
});

/** What a QR code holds: RIDERR|<deliveryId>|P|<code> (P = pickup, D = drop-off). */
export const qrPayload = (deliveryId, stage, code) => `RIDERR|${deliveryId}|${STAGES[stage]}|${code}`;

/** Accept the 6 digits typed, or the scanned QR text. */
const readCode = (deliveryId, stage, input) => {
  const raw = String(input || "").trim();
  if (/^\d{6}$/.test(raw)) return raw;
  const m = /^RIDERR\|([0-9a-f]{24})\|([PD])\|(\d{6})$/.exec(raw);
  if (m && m[1] === String(deliveryId) && m[2] === STAGES[stage]) return m[3];
  return null;
};

export class HandoverError extends Error {
  constructor(message, statusCode, code, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * Check the code for a stage. Throws HandoverError when it's missing, wrong
 * or locked; returns quietly when it's right (or the delivery has no codes).
 */
export const verifyHandover = async (deliveryId, stage, input, { session } = {}) => {
  if (!codesRequired()) return { skipped: true };
  const d = await Delivery.findById(deliveryId).select(`+handover.${stage}.code +stops.code`).lean();
  // Where this step's code lives: on the current stop, or on the delivery.
  const stop = stage === "dropoff" && hasStops(d) ? currentStop(d) : null;
  const h = stop || d?.handover?.[stage];
  const where = stop ? { _id: deliveryId, "stops._id": stop._id } : { _id: deliveryId };
  const at = stop ? "stops.$" : `handover.${stage}`;
  if (!h?.code) return { skipped: true }; // older deliveries have no codes
  if (h.verifiedAt) return { alreadyVerified: true };
  if (h.lockedAt) {
    throw new HandoverError("Too many wrong codes. Contact Riderr support to finish this step.", 423, "CODE_LOCKED");
  }
  const what = stage === "pickup" ? "the sender's pickup code" : "the recipient's delivery code";
  if (input === undefined || input === null || input === "") {
    throw new HandoverError(`Scan or enter ${what}.`, 400, "CODE_REQUIRED");
  }
  const given = readCode(deliveryId, stage, input);
  const ok = given && given.length === h.code.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(h.code));
  if (ok) {
    // Inside the caller's transaction (if any), so it doesn't clash with the status update.
    await Delivery.updateOne(where, { $set: { [`${at}.verifiedAt`]: new Date() } }, { session });
    return { verified: true };
  }
  // Another recipient's code: not a wrong guess, the rider is on the wrong stop.
  const other = stop && given && d.stops.find((s) => s.status === "pending" && s.code === given);
  if (other) {
    throw new HandoverError(`That code is for stop ${other.order}${other.name ? ` (${other.name})` : ""}. Switch to that stop first.`, 409, "CODE_FOR_OTHER_STOP");
  }
  // Count the miss atomically, and lock at the limit.
  const after = await Delivery.findOneAndUpdate(
    where,
    { $inc: { [`${at}.attempts`]: 1 } },
    { new: true, projection: { handover: 1, stops: 1, customerId: 1, referenceId: 1 } }
  ).lean();
  const attempts = (stop ? after.stops.find((s) => String(s._id) === String(stop._id)) : after.handover[stage]).attempts;
  if (attempts >= MAX_ATTEMPTS) {
    await Delivery.updateOne(where, { $set: { [`${at}.lockedAt`]: new Date() } });
    throw new HandoverError("Too many wrong codes. Contact Riderr support to finish this step.", 423, "CODE_LOCKED", {
      locked: { customerId: after.customerId, referenceId: after.referenceId, stage },
    });
  }
  throw new HandoverError(`That code is wrong. ${MAX_ATTEMPTS - attempts} tries left.`, 400, "CODE_INVALID", { attemptsLeft: MAX_ATTEMPTS - attempts });
};

/** For the customer: both codes and their QR text (several stops: one code per stop). */
export const getHandoverCodes = async (deliveryId) => {
  const d = await Delivery.findById(deliveryId).select("+handover.pickup.code +handover.dropoff.code +stops.code").lean();
  const several = hasStops(d);
  if (!several && !d?.handover?.pickup?.code && !d?.handover?.dropoff?.code) return null;
  const codeView = (stage, h) => h?.code ? ({
    code: h.code,
    qr: qrPayload(d._id, stage, h.code),
    // A stop closed by support was never scanned, but its code is finished with too.
    verified: !!h.verifiedAt || h.status === "delivered",
    verifiedAt: h.verifiedAt || h.deliveredAt || null,
    locked: !!h.lockedAt && h.status !== "delivered",
  }) : null;
  const stops = several ? [...d.stops].sort((a, b) => a.order - b.order) : [];
  // Several stops: `dropoff` is the current (or, when finished, the last) one.
  const view = (stage) => codeView(stage, stage === "dropoff" && several ? currentStop(d) || stops[stops.length - 1] : d.handover?.[stage]);
  return {
    deliveryId: d._id,
    referenceId: d.referenceId,
    pickupCodeRequired: !!view("pickup"),
    pickup: view("pickup") ? { ...view("pickup"), who: "Give this to the rider when they collect the item" } : null,
    dropoff: view("dropoff") ? { ...view("dropoff"), who: "The recipient gives this to the rider when the item arrives" } : null,
    ...(several
      ? { stops: stops.map((s) => ({ stopId: s._id, order: s.order, name: s.name, phone: s.phone, address: s.address, itemDescription: s.itemDescription, ...codeView("dropoff", s) })) }
      : {}),
  };
};

/** Send a HandoverError to the rider; tell the customer if a step got locked. */
export const handoverErrorResponse = async (res, e) => {
  if (!(e instanceof HandoverError)) throw e;
  if (e.locked) {
    await sendNotification({
      userId: e.locked.customerId,
      type: "delivery",
      title: "Delivery code locked",
      message: `Too many wrong ${e.locked.stage === "pickup" ? "pickup" : "drop-off"} codes were entered for delivery ${e.locked.referenceId}. Contact Riderr support if this wasn't expected.`,
      data: { type: "handover_locked", stage: e.locked.stage },
    }).catch(() => {});
  }
  return res.status(e.statusCode).json({ success: false, code: e.code, message: e.message, ...(e.attemptsLeft !== undefined ? { attemptsLeft: e.attemptsLeft } : {}) });
};
