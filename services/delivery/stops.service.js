// services/delivery/stops.service.js
// Deliveries with several drop-offs ("stops"): one pickup, one rider, one
// payment, 2 to MAX_DELIVERY_STOPS (default 5) recipients.
//
// `delivery.stops` holds every drop-off in the customer's order, each with its
// own recipient and delivery code. `delivery.dropoff` (and recipientName /
// recipientPhone) always mirror the stop the rider is heading to now, with
// `dropoff.stopId` saying which one. So everything that only knows about one
// drop-off (tracking, arrival times, rescue, admin, WhatsApp, older apps) keeps
// working. The delivery stays "picked_up" until the last stop is delivered.
//
// Deliveries with one drop-off have no `stops` and work as they always have.
import crypto from "crypto";
import mongoose from "mongoose";

export const maxStops = () => Math.max(2, Number(process.env.MAX_DELIVERY_STOPS || 5));

export class StopsError extends Error {
  constructor(message, { statusCode = 400, code = "INVALID_STOPS", ...extra } = {}) {
    super(message);
    this.statusCode = statusCode;
    this.body = { success: false, code, message, ...extra };
  }
}

const text = (v, max) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");

/**
 * Read `stops` from a request body:
 *   [{ lat, lng, address, recipientName, recipientPhone, itemDescription?, instructions? }]
 * null when the body has none (a normal, single drop-off request).
 */
export const readStops = (raw, { contacts = false } = {}) => {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || !raw.length) throw new StopsError("stops must be a list of drop-off locations");
  if (raw.length > maxStops()) {
    throw new StopsError(`You can add up to ${maxStops()} stops to one delivery`, { code: "TOO_MANY_STOPS", maxStops: maxStops() });
  }
  return raw.map((s, i) => {
    const bad = (message) => new StopsError(`Stop ${i + 1}: ${message}`, { stop: i });
    const lat = parseFloat(s?.lat);
    const lng = parseFloat(s?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (!lat && !lng)) {
      throw bad("choose the drop-off location");
    }
    const stop = {
      lat,
      lng,
      address: text(s.address, 300),
      name: text(s.recipientName, 100),
      phone: text(s.recipientPhone, 30),
      itemDescription: text(s.itemDescription, 200) || undefined,
      instructions: text(s.instructions, 500) || undefined,
    };
    if (contacts && !stop.name) throw bad("recipient name is required");
    if (contacts && !stop.phone) throw bad("recipient phone is required");
    return stop;
  });
};

/** The `stops` of a new delivery, each with its own (different) delivery code. */
export const newStops = (stops) => {
  const codes = new Set();
  while (codes.size < stops.length) codes.add(String(crypto.randomInt(0, 1000000)).padStart(6, "0"));
  const list = [...codes];
  return stops.map((s, i) => ({ _id: new mongoose.Types.ObjectId(), order: i + 1, ...s, status: "pending", code: list[i], attempts: 0 }));
};

const byOrder = (a, b) => a.order - b.order;
export const hasStops = (d) => Array.isArray(d?.stops) && d.stops.length > 1;
export const pendingStops = (d) => (hasStops(d) ? d.stops.filter((s) => s.status === "pending").sort(byOrder) : []);
export const deliveredStops = (d) => (hasStops(d) ? d.stops.filter((s) => s.status === "delivered").sort(byOrder) : []);

/** The stop the rider is heading to: the one `dropoff` mirrors. */
export const currentStop = (d) => {
  const pending = pendingStops(d);
  return pending.find((s) => String(s._id) === String(d.dropoff?.stopId)) || pending[0] || null;
};

/** `dropoff`, `recipientName` and `recipientPhone` for a stop. */
export const dropoffFields = (s) => ({
  dropoff: { stopId: s._id, address: s.address, lat: s.lat, lng: s.lng, name: s.name, phone: s.phone, instructions: s.instructions },
  recipientName: s.name,
  recipientPhone: s.phone,
});

/** Mark the rider's current stop delivered and move `dropoff` on. Doesn't save. */
export const completeCurrentStop = (delivery) => {
  const stop = currentStop(delivery);
  if (!stop) return null;
  stop.status = "delivered";
  stop.deliveredAt = new Date();
  const [next = null] = pendingStops(delivery);
  if (next) delivery.set(dropoffFields(next));
  return { stop, next, delivered: deliveredStops(delivery).length, total: delivery.stops.length };
};

/** Closed another way (admin, company): nothing is left to deliver. */
export const closeStops = (delivery) => {
  for (const s of pendingStops(delivery)) {
    s.status = "delivered";
    s.deliveredAt = delivery.deliveredAt || new Date();
  }
};

/** For riders who haven't taken the job: where it goes, without the recipients' contacts. */
export const stopsPreview = (d) =>
  hasStops(d)
    ? { stops: [...d.stops].sort(byOrder).map((s) => ({ _id: s._id, order: s.order, address: s.address, lat: s.lat, lng: s.lng, status: s.status })) }
    : {};

/** For the customer and the assigned rider. Never the codes. */
export const stopsView = (d) =>
  hasStops(d)
    ? {
        stops: [...d.stops].sort(byOrder).map((s) => ({
          _id: s._id, order: s.order, address: s.address, lat: s.lat, lng: s.lng, name: s.name, phone: s.phone,
          itemDescription: s.itemDescription, instructions: s.instructions, status: s.status, deliveredAt: s.deliveredAt,
        })),
      }
    : {};

/** Timeline entries for the stops delivered so far. */
export const stopEvents = (d) =>
  deliveredStops(d)
    .map((s) => ({ event: "stop_delivered", time: s.deliveredAt, description: `Stop ${s.order} of ${d.stops.length} delivered`, stopId: s._id }));

const straightKm = (a, b) => {
  const rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
};

/**
 * A clearly shorter order for the stops (at least 10% by straight line), as
 * positions in `stops`; null when the customer's order is fine. At most 5
 * stops by default, so every order can be tried.
 */
export const shorterOrder = (pickup, stops) => {
  const length = (order) => order.reduce((sum, i, n) => sum + straightKm(n ? stops[order[n - 1]] : pickup, stops[i]), 0);
  const given = stops.map((_, i) => i);
  if (stops.length < 2 || stops.length > 7) return null;
  let best = { order: given, km: length(given) };
  const limit = best.km * 0.9;
  const walk = (order, left) => {
    if (!left.length) {
      const km = length(order);
      if (km < best.km) best = { order, km };
      return;
    }
    for (const i of left) walk([...order, i], left.filter((x) => x !== i));
  };
  walk([], given);
  return best.km < limit ? best.order : null;
};
