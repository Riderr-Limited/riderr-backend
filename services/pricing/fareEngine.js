// services/pricing/fareEngine.js
// Riderr's dynamic fare engine: rate cards by city and vehicle type.
//
//   F = max(minimumFare, roundUp((B + Dr + P + T + S + X) x M, roundTo))
//
// B base fare (covers the first includedKm), Dr distance charge beyond that,
// P pickup difficulty, T traffic allowance, S service charge, X extra stops
// (extraStopCharge for each drop-off after the first), M demand multiplier. The minimum is applied after the multiplier and the rounding, so
// the final fare is never below it.
//
// Both channels use it when the pickup is inside a card's area:
//   - customer app (services/delivery/pricing.service.js): road distance
//   - Merchant API (services/partner/pricing.service.js): straight-line distance
// Outside every card's area, each channel keeps its older pricing.
//
// The backend is the only place fares are worked out; apps show what it returns.
import PricingRateCard from "../../models/pricingRateCard.model.js";
import { MerchantError } from "../partner/common.js";

/** Per drop-off after the first, where a card doesn't set its own. */
export const DEFAULT_EXTRA_STOP_CHARGE = 500;

export const VEHICLE_TYPES = ["bike", "car", "van", "truck"];
const VEHICLE_ALIASES = { motorcycle: "bike", motorbike: "bike", okada: "bike", bike: "bike", car: "car", van: "van", truck: "truck" };

/** The rate cards created the first time pricing runs (initial test values). */
export const DEFAULT_CARDS = [
  {
    city: "kano",
    cityName: "Kano",
    vehicleType: "bike",
    area: { lat: 12.0022, lng: 8.592, radiusKm: 40 },
    baseFare: 800,
    includedKm: 3,
    pricePerKm: 150,
    pickupDifficultyCharge: 50,
    trafficAllowance: 100,
    heavyTrafficAllowance: null,
    heavyTrafficSpeedKmh: 12,
    serviceCharge: 100,
    extraStopCharge: DEFAULT_EXTRA_STOP_CHARGE,
    demandMultiplier: 1,
    minimumFare: 1500,
    roundTo: 50,
    negotiationMinRatio: 0.7,
    negotiationMaxRatio: 2,
  },
];

// Admin-editable fields and their allowed ranges.
const NUMBER_LIMITS = {
  baseFare: [0, 1_000_000],
  includedKm: [0, 500],
  pricePerKm: [0, 100_000],
  pickupDifficultyCharge: [0, 1_000_000],
  trafficAllowance: [0, 1_000_000],
  heavyTrafficSpeedKmh: [1, 100],
  serviceCharge: [0, 1_000_000],
  extraStopCharge: [0, 1_000_000],
  demandMultiplier: [0.5, 5],
  minimumFare: [0, 1_000_000],
  roundTo: [1, 1000],
  negotiationMinRatio: [0.1, 1],
  negotiationMaxRatio: [1, 10],
};

export const normalizeVehicleType = (v) => VEHICLE_ALIASES[String(v || "bike").toLowerCase()] || null;

const round2 = (n) => Math.round(n * 100) / 100;

/** Straight-line distance in km between two { lat, lng }. */
const haversineKm = (a, b) => {
  const R = 6371;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

// ---------------------------------------------------------------------------
// The calculation
// ---------------------------------------------------------------------------

/** "heavy" when the route's average speed is below the card's threshold; else "normal". */
export const trafficLevelFor = (card, { distanceKm, durationMin } = {}) => {
  if (!distanceKm || !durationMin) return "normal";
  const speed = distanceKm / (durationMin / 60);
  return speed < (card.heavyTrafficSpeedKmh || 12) ? "heavy" : "normal";
};

/**
 * The fare for a distance on a card. Pure: no database.
 * Returns the full breakdown, including the calculated fare before rounding
 * and the minimum, and how much each of those added.
 */
export const computeFare = (card, { km, traffic = "normal", extraStops = 0 }) => {
  const distanceKm = Math.max(0, Number(km) || 0);
  const chargeableKm = Math.max(0, distanceKm - (card.includedKm || 0));
  const baseFare = card.baseFare;
  const distanceFare = round2(chargeableKm * card.pricePerKm);
  const pickupDifficultyCharge = card.pickupDifficultyCharge || 0;
  const trafficLevel = traffic === "heavy" ? "heavy" : "normal";
  const trafficAllowance = trafficLevel === "heavy" && card.heavyTrafficAllowance !== null && card.heavyTrafficAllowance !== undefined
    ? card.heavyTrafficAllowance
    : card.trafficAllowance || 0;
  const serviceCharge = card.serviceCharge || 0;
  const extraStopsCharge = extraStops > 0 ? round2(extraStops * (card.extraStopCharge ?? DEFAULT_EXTRA_STOP_CHARGE)) : 0;
  const subtotal = round2(baseFare + distanceFare + pickupDifficultyCharge + trafficAllowance + serviceCharge + extraStopsCharge);
  const demandMultiplier = card.demandMultiplier ?? 1;
  const calculatedFare = round2(subtotal * demandMultiplier);
  const step = card.roundTo || 1;
  const roundedFare = Math.ceil(round2(calculatedFare / step)) * step;
  const minimumFare = card.minimumFare || 0;
  const totalFare = Math.max(roundedFare, minimumFare);
  return {
    method: "rate_card",
    city: card.city,
    vehicleType: card.vehicleType,
    distanceKm: round2(distanceKm),
    includedKm: card.includedKm || 0,
    chargeableKm: round2(chargeableKm),
    baseFare,
    distanceFare,
    pickupDifficultyCharge,
    trafficLevel,
    trafficAllowance,
    serviceCharge,
    ...(extraStops > 0 ? { extraStops, extraStopsCharge } : {}),
    subtotal,
    demandMultiplier,
    calculatedFare,
    roundTo: step,
    roundingAdjustment: round2(roundedFare - calculatedFare),
    minimumFare,
    minimumApplied: roundedFare < minimumFare,
    minimumAdjustment: round2(totalFare - roundedFare),
    totalFare,
    currency: card.currency || "NGN",
  };
};

// ---------------------------------------------------------------------------
// Rate cards
// ---------------------------------------------------------------------------

let cache = { at: 0, cards: null };
let seeded = false;

const seedDefaults = async () => {
  if (seeded) return;
  for (const c of DEFAULT_CARDS) {
    await PricingRateCard.updateOne({ city: c.city, vehicleType: c.vehicleType }, { $setOnInsert: c }, { upsert: true });
  }
  seeded = true;
};

/** Active cards, cached for 30 s. */
export const activeCards = async ({ fresh = false } = {}) => {
  if (!fresh && cache.cards && Date.now() - cache.at < 30_000) return cache.cards;
  await seedDefaults();
  const cards = await PricingRateCard.find({ active: true }).lean();
  cache = { at: Date.now(), cards };
  return cards;
};

const clearCache = () => { cache = { at: 0, cards: null }; };

/**
 * The card for a pickup point and vehicle type: the active card whose area
 * contains the pickup (the nearest centre if several do). null when none does.
 */
export const findRateCard = async (pickup, vehicleType = "bike") => {
  const vt = normalizeVehicleType(vehicleType);
  if (!vt || !pickup || !Number.isFinite(Number(pickup.lat)) || !Number.isFinite(Number(pickup.lng))) return null;
  const point = { lat: Number(pickup.lat), lng: Number(pickup.lng) };
  let best = null;
  for (const c of await activeCards()) {
    if (c.vehicleType !== vt) continue;
    const d = haversineKm(point, c.area);
    if (d <= c.area.radiusKm && (!best || d < best.d)) best = { c, d };
  }
  return best ? best.c : null;
};

export const cardView = (c) => ({
  id: String(c._id),
  city: c.city,
  cityName: c.cityName || c.city,
  vehicleType: c.vehicleType,
  active: !!c.active,
  area: { lat: c.area.lat, lng: c.area.lng, radiusKm: c.area.radiusKm },
  baseFare: c.baseFare,
  includedKm: c.includedKm,
  pricePerKm: c.pricePerKm,
  pickupDifficultyCharge: c.pickupDifficultyCharge,
  trafficAllowance: c.trafficAllowance,
  heavyTrafficAllowance: c.heavyTrafficAllowance ?? null,
  heavyTrafficSpeedKmh: c.heavyTrafficSpeedKmh,
  serviceCharge: c.serviceCharge,
  extraStopCharge: c.extraStopCharge ?? DEFAULT_EXTRA_STOP_CHARGE,
  demandMultiplier: c.demandMultiplier,
  minimumFare: c.minimumFare,
  roundTo: c.roundTo,
  negotiationMinRatio: c.negotiationMinRatio ?? 0.7,
  negotiationMaxRatio: c.negotiationMaxRatio ?? 2,
  currency: c.currency || "NGN",
  updatedAt: c.updatedAt || null,
  updatedBy: c.updatedBy ? String(c.updatedBy) : null,
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

const bad = (message) => new MerchantError(400, "VALIDATION_FAILED", message);

const readNumber = (k, v) => {
  const [min, max] = NUMBER_LIMITS[k];
  const n = Number(v);
  if (v === null || v === "" || typeof v === "boolean" || !Number.isFinite(n) || n < min || n > max) throw bad(`${k} must be a number from ${min} to ${max}`);
  return n;
};

const readArea = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("area must be { lat, lng, radiusKm }");
  const lat = Number(v.lat), lng = Number(v.lng), radiusKm = Number(v.radiusKm);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw bad("area.lat must be a latitude");
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw bad("area.lng must be a longitude");
  if (!Number.isFinite(radiusKm) || radiusKm < 1 || radiusKm > 500) throw bad("area.radiusKm must be from 1 to 500");
  return { lat, lng, radiusKm };
};

/** Validate the editable fields of a body; unknown fields are refused. */
const readCardFields = (body, { creating }) => {
  const set = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (v === undefined) continue;
    if (k in NUMBER_LIMITS) set[k] = readNumber(k, v);
    else if (k === "heavyTrafficAllowance") set[k] = v === null ? null : readNumber("trafficAllowance", v);
    else if (k === "area") set.area = readArea(v);
    else if (k === "active") {
      if (typeof v !== "boolean") throw bad("active must be true or false");
      set.active = v;
    } else if (k === "cityName") {
      if (typeof v !== "string" || !v.trim() || v.length > 60) throw bad("cityName must be 1 to 60 characters");
      set.cityName = v.trim();
    } else if (creating && k === "city") {
      if (typeof v !== "string" || !/^[a-z0-9][a-z0-9 _-]{0,39}$/i.test(v.trim())) throw bad("city must be 1 to 40 letters, digits, spaces, - or _ (e.g. kano)");
      set.city = v.trim().toLowerCase();
    } else if (creating && k === "vehicleType") {
      const vt = normalizeVehicleType(v);
      if (!vt) throw bad(`vehicleType must be one of: ${VEHICLE_TYPES.join(", ")} (motorcycle = bike)`);
      set.vehicleType = vt;
    } else if (k === "city" || k === "vehicleType") {
      throw bad(`${k} can't be changed: create a new rate card instead`);
    } else {
      throw bad(`Unknown rate card field: ${k}`);
    }
  }
  return set;
};

export const listCards = async () => {
  await seedDefaults();
  const cards = await PricingRateCard.find().sort({ city: 1, vehicleType: 1 }).lean();
  return cards.map(cardView);
};

const loadCard = async (cardId) => {
  if (!/^[0-9a-f]{24}$/i.test(String(cardId || ""))) throw new MerchantError(400, "INVALID_ID", "Invalid rate card id");
  const c = await PricingRateCard.findById(cardId).lean();
  if (!c) throw new MerchantError(404, "RATE_CARD_NOT_FOUND", "Rate card not found");
  return c;
};

export const getCard = async (cardId) => cardView(await loadCard(cardId));

export const createCard = async (body, adminUserId) => {
  const set = readCardFields(body, { creating: true });
  for (const k of ["city", "vehicleType", "area", "baseFare", "pricePerKm", "minimumFare"]) {
    if (set[k] === undefined) throw bad(`${k} is required`);
  }
  if (await PricingRateCard.exists({ city: set.city, vehicleType: set.vehicleType })) {
    throw new MerchantError(409, "RATE_CARD_EXISTS", `There is already a ${set.vehicleType} rate card for ${set.city}: change that one instead`);
  }
  const c = await PricingRateCard.create({ cityName: body.cityName || set.city.replace(/^\w/, (x) => x.toUpperCase()), ...set, updatedBy: adminUserId });
  clearCache();
  return cardView(c.toObject());
};

export const updateCard = async (cardId, body, adminUserId) => {
  await loadCard(cardId);
  const set = readCardFields(body, { creating: false });
  if (!Object.keys(set).length) throw bad("Send at least one field to change");
  const c = await PricingRateCard.findByIdAndUpdate(cardId, { $set: { ...set, updatedBy: adminUserId } }, { returnDocument: "after", runValidators: true }).lean();
  clearCache();
  return cardView(c);
};

/** What a delivery would cost on a card now. */
export const previewCard = async (cardId, query = {}) => {
  const c = await loadCard(cardId);
  const km = Number(query.km);
  if (!Number.isFinite(km) || km < 0 || km > 2000) throw bad("km must be a number of kilometres");
  const traffic = query.traffic === undefined ? "normal" : String(query.traffic);
  if (!["normal", "heavy"].includes(traffic)) throw bad("traffic must be normal or heavy");
  const stops = query.stops === undefined ? 1 : Number(query.stops);
  if (!Number.isInteger(stops) || stops < 1 || stops > 20) throw bad("stops must be the number of drop-offs (1 or more)");
  return computeFare(c, { km, traffic, extraStops: stops - 1 });
};
