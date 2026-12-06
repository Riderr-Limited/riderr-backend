// services/rider/hotspots.service.js
// Demand map for riders: where orders are likely right now.
//
// The area around the rider is split into ~1 km squares. For each square:
//   expectedOrdersPerHour  pickups there in the last 4 weeks, at this time of
//                          day (±1 hour) on the same kind of day (weekday or
//                          weekend), averaged per hour
//   openRequestsNow        deliveries/rides waiting for a rider there now
//   ridersNearby           riders online and free there now
//   estimatedWaitMinutes   rough wait for an order if you go there
//
// Only counts are returned, never customers' addresses. Squares with a
// single past order are left out unless something is open there now.
import Delivery from "../../models/delivery.models.js";
import Ride from "../../models/ride.model.js";
import Driver from "../../models/riders.models.js";
import { lagosParts, addDays, distanceKm } from "./common.js";

const CELL_KM = 1;
const HISTORY_DAYS = 28;
const KM_PER_DEG_LAT = 111.32;
const cache = new Map(); // key -> { at, data }
const CACHE_MS = 60 * 1000;

const isWeekend = (day) => day === 0 || day === 6;

const grid = (lat0) => {
  const dLat = CELL_KM / KM_PER_DEG_LAT;
  const dLng = CELL_KM / (KM_PER_DEG_LAT * Math.cos((lat0 * Math.PI) / 180));
  const key = (lat, lng) => `${Math.floor(lat / dLat)}:${Math.floor(lng / dLng)}`;
  const cell = (k) => {
    const [i, j] = k.split(":").map(Number);
    const south = i * dLat, west = j * dLng;
    return { center: { lat: south + dLat / 2, lng: west + dLng / 2 }, bounds: { south, west, north: south + dLat, east: west + dLng } };
  };
  return { dLat, dLng, key, cell };
};

const level = (perHour, open) => {
  if (perHour >= 4 || open >= 3) return "very_high";
  if (perHour >= 2 || open >= 2) return "high";
  if (perHour >= 0.75 || open >= 1) return "medium";
  return "low";
};

export const getHotspots = async ({ lat, lng, radiusKm = 25, now = new Date(), preferredZones = [] }) => {
  radiusKm = Math.min(Number(process.env.RIDER_REQUEST_RADIUS_KM || 25), Math.max(1, Number(radiusKm) || 25));
  const g = grid(lat);
  const cacheKey = `${g.key(lat, lng)}:${radiusKm}:${Math.floor(now.getTime() / CACHE_MS)}`;
  const hit = cache.get(cacheKey);
  if (hit) return decorate(hit, { lat, lng, preferredZones });

  const latSpan = radiusKm / KM_PER_DEG_LAT;
  const lngSpan = radiusKm / (KM_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180));
  const box = { minLat: lat - latSpan, maxLat: lat + latSpan, minLng: lng - lngSpan, maxLng: lng + lngSpan };
  const since = addDays(now, -HISTORY_DAYS);

  const { day: today, minutes: nowMin } = lagosParts(now);
  const weekendNow = isWeekend(today);
  // Same time of day (±1 hour), same kind of day.
  const matches = (date) => {
    const p = lagosParts(date);
    if (isWeekend(p.day) !== weekendNow) return false;
    const diff = Math.abs(p.minutes - nowMin);
    return Math.min(diff, 1440 - diff) <= 60;
  };
  // Hours of history behind the average: matching days x 2 hours.
  let matchingDays = 0;
  for (let i = 1; i <= HISTORY_DAYS; i++) if (isWeekend(lagosParts(addDays(now, -i)).day) === weekendNow) matchingDays++;
  const hoursSampled = Math.max(1, matchingDays * 2);

  const [pastDeliveries, pastRides, openDeliveries, openRides, riders] = await Promise.all([
    Delivery.find({ createdAt: { $gte: since }, "pickup.lat": { $gte: box.minLat, $lte: box.maxLat }, "pickup.lng": { $gte: box.minLng, $lte: box.maxLng }, status: { $nin: ["cancelled"] } })
      .select("pickup.lat pickup.lng createdAt").lean(),
    Ride.find({ createdAt: { $gte: since }, "pickup.location.coordinates.1": { $gte: box.minLat, $lte: box.maxLat }, "pickup.location.coordinates.0": { $gte: box.minLng, $lte: box.maxLng } })
      .select("pickup.location createdAt status cancellation.cancelledBy").lean(),
    Delivery.find({ status: "created", driverId: null, "pickup.lat": { $gte: box.minLat, $lte: box.maxLat }, "pickup.lng": { $gte: box.minLng, $lte: box.maxLng } })
      .select("pickup.lat pickup.lng payment").lean(),
    Ride.find({ status: "searching", driverId: null, "pickup.location.coordinates.1": { $gte: box.minLat, $lte: box.maxLat }, "pickup.location.coordinates.0": { $gte: box.minLng, $lte: box.maxLng } })
      .select("pickup.location").lean(),
    Driver.find({ isOnline: true, isAvailable: true, "currentLocation.updatedAt": { $gte: new Date(now.getTime() - 15 * 60000) }, "currentLocation.lat": { $gte: box.minLat, $lte: box.maxLat }, "currentLocation.lng": { $gte: box.minLng, $lte: box.maxLng } })
      .select("currentLocation.lat currentLocation.lng").lean(),
  ]);

  const cells = new Map();
  const at = (k) => {
    if (!cells.has(k)) cells.set(k, { past: 0, open: 0, riders: 0 });
    return cells.get(k);
  };
  const within = (pLat, pLng) => pLat != null && pLng != null && distanceKm(lat, lng, pLat, pLng) <= radiusKm;

  for (const d of pastDeliveries) if (within(d.pickup.lat, d.pickup.lng) && matches(d.createdAt)) at(g.key(d.pickup.lat, d.pickup.lng)).past++;
  for (const r of pastRides) {
    // Rides that expired for lack of a rider still show demand; customer cancellations don't.
    if (r.status === "cancelled" && r.cancellation?.cancelledBy === "customer") continue;
    const [pLng, pLat] = r.pickup?.location?.coordinates || [];
    if (within(pLat, pLng) && matches(r.createdAt)) at(g.key(pLat, pLng)).past++;
  }
  for (const d of openDeliveries) if (within(d.pickup.lat, d.pickup.lng)) at(g.key(d.pickup.lat, d.pickup.lng)).open++;
  for (const r of openRides) {
    const [pLng, pLat] = r.pickup?.location?.coordinates || [];
    if (within(pLat, pLng)) at(g.key(pLat, pLng)).open++;
  }
  for (const d of riders) {
    const k = g.key(d.currentLocation.lat, d.currentLocation.lng);
    if (cells.has(k)) cells.get(k).riders++;
  }

  const zones = [];
  for (const [k, c] of cells) {
    if (c.past < 2 && c.open === 0) continue; // privacy + noise
    const perHour = Math.round((c.past / hoursSampled) * 100) / 100;
    const demand = perHour + c.open;
    const { center, bounds } = g.cell(k);
    zones.push({
      id: k,
      center: { lat: Math.round(center.lat * 1e5) / 1e5, lng: Math.round(center.lng * 1e5) / 1e5 },
      bounds,
      demandLevel: level(perHour, c.open),
      expectedOrdersPerHour: perHour,
      openRequestsNow: c.open,
      ridersNearby: c.riders,
      // More open orders than free riders: an order right away. Otherwise you
      // queue behind the riders already here for the orders expected per hour.
      estimatedWaitMinutes: c.open > c.riders
        ? 5
        : perHour > 0
          ? Math.min(120, Math.max(5, Math.round(((c.riders + 1 - c.open) / perHour) * 60)))
          : null,
      score: Math.round((demand / (c.riders + 1)) * 100) / 100,
    });
  }
  zones.sort((a, b) => b.score - a.score);
  const data = {
    generatedAt: now,
    radiusKm,
    cellSizeKm: CELL_KM,
    basedOn: { historyDays: HISTORY_DAYS, timeWindow: "this time of day ±1 hour", dayType: weekendNow ? "weekends" : "weekdays" },
    zones: zones.slice(0, 40),
  };
  cache.set(cacheKey, data);
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return decorate(data, { lat, lng, preferredZones });
};

// Per-rider parts: distance from them, preferred zones, suggestions.
const decorate = (data, { lat, lng, preferredZones }) => {
  const zones = data.zones.map((z) => ({
    ...z,
    distanceKm: Math.round(distanceKm(lat, lng, z.center.lat, z.center.lng) * 10) / 10,
    inPreferredZone: preferredZones.some((p) => distanceKm(p.lat, p.lng, z.center.lat, z.center.lng) <= (p.radiusKm || 3)),
  }));
  // Best places to wait: good demand, few riders, not too far.
  const suggestions = zones
    .filter((z) => z.demandLevel !== "low")
    .map((z) => ({ z, value: z.score / (1 + z.distanceKm / 5) }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 3)
    .map(({ z }) => ({
      zoneId: z.id,
      center: z.center,
      distanceKm: z.distanceKm,
      demandLevel: z.demandLevel,
      estimatedWaitMinutes: z.estimatedWaitMinutes,
      reason: z.openRequestsNow
        ? `${z.openRequestsNow} order${z.openRequestsNow > 1 ? "s" : ""} waiting now, ${z.ridersNearby} rider${z.ridersNearby === 1 ? "" : "s"} nearby`
        : `About ${z.expectedOrdersPerHour} order${z.expectedOrdersPerHour === 1 ? "" : "s"} an hour at this time, ${z.ridersNearby} rider${z.ridersNearby === 1 ? "" : "s"} nearby`,
    }));
  return {
    ...data,
    center: { lat, lng },
    zones,
    suggestions,
    // Flat list for a heat-map layer.
    heatmap: zones.map((z) => ({ lat: z.center.lat, lng: z.center.lng, weight: Math.round((z.expectedOrdersPerHour + z.openRequestsNow) * 100) / 100 })),
  };
};
