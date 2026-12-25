# Delivery rate cards (dynamic fare engine)

How Riderr prices deliveries by **city and vehicle type**, and the admin endpoints to manage the rates. It covers both the customer app and the Merchant API. The backend is the only place fares are calculated: apps show the fare and breakdown it returns.

## The formula

```text
F = max(minimumFare, roundUp((B + Dr + P + T + S + X) × M, roundTo))
```

| Symbol | Field | Meaning |
|---|---|---|
| B | `baseFare` | Base fare. It covers the first `includedKm` |
| Dr | `pricePerKm` | Distance charge: `max(0, km − includedKm) × pricePerKm` |
| P | `pickupDifficultyCharge` | Pickup difficulty charge |
| T | `trafficAllowance` | Traffic allowance. In heavy traffic, `heavyTrafficAllowance` if set |
| S | `serviceCharge` | Service or operational charge |
| X | `extraStopCharge` | For each drop-off after the first ([several stops](RIDERR_APP_API.md#several-stops-one-delivery-2-to-5-recipients)); 0 with one drop-off |
| M | `demandMultiplier` | Demand multiplier, applied to the whole subtotal |
| | `roundTo` | The fare is rounded **up** to a multiple of this |
| | `minimumFare` | Applied **after** the multiplier and the rounding, so the final fare is never below it |

**Which card applies:** the active card for the delivery's vehicle type whose area (`area.lat`, `area.lng`, `area.radiusKm`) contains the **pickup** point. If several areas contain it, the card with the nearest centre applies. If none does, the delivery keeps the older pricing:
- **Customer app:** ₦200 base, ₦50/km, ₦20/kg, ₦300 minimum.
- **Merchant API:** the merchant rates at `/api/admin/partners/pricing`.

**Distance:**
- **Customer app:** road distance from the maps provider. Traffic counts as **heavy** when the route's average speed is below `heavyTrafficSpeedKmh` (default 12 km/h).
- **Merchant API:** straight-line distance × the merchant `distanceMultiplier`. Merchant traffic is always **normal**.

Customer deliveries and merchant deliveries are motorcycle (`bike`) deliveries.

Weight and item-type surcharges aren't part of rate-card fares.

## Kano motorcycle (created automatically)

The first time pricing runs, the server creates this card. The values are initial test values, and admins can change them.

| Field | Value |
|---|---:|
| `city` / `vehicleType` | `kano` / `bike` |
| `area` | centre 12.0022, 8.592; radius 40 km |
| `baseFare` | ₦800 |
| `includedKm` | 3 km |
| `pricePerKm` | ₦150 |
| `pickupDifficultyCharge` | ₦50 |
| `trafficAllowance` | ₦100 |
| `heavyTrafficAllowance` | `null` (same as normal) |
| `serviceCharge` | ₦100 |
| `extraStopCharge` | ₦500 |
| `demandMultiplier` | 1.0 |
| `minimumFare` | **₦1,500** |
| `roundTo` | ₦50 |

**Examples (straight from the tests):**

| Trip | Calculated | Final |
|---|---:|---:|
| 1 km | ₦1,050 | **₦1,500** (minimum, +₦450) |
| 3 km / 5 km | ₦1,050 / ₦1,350 | **₦1,500** |
| 7 km (Kabuga to Zoo Road by road) | ₦800 + ₦600 + ₦50 + ₦100 + ₦100 = ₦1,650 | **₦1,650** |
| 10.3 km | ₦2,145 | **₦2,150** (rounded up) |
| 12 km | ₦2,400 | **₦2,400** |
| 7 km, demand ×1.5 | ₦2,475 | **₦2,500** |
| 7 km, demand ×0.5 | ₦825 | **₦1,500** (minimum after the multiplier) |

---

## Admin endpoints

- **Base:** `/api/admin/pricing`
- **Auth:** `Authorization: Bearer <JWT>` of an admin.
- **Errors:** `{ "success": false, "code", "message" }`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/rate-cards` | All cards (active and inactive) |
| `POST` | `/rate-cards` | Create a card for a city and vehicle type |
| `GET` | `/rate-cards/:cardId` | One card |
| `PATCH` | `/rate-cards/:cardId` | Change a card (only the fields sent) |
| `GET` | `/rate-cards/:cardId/preview?km=&traffic=&stops=` | What a delivery would cost on it now |

### The rate card object

```json
{
  "id": "6b4a...",
  "city": "kano",
  "cityName": "Kano",
  "vehicleType": "bike",
  "active": true,
  "area": { "lat": 12.0022, "lng": 8.592, "radiusKm": 40 },
  "baseFare": 800,
  "includedKm": 3,
  "pricePerKm": 150,
  "pickupDifficultyCharge": 50,
  "trafficAllowance": 100,
  "heavyTrafficAllowance": null,
  "heavyTrafficSpeedKmh": 12,
  "serviceCharge": 100,
  "extraStopCharge": 500,
  "demandMultiplier": 1,
  "minimumFare": 1500,
  "roundTo": 50,
  "negotiationMinRatio": 0.7,
  "negotiationMaxRatio": 2,
  "currency": "NGN",
  "updatedAt": "2026-12-15T10:00:00.000Z",
  "updatedBy": null
}
```

### `GET /rate-cards`

```json
{ "success": true, "data": { "vehicleTypes": ["bike", "car", "van", "truck"], "rateCards": [ { "...": "rate card" } ] } }
```

### `PATCH /rate-cards/:cardId`

```json
{ "minimumFare": 1500, "demandMultiplier": 1.2, "heavyTrafficAllowance": 250 }
```

| Field | Range |
|---|---|
| `minimumFare`, `baseFare`, `pickupDifficultyCharge`, `trafficAllowance`, `serviceCharge`, `extraStopCharge` | 0 – 1,000,000 (naira) |
| `heavyTrafficAllowance` | 0 – 1,000,000, or `null` to use `trafficAllowance` |
| `includedKm` | 0 – 500 |
| `pricePerKm` | 0 – 100,000 |
| `demandMultiplier` | 0.5 – 5 |
| `roundTo` | 1 – 1,000 |
| `heavyTrafficSpeedKmh` | 1 – 100 |
| `area` | `{ lat, lng, radiusKm }` (radius 1 to 500 km) |
| `cityName` | Display name |
| `active` | `false` stops the card applying (deliveries fall back to the older pricing) |

- **Success:** the updated card. New fares use it within 30 seconds. Quotes and deliveries already priced keep their fare.
- **Errors:**
  - `400 VALIDATION_FAILED`: an unknown field, a value out of range, or an attempt to change `city` or `vehicleType` (create a new card instead).
  - `404 RATE_CARD_NOT_FOUND`.

### `POST /rate-cards`

```json
{
  "city": "kano",
  "cityName": "Kano",
  "vehicleType": "car",
  "area": { "lat": 12.0022, "lng": 8.592, "radiusKm": 40 },
  "baseFare": 1500,
  "includedKm": 3,
  "pricePerKm": 250,
  "pickupDifficultyCharge": 50,
  "trafficAllowance": 100,
  "serviceCharge": 100,
  "extraStopCharge": 500,
  "demandMultiplier": 1,
  "minimumFare": 2500,
  "roundTo": 50
}
```

- **Required:** `city`, `vehicleType` (`bike`, `car`, `van` or `truck`; `motorcycle` means `bike`), `area`, `baseFare`, `pricePerKm`, `minimumFare`.
- **Success:** `201`, with the card.
- **Errors:**
  - `409 RATE_CARD_EXISTS`: that city already has a card for this vehicle type.
  - `400 VALIDATION_FAILED`.

> Today customer and merchant deliveries are all priced as `bike`. Cards for other vehicle types are stored and previewable, and will apply once those deliveries send a vehicle type.

### `GET /rate-cards/:cardId/preview?km=7&traffic=normal`

| Query | Notes |
|---|---|
| `km` | Required. Distance in km (road distance for the app, charged distance for merchants), 0 to 2,000 |
| `traffic` | `normal` (default) or `heavy` |

The response is the full breakdown:

```json
{
  "success": true,
  "data": {
    "method": "rate_card",
    "city": "kano",
    "vehicleType": "bike",
    "distanceKm": 7,
    "includedKm": 3,
    "chargeableKm": 4,
    "baseFare": 800,
    "distanceFare": 600,
    "pickupDifficultyCharge": 50,
    "trafficLevel": "normal",
    "trafficAllowance": 100,
    "serviceCharge": 100,
    "subtotal": 1650,
    "demandMultiplier": 1,
    "calculatedFare": 1650,
    "roundTo": 50,
    "roundingAdjustment": 0,
    "minimumFare": 1500,
    "minimumApplied": false,
    "minimumAdjustment": 0,
    "totalFare": 1650,
    "currency": "NGN"
  }
}
```

- **`calculatedFare`:** (B + Dr + P + T + S + X) × M, before rounding and the minimum.
- **`roundingAdjustment`:** what rounding up added.
- **`minimumAdjustment`:** what the minimum added.
- **`totalFare`:** the final fare.

**Admin UI:**
- A "Rate cards" page: a table of city, vehicle, minimum, base, per km and status.
- An edit form for each card, with a preview panel (km input, Normal / Heavy traffic toggle) that shows each line of the breakdown.

---

`negotiationMinRatio` (0.1 to 1) and `negotiationMaxRatio` (1 to 10) set the price range for negotiated customer bookings. The lowest offer is the higher of `minimumFare` and the recommended fare × `negotiationMinRatio`. The highest offer is the recommended fare × `negotiationMaxRatio`. Change them with `PATCH /rate-cards/:cardId` like any other field. See [NEGOTIATION_API.md](NEGOTIATION_API.md).

## What the apps get

### Customer app: `POST /api/deliveries/calculate-fare`

`data.fare` gains two fields:
- `pricingMethod`: `rate_card` (inside a card's area) or `standard`;
- `breakdown`: the object above, with rate cards only.

`data.fareBreakdown` (the lines to show) then lists: Base Fare, Distance Charge, Pickup Charge, Traffic Allowance, Service Charge, plus whichever applies:
- Demand Adjustment;
- Minimum Fare Adjustment;
- Rounding.

`data.negotiation` gives the recommended fare and the lowest and highest price the customer can offer ([NEGOTIATION_API.md](NEGOTIATION_API.md)).

`POST /api/deliveries/request` re-prices the delivery and stores the breakdown on the delivery (`fare.breakdown`). The existing `expectedFare` check still applies.

### Merchant API: `POST /api/partner/v1/quotes` (and the portal fee calculator)

For a pickup inside a card's area:
- **`pricingMethod`** is `rate_card`.
- **`fee.breakdown`** adds `pickupDifficultyCharge`, `trafficAllowance`, `serviceCharge`, `includedKm`, `chargeableKm`, `subtotal`, `demandMultiplier`, `calculatedFare`, `roundingAdjustment`, `minimumFare`, `minimumAdjustment` and `rateCard: { city, vehicleType }`.
- **`weightFare` and `itemSurcharge`** are 0.
- **Commission:** the merchant's commission is still added on top (`shopperTotal`).
- **Orders:** the order keeps the quoted fee and stores the breakdown.

### Developer portal: `GET /api/merchant/pricing`

Also returns `rateCards`, the active motorcycle cards (city, area and rates). Show them as "Kano: minimum ₦1,500, ₦800 for the first 3 km, then ₦150/km".
