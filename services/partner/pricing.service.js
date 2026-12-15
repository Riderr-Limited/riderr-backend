// services/partner/pricing.service.js
// How merchant deliveries are priced (Merchant API quotes).
//
//   km  = Haversine (straight-line) distance pickup -> drop-off x distanceMultiplier
//
// When the pickup is inside a city's rate card (services/pricing/fareEngine.js,
// e.g. Kano motorcycles: minimum ₦1,500), the fee comes from that card, as for
// the customer app. Elsewhere:
//
//   fee = max(minimumFare, baseFare + km x pricePerKm + chargeable kg x pricePerKg + item surcharge)
//         rounded up to roundTo
//
// The merchant rates are one document (models/merchantPricing.model.js) that
// admins change; every quote keeps a copy of the rates it used.
import MerchantPricing from "../../models/merchantPricing.model.js";
import { MerchantError } from "./common.js";
import { findRateCard, computeFare, cardView } from "../pricing/fareEngine.js";

export const ITEM_TYPES = ["parcel", "document", "fragile", "electronic", "perishable", "furniture"];
const NUMBER_FIELDS = ["baseFare", "pricePerKm", "minimumFare", "pricePerKg", "freeWeightKg", "distanceMultiplier", "minDistanceMeters", "maxDistanceKm", "roundTo", "averageSpeedKmh"];
const LIMITS = {
  baseFare: [0, 1_000_000], pricePerKm: [0, 100_000], minimumFare: [0, 1_000_000], pricePerKg: [0, 100_000], freeWeightKg: [0, 1000],
  distanceMultiplier: [1, 3], minDistanceMeters: [0, 10_000], maxDistanceKm: [1, 2000], roundTo: [1, 1000], averageSpeedKmh: [1, 200],
};

/** Straight-line distance in km between two { lat, lng }. */
export const haversineKm = (a, b) => {
  const R = 6371;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

let cache = { at: 0, doc: null };

/** The current rates (created with the defaults the first time). Cached for 30 s. */
export const getRates = async ({ fresh = false } = {}) => {
  if (!fresh && cache.doc && Date.now() - cache.at < 30_000) return cache.doc;
  const doc = await MerchantPricing.findOneAndUpdate(
    { key: "default" },
    { $setOnInsert: { key: "default" } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  ).lean();
  cache = { at: Date.now(), doc };
  return doc;
};

export const ratesView = (r) => ({
  method: "haversine",
  baseFare: r.baseFare,
  pricePerKm: r.pricePerKm,
  minimumFare: r.minimumFare,
  pricePerKg: r.pricePerKg,
  freeWeightKg: r.freeWeightKg,
  itemSurcharges: Object.fromEntries(ITEM_TYPES.map((t) => [t, r.itemSurcharges?.[t] ?? 0])),
  distanceMultiplier: r.distanceMultiplier,
  minDistanceMeters: r.minDistanceMeters,
  maxDistanceKm: r.maxDistanceKm,
  roundTo: r.roundTo,
  averageSpeedKmh: r.averageSpeedKmh,
  updatedAt: r.updatedAt || null,
  updatedBy: r.updatedBy ? String(r.updatedBy) : null,
});

/** Admin: change some rates. Unknown fields are refused, so typos don't pass silently. */
export const updateRates = async (body = {}, adminUserId) => {
  const set = {};
  for (const [k, v] of Object.entries(body)) {
    if (NUMBER_FIELDS.includes(k)) {
      const n = Number(v);
      const [min, max] = LIMITS[k];
      if (v === null || v === "" || !Number.isFinite(n) || n < min || n > max) throw new MerchantError(400, "VALIDATION_FAILED", `${k} must be a number from ${min} to ${max}`);
      set[k] = n;
    } else if (k === "itemSurcharges") {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new MerchantError(400, "VALIDATION_FAILED", "itemSurcharges must be an object, e.g. { \"fragile\": 100 }");
      for (const [t, amount] of Object.entries(v)) {
        if (!ITEM_TYPES.includes(t)) throw new MerchantError(400, "VALIDATION_FAILED", `itemSurcharges.${t}: item type must be one of ${ITEM_TYPES.join(", ")}`);
        const n = Number(amount);
        if (amount === null || amount === "" || !Number.isFinite(n) || n < 0 || n > 1_000_000) throw new MerchantError(400, "VALIDATION_FAILED", `itemSurcharges.${t} must be a number from 0 to 1000000`);
        set[`itemSurcharges.${t}`] = n;
      }
    } else {
      throw new MerchantError(400, "VALIDATION_FAILED", `Unknown pricing field: ${k}. Allowed: ${[...NUMBER_FIELDS, "itemSurcharges"].join(", ")}`);
    }
  }
  if (!Object.keys(set).length) throw new MerchantError(400, "VALIDATION_FAILED", "Send at least one rate to change");
  await getRates({ fresh: true }); // make sure the document exists
  const doc = await MerchantPricing.findOneAndUpdate({ key: "default" }, { $set: { ...set, updatedBy: adminUserId } }, { returnDocument: "after", runValidators: true }).lean();
  cache = { at: Date.now(), doc };
  return ratesView(doc);
};

/** The fee for a distance with the given rates (no location checks). */
export const feeFor = (rates, { km, weightKg = 1, itemType = "parcel" }) => {
  const chargeableKg = Math.max(0, Number(weightKg) - (rates.freeWeightKg || 0));
  const baseFare = rates.baseFare;
  const distanceFare = Math.round(km * rates.pricePerKm * 100) / 100;
  const weightFare = Math.round(chargeableKg * rates.pricePerKg * 100) / 100;
  const itemSurcharge = rates.itemSurcharges?.[itemType] ?? 0;
  const subtotal = baseFare + distanceFare + weightFare + itemSurcharge;
  const minimumApplied = subtotal < rates.minimumFare;
  const step = rates.roundTo || 1;
  const totalFare = Math.ceil(Math.max(subtotal, rates.minimumFare) / step) * step;
  return { baseFare, distanceFare, weightFare, itemSurcharge, minimumApplied, totalFare, currency: "NGN" };
};

/**
 * Price a merchant delivery between two { lat, lng } points.
 * Returns { fare, distanceKm, straightLineKm, durationMin, rates }.
 */
export const priceMerchantDelivery = async ({ pickup, dropoff, itemType = "parcel", itemWeight = 1 }) => {
  const rates = await getRates();
  const straight = haversineKm(pickup, dropoff);
  const apartMeters = Math.round(straight * 1000);
  if (apartMeters < rates.minDistanceMeters) {
    throw new MerchantError(400, "LOCATIONS_TOO_CLOSE", apartMeters === 0
      ? "Pickup and drop-off are the same place. Choose the drop-off location."
      : `Pickup and drop-off are only ${apartMeters} m apart (minimum ${rates.minDistanceMeters} m)`, { distanceMeters: apartMeters });
  }
  const km = Math.round(straight * rates.distanceMultiplier * 100) / 100;
  if (km > rates.maxDistanceKm) {
    throw new MerchantError(400, "DISTANCE_TOO_LONG", `Delivery distance is ${km} km; the maximum is ${rates.maxDistanceKm} km`, { distanceKm: km, maxDistanceKm: rates.maxDistanceKm });
  }
  const durationMin = Math.max(1, Math.ceil((km / rates.averageSpeedKmh) * 60));
  const common = { distanceKm: km, straightLineKm: Math.round(straight * 100) / 100, durationMin };

  // Merchant deliveries go by motorcycle.
  const card = await findRateCard(pickup, "bike");
  if (card) {
    const engine = computeFare(card, { km });
    return {
      ...common,
      fare: { ...engine, weightFare: 0, itemSurcharge: 0, breakdown: engine },
      rates: { ...ratesView(rates), method: "rate_card", rateCard: cardView(card) },
    };
  }
  return { ...common, fare: feeFor(rates, { km, weightKg: itemWeight, itemType }), rates: ratesView(rates) };
};

// ---------------------------------------------------------------------------
// The merchant's own commission (on top of Riderr's fee; the merchant keeps it)
// ---------------------------------------------------------------------------

export const COMMISSION_TYPES = ["none", "fixed", "percent"];

/** Validate { type, value }: fixed = naira per delivery, percent = % of Riderr's fee. */
export const readCommission = (input, field = "commission") => {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new MerchantError(400, "VALIDATION_FAILED", `${field} must be { type, value }`);
  const type = String(input.type || "");
  if (!COMMISSION_TYPES.includes(type)) throw new MerchantError(400, "VALIDATION_FAILED", `${field}.type must be one of: ${COMMISSION_TYPES.join(", ")}`);
  if (type === "none") return { type, value: 0 };
  const value = Number(input.value);
  const max = type === "percent" ? 100 : 1_000_000;
  if (input.value === null || input.value === "" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new MerchantError(400, "VALIDATION_FAILED", type === "percent" ? `${field}.value must be a percentage from 0 to 100` : `${field}.value must be naira from 0 to 1000000`);
  }
  return { type, value: Math.round(value * 100) / 100 };
};

/** The commission in naira for Riderr's fee. */
export const commissionFor = (setting, fee) => {
  const type = setting?.type || "none";
  const value = Number(setting?.value) || 0;
  const amount = type === "fixed" ? value : type === "percent" ? Math.round((fee * value) / 100) : 0;
  return { type, value: type === "none" ? 0 : value, amount };
};
