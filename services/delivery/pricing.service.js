// services/delivery/pricing.service.js
// The customer app's delivery fee (POST /api/deliveries/calculate-fare and
// /request). Road distance from the maps provider (services/maps/routing.service.js),
// then the city's rate card (services/pricing/fareEngine.js) when the pickup is
// inside one, otherwise the older utils/fareCalculator.js.
import { getRoute } from "../maps/routing.service.js";
import { calculateFare } from "../../utils/fareCalculator.js";
import { findRateCard, computeFare, trafficLevelFor } from "../pricing/fareEngine.js";

export const MIN_APART_METERS = 100;
export const MAX_DISTANCE_KM = 100;

/** Thrown for a request we can't price; `body` is the JSON error response. */
export class PricingError extends Error {
  constructor(statusCode, body) {
    super(body.message);
    this.statusCode = statusCode;
    this.body = { success: false, ...body };
  }
}

// Straight-line distance in km. 0 when a coordinate is missing (as the
// delivery controller has always done), which reads as "same place".
const straightKm = (lat1, lon1, lat2, lon2) => {
  if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

/**
 * Price a delivery between two { lat, lng } points.
 * Returns { fare, distanceKm, durationMin, routeProvider }; throws PricingError
 * when the points are too close together or too far apart.
 */
export const priceDelivery = async ({ pickup, dropoff, itemType, itemWeight, vehicleType = "bike" }) => {
  // Road distance and time (Google Routes when GOOGLE_MAPS_API_KEY is set;
  // otherwise an estimate). Cached for 15 min, so quote and booking match.
  const route = await getRoute({ lat: Number(pickup.lat), lng: Number(pickup.lng) }, { lat: Number(dropoff.lat), lng: Number(dropoff.lng) });
  const distanceKm = route.distanceMeters / 1000;
  const durationMin = route.durationSeconds ? Math.ceil(route.durationSeconds / 60) : Math.ceil(distanceKm * 3);

  // Too close is about the two points themselves (straight line), not the road.
  const apartMeters = Math.round(straightKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng) * 1000);
  if (apartMeters < MIN_APART_METERS) {
    throw new PricingError(400, {
      code: "LOCATIONS_TOO_CLOSE",
      message: apartMeters === 0
        ? "Pickup and drop-off are the same place. Choose the drop-off location."
        : `Pickup and drop-off are only ${apartMeters} m apart (minimum ${MIN_APART_METERS} m)`,
      distanceMeters: apartMeters,
      received: { pickup: { lat: pickup.lat, lng: pickup.lng }, dropoff: { lat: dropoff.lat, lng: dropoff.lng } },
    });
  }

  if (distanceKm > MAX_DISTANCE_KM) {
    throw new PricingError(400, { message: `Delivery distance exceeds maximum limit (${MAX_DISTANCE_KM}km)` });
  }

  // The city's rate card (e.g. Kano motorcycles), with traffic judged from the route's speed.
  const card = await findRateCard(pickup, vehicleType);
  if (card) {
    const traffic = route.durationSeconds ? trafficLevelFor(card, { distanceKm, durationMin }) : "normal";
    const engine = computeFare(card, { km: distanceKm, traffic });
    const fare = { ...engine, weightFare: 0, itemSurcharge: 0, breakdown: engine };
    return {
      fare, distanceKm, durationMin, routeProvider: route.provider, pricingMethod: "rate_card",
      negotiation: { minRatio: card.negotiationMinRatio ?? 0.7, maxRatio: card.negotiationMaxRatio ?? 2 },
    };
  }

  const fare = calculateFare({
    distance: distanceKm,
    itemWeight: parseFloat(itemWeight) || 1,
    itemType: itemType || "parcel",
  });

  return { fare, distanceKm, durationMin, routeProvider: route.provider, pricingMethod: "standard" };
};
