// services/delivery/pricing.service.js
// The customer app's delivery fee (POST /api/deliveries/calculate-fare and
// /request). Road distance from the maps provider (services/maps/routing.service.js),
// then the city's rate card (services/pricing/fareEngine.js) when the pickup is
// inside one, otherwise the older utils/fareCalculator.js.
import { getRoute } from "../maps/routing.service.js";
import { calculateFare } from "../../utils/fareCalculator.js";
import { findRateCard, computeFare, trafficLevelFor, DEFAULT_EXTRA_STOP_CHARGE } from "../pricing/fareEngine.js";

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
 * Price a delivery between two { lat, lng } points, or from the pickup through
 * several `stops` in order (instead of `dropoff`): the road distance of every
 * leg, plus the extra stop charge for each stop after the first.
 * Returns { fare, distanceKm, durationMin, routeProvider }; throws PricingError
 * when the points are too close together or too far apart.
 */
export const priceDelivery = async ({ pickup, dropoff, stops, itemType, itemWeight, vehicleType = "bike" }) => {
  // Road distance and time (Google Routes when GOOGLE_MAPS_API_KEY is set;
  // otherwise an estimate). Cached for 15 min, so quote and booking match.
  const dropoffs = stops?.length ? stops : [dropoff];
  const extraStops = dropoffs.length - 1;
  const points = [pickup, ...dropoffs].map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }));
  const legs = await Promise.all(dropoffs.map((_, i) => getRoute(points[i], points[i + 1])));
  const route = legs.length === 1 ? legs[0] : {
    distanceMeters: legs.reduce((sum, l) => sum + l.distanceMeters, 0),
    durationSeconds: legs.reduce((sum, l) => sum + (l.durationSeconds || 0), 0),
    provider: legs[0].provider,
  };
  const distanceKm = route.distanceMeters / 1000;
  const durationMin = route.durationSeconds ? Math.ceil(route.durationSeconds / 60) : Math.ceil(distanceKm * 3);

  // Too close is about the two points themselves (straight line), not the road.
  // (Stops may be close to each other: two recipients on one street is fine.)
  dropoffs.forEach((to, i) => {
    const apartMeters = Math.round(straightKm(pickup.lat, pickup.lng, to.lat, to.lng) * 1000);
    if (apartMeters >= MIN_APART_METERS) return;
    const name = extraStops ? `stop ${i + 1}` : "drop-off";
    throw new PricingError(400, {
      code: "LOCATIONS_TOO_CLOSE",
      message: apartMeters === 0
        ? `Pickup and ${name} are the same place. Choose the drop-off location.`
        : `Pickup and ${name} are only ${apartMeters} m apart (minimum ${MIN_APART_METERS} m)`,
      distanceMeters: apartMeters,
      ...(extraStops ? { stop: i } : {}),
      received: { pickup: { lat: pickup.lat, lng: pickup.lng }, dropoff: { lat: to.lat, lng: to.lng } },
    });
  });

  if (distanceKm > MAX_DISTANCE_KM) {
    throw new PricingError(400, { message: `Delivery distance exceeds maximum limit (${MAX_DISTANCE_KM}km)` });
  }

  // The city's rate card (e.g. Kano motorcycles), with traffic judged from the route's speed.
  const card = await findRateCard(pickup, vehicleType);
  if (card) {
    const traffic = route.durationSeconds ? trafficLevelFor(card, { distanceKm, durationMin }) : "normal";
    const engine = computeFare(card, { km: distanceKm, traffic, extraStops });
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
  if (extraStops) {
    fare.extraStops = extraStops;
    fare.extraStopsCharge = extraStops * DEFAULT_EXTRA_STOP_CHARGE;
    fare.totalFare += fare.extraStopsCharge;
  }

  return { fare, distanceKm, durationMin, routeProvider: route.provider, pricingMethod: "standard" };
};
