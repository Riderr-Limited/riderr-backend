// services/kyc/plate.service.js
// Plate-number check for new riders' vehicles, on the national register via
// Prembly (services/kyc/index.js getPlateProvider). Prembly returns the make
// and colour, not the owner, so this only helps the admin: it never approves
// or rejects the vehicle on its own.
//
// Result (stored on kyc.vehicle.plate, returned as checks.vehicle.plate):
//   { status, plateNumber, vehicleName, vehicleColor, matches: { make, color },
//     message, checkedAt, providerRef }
// status: verified | mismatch | not_found | unavailable
import Driver from "../../models/riders.models.js";
import { getPlateProvider } from "./index.js";

export class PlateError extends Error {
  constructor(message, statusCode = 400, code) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const MAX_LOOKUPS_PER_DAY = () => Number(process.env.KYC_PLATE_LOOKUPS_PER_DAY || 5);
const DAY_MS = 24 * 60 * 60 * 1000;

/** Uppercase, letters and digits only: "kan-123 ab" or "KAN/123/AB" -> "KAN123AB". Riders type separators as on the plate. */
export const normalizePlate = (plate) => String(plate ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Can be saved on the rider (POST /api/kyc/vehicle): 5-10 letters/digits, at least one letter. Same rule as the app. */
export const isSavablePlate = (normalized) => /^(?=.*[A-Z])[A-Z0-9]{5,10}$/.test(normalized);

// Prembly's pattern: ^[A-Za-z]{2,}[a-zA-Z0-9]{5,}$
const PATTERN = /^[A-Z]{2,}[A-Z0-9]{5,}$/;
export const isValidPlate = (normalized) => PATTERN.test(normalized) && normalized.length <= 10;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Another rider already has this plate (older records may have spaces, dashes or slashes in it). */
export const plateInUse = (normalized, driverId) =>
  Driver.exists({
    _id: { $ne: driverId },
    plateNumber: new RegExp(`^${normalized.split("").map(escapeRegex).join("[\\s\\-/.]*")}$`, "i"),
  });

const clean = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const loose = (given, registered) => {
  const a = clean(given);
  const b = clean(registered);
  if (!a || !b) return null; // nothing to compare
  return a.includes(b) || b.includes(a);
};

/** { make, color }: true / false, or null when there's nothing to compare. */
export const compareVehicle = ({ vehicleName, vehicleColor }, { make, color } = {}) => ({
  make: loose(make, vehicleName),
  color: loose(color, vehicleColor),
});

const MESSAGES = {
  verified: () => "This plate matches the national vehicle register.",
  not_found: () => "We couldn't find this plate number. Check it, or carry on: an admin will confirm it with your vehicle papers.",
  unavailable: () => "We couldn't check the plate right now. You can carry on; an admin will check it.",
  mismatch: (r) => {
    const differs = [r.matches.make === false && "make", r.matches.color === false && "colour"].filter(Boolean).join(" and ");
    const reg = [r.vehicleColor, r.vehicleName].filter(Boolean).join(" ").toLowerCase();
    return `The register shows ${reg ? `a ${reg} vehicle` : "different details"} for this plate. Check the ${differs} you entered.`;
  },
};

/** Status and message from a lookup and what the rider entered. */
export const buildResult = (plateNumber, lookup, given = {}, checkedAt = new Date()) => {
  if (!lookup || lookup.unavailable) {
    return { status: "unavailable", plateNumber, vehicleName: null, vehicleColor: null, matches: { make: null, color: null }, message: MESSAGES.unavailable(), checkedAt, providerRef: null };
  }
  if (!lookup.found) {
    return { status: "not_found", plateNumber, vehicleName: null, vehicleColor: null, matches: { make: null, color: null }, message: MESSAGES.not_found(), checkedAt, providerRef: lookup.providerRef || null };
  }
  const matches = compareVehicle(lookup, given);
  const status = matches.make === false || matches.color === false ? "mismatch" : "verified";
  const r = { status, plateNumber, vehicleName: lookup.vehicleName || null, vehicleColor: lookup.vehicleColor || null, matches, checkedAt, providerRef: lookup.providerRef || null };
  r.message = MESSAGES[status](r);
  return r;
};

/** Plain object of the stored result (or null). */
export const plateView = (driver) => {
  const p = driver?.kyc?.vehicle?.plate;
  const o = p?.toObject ? p.toObject() : p;
  if (!o?.status) return null;
  return {
    status: o.status,
    plateNumber: o.plateNumber,
    vehicleName: o.vehicleName ?? null,
    vehicleColor: o.vehicleColor ?? null,
    matches: { make: o.matches?.make ?? null, color: o.matches?.color ?? null },
    message: o.message ?? null,
    checkedAt: o.checkedAt,
    providerRef: o.providerRef ?? null,
  };
};

// One paid lookup, never throwing: an outage comes back as { unavailable }.
const lookup = async (plate) => {
  const provider = getPlateProvider();
  if (!provider) {
    console.error("[KYC] Plate lookup: no provider (set KYC_PROVIDER=prembly or PREMBLY_SECRET_KEY)");
    return { unavailable: true };
  }
  try {
    return await provider.lookupPlate(plate);
  } catch (e) {
    if (!e.isProviderError) console.error("[KYC] Plate lookup error:", e.message);
    return { unavailable: true };
  }
};

const recentLookups = (driver, now) => (driver.kyc?.vehicle?.plateLookups || []).filter((d) => now - new Date(d) < DAY_MS);

// A stored result for this plate from the last 24 h (outages aren't reused).
const cached = (driver, plate, now) => {
  const p = plateView(driver);
  return p && p.plateNumber === plate && p.status !== "unavailable" && now - new Date(p.checkedAt) < DAY_MS ? p : null;
};

const save = (driverId, result, lookups) =>
  Driver.updateOne(
    { _id: driverId },
    { $set: { "kyc.vehicle.plate": result, ...(lookups ? { "kyc.vehicle.plateLookups": lookups } : {}) } }
  );

/**
 * POST /api/kyc/vehicle/plate { plateNumber, vehicleMake?, vehicleColor? }
 * Checks the plate and stores the result; doesn't change the rider's saved plate.
 */
export const checkPlate = async (user, body = {}) => {
  const driver = await Driver.findOne({ userId: user._id }).select("+kyc.vehicle.plateLookups");
  if (!driver) throw new PlateError("Rider profile not found", 404);
  if (driver.onboardingType !== "individual") {
    throw new PlateError("Company riders are verified by their company and don't need this step", 400, "NOT_INDIVIDUAL");
  }
  const plate = normalizePlate(body.plateNumber);
  if (!isValidPlate(plate)) throw new PlateError("Enter a valid plate number", 400, "INVALID_PLATE");
  if (await plateInUse(plate, driver._id)) throw new PlateError("That plate number is registered to another rider", 409, "PLATE_IN_USE");

  const given = { make: body.vehicleMake, color: body.vehicleColor };
  const now = Date.now();

  // Checked in the last 24 h: no new lookup, compare again with what was entered now.
  const hit = cached(driver, plate, now);
  if (hit) {
    const result = buildResult(plate, hit.status === "not_found" ? { found: false, providerRef: hit.providerRef } : { found: true, vehicleName: hit.vehicleName, vehicleColor: hit.vehicleColor, providerRef: hit.providerRef }, given, new Date(hit.checkedAt));
    await save(driver._id, result);
    return result;
  }

  const recent = recentLookups(driver, now);
  if (recent.length >= MAX_LOOKUPS_PER_DAY()) {
    throw new PlateError("You've checked too many plates today. Submit your details and an admin will check them.", 429, "PLATE_CHECK_LIMIT");
  }
  const result = buildResult(plate, await lookup(plate), given);
  await save(driver._id, result, [...recent, new Date()]);
  return result;
};

/**
 * POST /api/kyc/vehicle saved a plate: look it up if there's no result for it
 * yet. Best effort: never throws, and an outage is stored as "unavailable".
 * Skipped (returns null) for invalid plates or when the daily limit is used up.
 */
export const lookupOnSave = async (driverId, plateNumber, given = {}) => {
  try {
    const plate = normalizePlate(plateNumber);
    if (!isValidPlate(plate)) return null;
    const driver = await Driver.findById(driverId).select("+kyc.vehicle.plateLookups");
    if (!driver) return null;
    const now = Date.now();
    const stored = plateView(driver);
    if (stored && stored.plateNumber === plate && stored.status !== "unavailable") {
      // Already checked: just compare again with the saved make and colour.
      if (stored.status === "not_found") return stored;
      const result = buildResult(plate, { found: true, vehicleName: stored.vehicleName, vehicleColor: stored.vehicleColor, providerRef: stored.providerRef }, given, new Date(stored.checkedAt));
      await save(driver._id, result);
      return result;
    }
    const recent = recentLookups(driver, now);
    if (recent.length >= MAX_LOOKUPS_PER_DAY()) return null;
    const result = buildResult(plate, await lookup(plate), given);
    await save(driver._id, result, [...recent, new Date()]);
    return result;
  } catch (e) {
    console.error("[KYC] Plate check on save failed:", e.message);
    return null;
  }
};

/** For admins: the result for the plate the rider saved, and whether it needs a look. */
export const plateForReview = (driver) => {
  const plate = plateView(driver);
  const saved = normalizePlate(driver.plateNumber);
  const forSavedPlate = !!plate && plate.plateNumber === saved;
  return {
    plate,
    plateCheckedIsSaved: forSavedPlate,
    plateNeedsAttention: forSavedPlate && ["not_found", "mismatch"].includes(plate.status),
    plateVerified: forSavedPlate && plate.status === "verified",
  };
};
