// services/partner/quote.service.js
// Delivery fee quotes for a merchant's checkout. Priced exactly like the
// customer app (services/delivery/pricing.service.js), stored, and then used
// by the order so the fee can't change between checkout and delivery.
import PartnerQuote from "../../models/partnerQuote.model.js";
import { pickupLocationView } from "../../models/partner.model.js";
import { priceDelivery, PricingError } from "../delivery/pricing.service.js";
import { forwardGeocode } from "../../utils/geocoding.js";
import { splitInstructions } from "./settlement.service.js";
import { MerchantError, requireCoords, requireString, optionalString, requirePhone, isObjectId } from "./common.js";

export const quoteTtlHours = () => {
  const n = Number(process.env.MERCHANT_QUOTE_TTL_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 24;
};

/** The pickup for a quote: a saved pickup location, or one given in the request. */
const resolvePickup = (partner, body) => {
  const locations = partner.activePickupLocations();
  if (body.pickupLocationId) {
    const loc = isObjectId(String(body.pickupLocationId)) ? locations.find((l) => String(l._id) === String(body.pickupLocationId)) : null;
    if (!loc) throw new MerchantError(404, "PICKUP_LOCATION_NOT_FOUND", "pickupLocationId doesn't match one of your pickup locations");
    return { locationId: loc._id, place: { name: loc.name, address: loc.address, lat: loc.lat, lng: loc.lng, contactName: loc.contactName, phone: loc.contactPhone, instructions: loc.instructions } };
  }
  if (body.pickup) {
    const p = body.pickup;
    const { lat, lng } = requireCoords(p.lat, p.lng, "pickup");
    return {
      locationId: null,
      place: {
        name: optionalString(p.name, "pickup.name", 120) || partner.businessName,
        address: requireString(p.address, "pickup.address", 300),
        lat,
        lng,
        contactName: optionalString(p.contactName, "pickup.contactName", 120),
        phone: requirePhone(p.phone, "pickup.phone"),
        instructions: optionalString(p.instructions, "pickup.instructions", 500),
      },
    };
  }
  const def = locations.find((l) => l.isDefault) || (locations.length === 1 ? locations[0] : null);
  if (def) return resolvePickup(partner, { pickupLocationId: String(def._id) });
  throw new MerchantError(400, "PICKUP_REQUIRED", "Send pickupLocationId (from your pickup locations) or a pickup { address, lat, lng, phone }");
};

/** The drop-off: coordinates if given, otherwise the address is looked up. */
const resolveDropoff = async (body) => {
  const d = body.dropoff;
  if (!d || typeof d !== "object") throw new MerchantError(400, "DROPOFF_REQUIRED", "dropoff { address, lat, lng } is required");
  const address = requireString(d.address, "dropoff.address", 300);
  const hasCoords = d.lat !== undefined && d.lat !== null && d.lat !== "" && d.lng !== undefined && d.lng !== null && d.lng !== "";
  if (hasCoords) {
    const { lat, lng } = requireCoords(d.lat, d.lng, "dropoff");
    return { address, lat, lng };
  }
  const geo = await forwardGeocode(address);
  if (!geo?.success) {
    throw new MerchantError(422, "ADDRESS_NOT_FOUND", "We couldn't find that drop-off address on the map. Send dropoff.lat and dropoff.lng (e.g. from a map picker or Places autocomplete).");
  }
  return { address, lat: geo.lat, lng: geo.lng, geocoded: true, formattedAddress: geo.formattedAddress };
};

export const quoteView = (q) => ({
  quoteId: String(q._id),
  livemode: q.mode === "live",
  fee: {
    amount: q.fare.totalFare,
    currency: q.fare.currency || "NGN",
    breakdown: {
      baseFare: q.fare.baseFare,
      distanceFare: Math.round((q.fare.distanceFare || 0) * 100) / 100,
      weightFare: Math.round((q.fare.weightFare || 0) * 100) / 100,
      itemSurcharge: q.fare.itemSurcharge || 0,
    },
  },
  distanceKm: Math.round((q.distanceKm || 0) * 10) / 10,
  estimatedDurationMin: q.durationMin,
  pickup: {
    pickupLocationId: q.pickupLocationId ? String(q.pickupLocationId) : null,
    name: q.pickup?.name || null,
    address: q.pickup?.address,
    lat: q.pickup?.lat,
    lng: q.pickup?.lng,
  },
  dropoff: { address: q.dropoff?.address, lat: q.dropoff?.lat, lng: q.dropoff?.lng },
  item: { type: q.item?.type || "parcel", weight: q.item?.weight ?? 1 },
  expiresAt: q.expiresAt,
  used: !!q.usedAt,
  deliveryId: q.deliveryId ? String(q.deliveryId) : null,
  createdAt: q.createdAt,
});

/** POST /quotes */
export const createQuote = async (partner, mode, body = {}) => {
  const pickup = resolvePickup(partner, body);
  const dropoff = await resolveDropoff(body);

  const itemType = optionalString(body.item?.type, "item.type", 40) || "parcel";
  const weight = body.item?.weight === undefined || body.item?.weight === null || body.item?.weight === "" ? 1 : Number(body.item.weight);
  if (!Number.isFinite(weight) || weight <= 0 || weight > 1000) {
    throw new MerchantError(400, "VALIDATION_FAILED", "item.weight must be a number of kilograms, more than 0");
  }

  let priced;
  try {
    priced = await priceDelivery({ pickup: pickup.place, dropoff, itemType, itemWeight: weight });
  } catch (e) {
    if (e instanceof PricingError) {
      const { success, message, code, ...extra } = e.body;
      throw new MerchantError(e.statusCode, code || "DISTANCE_TOO_LONG", message, extra);
    }
    throw e;
  }

  const quote = await PartnerQuote.create({
    partnerId: partner._id,
    mode,
    pickupLocationId: pickup.locationId,
    pickup: pickup.place,
    dropoff: { address: dropoff.address, lat: dropoff.lat, lng: dropoff.lng },
    item: { type: itemType, weight },
    fare: {
      baseFare: priced.fare.baseFare,
      distanceFare: priced.fare.distanceFare,
      weightFare: priced.fare.weightFare,
      itemSurcharge: priced.fare.itemSurcharge,
      totalFare: priced.fare.totalFare,
      currency: priced.fare.currency || "NGN",
    },
    distanceKm: priced.distanceKm,
    durationMin: priced.durationMin,
    routeProvider: priced.routeProvider,
    expiresAt: new Date(Date.now() + quoteTtlHours() * 3600 * 1000),
  });

  return { ...quoteView(quote), settlement: splitInstructions(partner, quote.fare.totalFare), ...(dropoff.geocoded ? { dropoffGeocoded: { formattedAddress: dropoff.formattedAddress } } : {}) };
};

/** GET /quotes/:quoteId */
export const getQuote = async (partner, mode, quoteId) => {
  if (!isObjectId(String(quoteId || ""))) throw new MerchantError(400, "INVALID_ID", "Invalid quoteId");
  const q = await PartnerQuote.findOne({ _id: quoteId, partnerId: partner._id, mode }).lean();
  if (!q) throw new MerchantError(404, "QUOTE_NOT_FOUND", "Quote not found");
  return { ...quoteView(q), settlement: splitInstructions(partner, q.fare.totalFare) };
};

export { pickupLocationView };
