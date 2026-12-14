// services/partner/common.js
// Shared pieces of the Merchant API: errors, validation helpers and the JSON
// shape of a delivery (the same in test and live mode).
import mongoose from "mongoose";

export class MerchantError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

/** Express error handler for the merchant routers: { success: false, code, message }. */
export const merchantErrorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof MerchantError) {
    return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message, ...err.extra });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, code: "INVALID_JSON", message: "The request body is not valid JSON" });
  }
  if (err?.name === "ValidationError") {
    const first = Object.values(err.errors || {})[0];
    return res.status(400).json({ success: false, code: "VALIDATION_FAILED", message: first?.message || err.message });
  }
  console.error("Merchant API error:", err);
  return res.status(500).json({ success: false, code: "SERVER_ERROR", message: "Something went wrong on Riderr's side. Try again." });
};

export const isObjectId = (v) => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);

export const requireObjectId = (value, name) => {
  if (!isObjectId(String(value || ""))) throw new MerchantError(400, "INVALID_ID", `Invalid ${name}`);
  return new mongoose.Types.ObjectId(String(value));
};

export const NG_PHONE = /^(\+234|234|0)[7-9][0-1]\d{8}$/;
export const cleanPhone = (p) => String(p || "").replace(/[\s\-()]/g, "");

export const requirePhone = (value, field) => {
  const p = cleanPhone(value);
  if (!NG_PHONE.test(p)) throw new MerchantError(400, "VALIDATION_FAILED", `${field} must be a Nigerian phone number, e.g. 08012345678`);
  return p;
};

export const optionalString = (value, field, max = 500) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new MerchantError(400, "VALIDATION_FAILED", `${field} must be a string`);
  const s = value.trim();
  if (s.length > max) throw new MerchantError(400, "VALIDATION_FAILED", `${field} must be at most ${max} characters`);
  return s || null;
};

export const requireString = (value, field, max = 500) => {
  const s = optionalString(value, field, max);
  if (!s) throw new MerchantError(400, "VALIDATION_FAILED", `${field} is required`);
  return s;
};

export const requireCoords = (lat, lng, field) => {
  const la = Number(lat);
  const ln = Number(lng);
  if (lat === undefined || lat === null || lat === "" || lng === undefined || lng === null || lng === "" ||
      !Number.isFinite(la) || !Number.isFinite(ln) || la < -90 || la > 90 || ln < -180 || ln > 180) {
    throw new MerchantError(400, "VALIDATION_FAILED", `${field}.lat and ${field}.lng must be valid coordinates`);
  }
  return { lat: la, lng: ln };
};

export const pageParams = (query, maxLimit = 100) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
};

export const pagination = (total, page, limit) => ({ total, page, limit, pages: Math.ceil(total / limit) });

export const parseMode = (value, fallback = "test") => {
  const mode = value || fallback;
  if (!["test", "live"].includes(mode)) throw new MerchantError(400, "INVALID_MODE", "mode must be test or live");
  return mode;
};

// ---------------------------------------------------------------------------
// Delivery JSON for merchants
// ---------------------------------------------------------------------------

// Riderr's internal statuses, as merchants see them.
export const PUBLIC_STATUS = {
  created: "searching",          // looking for a rider
  assigned: "assigned",          // a rider accepted and is going to the pickup
  picked_up: "picked_up",        // the rider has the item
  rescue_requested: "delayed",   // the rider had a problem on the way; Riderr is handling it
  delivered: "delivered",
  completed: "delivered",
  cancelled: "cancelled",
  failed: "failed",
};

export const publicStatus = (status) => PUBLIC_STATUS[status] || status;

const RIDER_STATUSES = new Set(["assigned", "picked_up", "rescue_requested", "delivered", "completed"]);

const cancelledByOf = (role) => (role === "merchant" ? "merchant" : "riderr");

const place = (p) =>
  p ? { name: p.name || null, address: p.address || null, lat: p.lat ?? null, lng: p.lng ?? null, phone: p.phone || null, instructions: p.instructions || null } : null;

/**
 * The delivery as merchants see it. `riderLocation` ({ lat, lng, updatedAt })
 * is passed in for live deliveries (looked up from the rider), and
 * `codes` ({ pickup, dropoff }) only where the merchant asked for them.
 */
export const deliveryView = (d, mode, { riderLocation = null, codes = null } = {}) => {
  const hasRider = !!d.driverId && RIDER_STATUSES.has(d.status) && !!d.driverDetails?.name;
  const v = d.driverDetails?.vehicle || {};
  return {
    id: String(d._id),
    referenceId: d.referenceId,
    merchantOrderRef: d.partnerOrderRef || null,
    livemode: mode === "live",
    status: publicStatus(d.status),
    fee: { amount: d.fare?.totalFare ?? null, currency: d.fare?.currency || "NGN" },
    merchantCommission: d.partner?.commission ?? 0,
    pickup: place(d.pickup),
    dropoff: place(d.dropoff),
    recipient: { name: d.recipientName || null, phone: d.recipientPhone || null },
    item: {
      type: d.itemDetails?.type || "parcel",
      description: d.itemDetails?.description || null,
      weight: d.itemDetails?.weight ?? null,
      value: d.itemDetails?.value ?? null,
    },
    estimatedDistanceKm: d.estimatedDistanceKm != null ? Math.round(d.estimatedDistanceKm * 10) / 10 : null,
    estimatedDurationMin: d.estimatedDurationMin ?? null,
    rider: hasRider
      ? {
          name: d.driverDetails.name,
          phone: d.driverDetails.phone || null,
          vehicle: { type: v.type || null, plateNumber: v.plateNumber || null, make: v.make || null, model: v.model || null },
          location: riderLocation || (d.driverDetails.currentLocation?.lat ? d.driverDetails.currentLocation : null),
        }
      : null,
    cancellation:
      d.status === "cancelled"
        ? {
            by: cancelledByOf(d.cancelledBy?.role),
            reason: d.cancelledBy?.reason || null,
            fee: d.partner?.cancellationFee ?? 0,
          }
        : null,
    quoteId: d.partner?.quoteId ? String(d.partner.quoteId) : null,
    ...(codes ? { codes } : {}),
    timeline: {
      createdAt: d.createdAt || null,
      assignedAt: hasRider ? d.assignedAt || null : null,
      pickedUpAt: d.pickedUpAt || null,
      deliveredAt: d.deliveredAt || null,
      cancelledAt: d.cancelledAt || null,
    },
    updatedAt: d.updatedAt || null,
  };
};
