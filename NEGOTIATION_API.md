# Negotiated delivery prices (customer app and rider app)

When booking, the customer can offer their own price. Nearby riders then accept it or counter with another price. The customer picks one rider's offer and pays that price. The rider is assigned as soon as the payment is confirmed.

- **Customer app only.** Merchant and developer API deliveries keep fixed prices.
- **Optional for each booking.** Without `negotiate: true`, a booking works exactly as before: the customer pays first, and the first rider to accept takes the job.
- **Not for scheduled deliveries** (`400 NEGOTIATION_NOT_SCHEDULED`).

All paths below start with `/api`. Every call needs `Authorization: Bearer <accessToken>`.

---

## The flow

```
Customer                                   Riders
--------                                   ------
calculate-fare  -> recommended price, lowest and highest offer
request { negotiate: true, offerAmount }
   status: open                       ->   delivery:new_request (customer's price)
                                           POST /offers { action: "accept" }
                                           POST /offers { action: "counter", amount }
   <- delivery:offer (each offer)
GET /offers  (price, rating, distance, arrival time)
PATCH /negotiation  (optional: raise or lower own price)
POST /offers/:offerId/select
   status: awaiting_payment          ->   delivery:offer_selected (chosen rider)
                                           delivery:offer_declined (the others)
POST /payments/checkout { deliveryId }   (pay the agreed price)
   status: agreed, delivery "assigned" ->  delivery:assigned (rider goes to pickup)
```

After that, the delivery works like any other: pickup and delivery codes, tracking, confirmation and rating.

## Price limits

| | Rule | Kano example: Kabuga to Zoo Road (7 km) |
|---|---|---|
| Recommended fare | Calculated as usual (Kano rate card) | ₦1,700 |
| Lowest offer (`minOffer`) | The higher of the city minimum fare and 70% of the recommended fare | max(₦1,500, ₦1,190) = **₦1,500** |
| Highest offer (`maxOffer`) | 2× the recommended fare | **₦3,400** |

Both the customer's price and the riders' counteroffers must fall within these limits. A price outside them is refused with `400 OFFER_TOO_LOW` or `400 OFFER_TOO_HIGH`. The error includes `minOffer`, `maxOffer` and `recommendedFare`, so the app can show the allowed range.

Admins can change the 70% and 2× for each city on its rate card (`negotiationMinRatio`, `negotiationMaxRatio`; see [RATE_CARDS_API.md](RATE_CARDS_API.md)).

## Timing

| | Default | Setting |
|---|---|---|
| How long a rider's offer stays valid | 5 minutes | `NEGOTIATION_OFFER_MINUTES` |
| How long the customer has to choose a rider before the request is cancelled | 30 minutes | `NEGOTIATION_WINDOW_MINUTES` |
| How long the customer has to pay after choosing | 15 minutes | `DELIVERY_PAYMENT_WINDOW_MINUTES` (the same window as fixed-price bookings) |
| Ratio defaults outside a rate-card city | 0.7 and 2 | `NEGOTIATION_MIN_RATIO`, `NEGOTIATION_MAX_RATIO` |

Once a rider is chosen, the customer has the payment window to pay. If they don't pay in time, the delivery is cancelled and the rider is told they're free to take other jobs.

---

# Customer app

## 1. Show the recommended price: `POST /deliveries/calculate-fare`

The request is unchanged. The response now also includes `data.negotiation`:

```json
"negotiation": {
  "recommendedFare": 1700,
  "cityMinimum": 1500,
  "minOffer": 1500,
  "maxOffer": 3400,
  "currency": "NGN"
}
```

Show `recommendedFare` as the suggested price, and let the customer either accept it or enter their own price between `minOffer` and `maxOffer`.

## 2. Book with a price: `POST /deliveries/request`

Use the same body as a normal booking, plus two fields:

| Field | |
|---|---|
| `negotiate` | `true` to let riders make offers |
| `offerAmount` | The customer's price in naira. If left out, the recommended fare is used |

```json
{
  "pickupAddress": "Kabuga, Kano", "pickupLat": 11.989, "pickupLng": 8.478,
  "dropoffAddress": "Zoo Road, Kano", "dropoffLat": 11.968, "dropoffLng": 8.539,
  "recipientName": "Aisha Musa", "recipientPhone": "08077777777",
  "itemType": "parcel",
  "negotiate": true,
  "offerAmount": 1500
}
```

**201**. The customer doesn't pay yet:

```json
{
  "success": true,
  "data": {
    "deliveryId": "665f...",
    "nextAction": "wait_for_offers",
    "requiresPayment": false,
    "offers": { "method": "GET", "url": "/api/deliveries/665f.../offers" },
    "ridersNotified": 3,
    "negotiation": {
      "deliveryId": "665f...", "referenceId": "RDR-...",
      "status": "open",
      "recommendedFare": 1700, "customerOffer": 1500,
      "minOffer": 1500, "maxOffer": 3400,
      "agreedFare": null, "selectedOfferId": null,
      "expiresAt": "2026-12-24T10:30:00.000Z",
      "paymentDueBy": null,
      "offers": []
    },
    "delivery": { "...": "the delivery" }
  }
}
```

Next, open a "Waiting for riders" screen. Refresh it when a `delivery:offer` socket event arrives, or poll `GET /offers` every few seconds.

## 3. See the offers: `GET /deliveries/:deliveryId/offers`

This returns the same `negotiation` object as above, with the current offers. The list includes only live offers: withdrawn and expired offers are left out. Offers are sorted from cheapest to most expensive; offers at the same price are sorted by highest rating first.

```json
"offers": [
  {
    "id": "6660...",
    "type": "accept",
    "amount": 1500,
    "status": "pending",
    "expiresAt": "2026-12-24T10:05:00.000Z",
    "createdAt": "2026-12-24T10:00:00.000Z",
    "driverId": "665a...",
    "differenceFromYourOffer": 0,
    "rider": {
      "name": "Musa Ibrahim",
      "avatarUrl": null,
      "rating": 4.9,
      "totalRatings": 20,
      "completedTrips": 134,
      "vehicle": { "type": "bike", "color": "Red", "plateNumber": "KAN100AB" },
      "distanceToPickupKm": 1,
      "etaMinutes": 3
    }
  },
  {
    "id": "6661...",
    "type": "counter",
    "amount": 1800,
    "differenceFromYourOffer": 300,
    "...": "..."
  }
]
```

- `type`: `accept` means the rider accepted the customer's price; `counter` means the rider proposed a different price.
- `etaMinutes` is a rough estimate based on the rider's distance from the pickup.
- Only the customer who booked the delivery can see its offers. Anyone else gets `404`.

## 4. Change the price (optional): `PATCH /deliveries/:deliveryId/negotiation`

```json
{ "offerAmount": 1600 }
```

The customer can raise or lower their price while no rider has been chosen. Riders who already received the request get a `delivery:price_updated` event. Offers already made are kept.

**200**: the updated `negotiation` object.

## 5. Choose a rider: `POST /deliveries/:deliveryId/offers/:offerId/select`

No body. This sets the price and holds the chosen rider for the delivery. All other offers are declined.

**200**:

```json
{
  "success": true,
  "data": {
    "agreedFare": 1800,
    "rider": { "name": "Sani Bello" },
    "nextAction": "open_checkout",
    "payment": {
      "paymentId": "6662...",
      "reference": "RIDERR-...",
      "amount": 1800,
      "amountFormatted": "1,800",
      "paymentMethod": "checkout",
      "payBy": "2026-12-24T10:22:00.000Z",
      "checkout": { "endpoint": "POST /api/payments/checkout", "body": { "deliveryId": "665f..." } }
    },
    "negotiation": { "status": "awaiting_payment", "agreedFare": 1800, "...": "..." }
  }
}
```

If the chosen rider can no longer take the job (they went offline, took another job, or the offer expired), the response is a `409` error. Refresh the offers and let the customer choose another rider.

## 6. Pay: `POST /payments/checkout { "deliveryId": "..." }`

Payment works the same as for a normal booking, but the customer is charged the **agreed** price. When the payment is confirmed, the chosen rider is assigned straight away (`delivery:assigned`, with the rider's details). The delivery's `fare.totalFare` is the agreed price.

## Customer socket events (room `user_<customerId>`)

| Event | Data | When |
|---|---|---|
| `delivery:offer` | `{ deliveryId, offer, riderName }` | A rider accepted or countered (also when a rider changes their counter) |
| `delivery:offer_withdrawn` | `{ deliveryId, driverId }` | A rider withdrew their offer |
| `delivery:assigned` | `{ deliveryId, driver }` | Paid: the rider is on the way |

The customer also gets push notifications: "New rider offer", "Rider on the way" (after payment), "Request expired" (nobody chosen within 30 minutes), and the usual payment messages.

---

# Rider app

**Every amount a rider sees or sends is what the rider receives**: the customer's price minus Riderr's commission (10%). Riders never see the customer's price or Riderr's charges. In the examples below, the customer offered ₦1,500, so the rider sees ₦1,350. See also [RIDER_EARNINGS_VIEW.md](RIDER_EARNINGS_VIEW.md).

## How a negotiable request looks

Requests reach riders the same way as before (the `delivery:new_request` socket event, and `GET /deliveries/driver/nearby`). A negotiable request has these extra fields:

```json
{
  "fare": { "totalFare": 1350, "youReceive": 1350, "currency": "NGN" },
  "negotiable": true,
  "negotiation": {
    "status": "open",
    "customerOffer": 1350,
    "recommendedFare": 1530,
    "minOffer": 1350,
    "maxOffer": 3060,
    "expiresAt": "2026-12-24T10:30:00.000Z",
    "myOffer": null
  },
  "offer": { "method": "POST", "url": "/api/deliveries/665f.../offers", "body": { "action": "accept | counter", "amount": "for counter" } }
}
```

| Field | Meaning for the rider |
|---|---|
| `customerOffer` | What the rider receives at the customer's price |
| `recommendedFare` | What the rider would receive at the recommended price |
| `minOffer`, `maxOffer` | The lowest and highest amount the rider can ask to receive |

For a negotiable request, show "Accept: you receive ₦1,350" and "Counteroffer" buttons instead of the normal "Accept" button. `myOffer` holds the rider's own offer once they've made one. Riders never see what other riders offered.

`POST /deliveries/:deliveryId/accept` on a negotiable request returns `409 NEGOTIATED_USE_OFFERS`.

## Make an offer: `POST /deliveries/:deliveryId/offers`

Accept the customer's price:

```json
{ "action": "accept" }
```

Counteroffer. `amount` is **what the rider wants to receive**:

```json
{ "action": "counter", "amount": 1620 }
```

The customer is shown the matching price including Riderr's commission (₦1,800 here). If the customer chooses this offer, the rider is paid exactly ₦1,620.

**201**:

```json
{
  "success": true,
  "data": {
    "offer": { "id": "6661...", "type": "counter", "amount": 1620, "status": "pending", "expiresAt": "...", "createdAt": "..." },
    "negotiation": { "status": "open", "customerOffer": 1350, "...": "...", "myOffer": { "...": "..." } }
  }
}
```

- A rider has at most one offer on each request. Sending another offer replaces the first, for example to lower a counteroffer.
- An offer is valid for 5 minutes. After that, the rider can send it again.
- A counter must be within `minOffer` and `maxOffer`, and must differ from `customerOffer` (to offer that amount, use `accept`). Out-of-range errors give the limits as rider amounts too.
- The same checks as accepting a job apply: the rider must be online, approved and have a bank account, must not owe commission, and must be within their capacity limit.

## Withdraw an offer: `DELETE /deliveries/:deliveryId/offers/mine`

**200** `{ "withdrawn": true }`. Allowed while the customer hasn't chosen yet.

## Rider socket events (room `user_<riderUserId>`)

All amounts are what the rider receives.

| Event | Data | What the app should do |
|---|---|---|
| `delivery:new_request` | Request with `fare` and `negotiation` | Show the request and what the rider would receive |
| `delivery:price_updated` | `{ deliveryId, customerOffer, youReceive }` | The customer changed their price |
| `delivery:offer_selected` | `{ deliveryId, amount, youReceive, paymentDueBy }` | "You were chosen: waiting for the customer to pay." Don't go to the pickup yet |
| `delivery:offer_declined` | `{ deliveryId }` | The customer chose another rider. Remove the request |
| `delivery:assigned` | `{ deliveryId, amount, youReceive }` | Paid: go to the pickup. It now appears in `GET /deliveries/driver/active` |

Push notifications are also sent: "Your offer was chosen" ("You'll receive ₦1,620"), "Offer not chosen", "Payment received: go to pickup" and "Booking cancelled" (when the customer didn't pay in time).

---

## Errors

| Status and code | Meaning |
|---|---|
| `400 OFFER_TOO_LOW` / `OFFER_TOO_HIGH` | The price is outside the limits. The error includes `minOffer`, `maxOffer` and `recommendedFare` |
| `400 VALIDATION_FAILED` | Missing or invalid `action` or `amount` |
| `400 NOT_NEGOTIATED` | Offers on a fixed-price request |
| `400 NEGOTIATION_NOT_SCHEDULED` | `negotiate: true` together with `scheduledFor` |
| `403 NOT_OFFERED_YET` | The request was sent to closer riders first. It opens to this rider within about 30 seconds if they don't take it |
| `404 DELIVERY_NOT_FOUND` / `OFFER_NOT_FOUND` | Wrong ID, or a delivery that belongs to someone else |
| `409 NEGOTIATED_USE_OFFERS` | `/accept` on a negotiable request |
| `409 NEGOTIATION_CLOSED` | A rider has been chosen already, or the request has expired or been cancelled |
| `409 OFFER_UNAVAILABLE` / `OFFER_EXPIRED` / `RIDER_UNAVAILABLE` | The chosen offer can't be used any more. Choose another |
| `409 ALREADY_DECLINED` | The rider declined this request earlier |
| `409` with other codes (e.g. `KYC_REQUIRED`, `NOT_ONLINE`, commission owed, capacity limit) | The same rules as accepting a job |

## Cancelling

The customer can cancel with `POST /deliveries/:deliveryId/cancel` at any time before a rider is assigned, at no charge. A request where nobody was chosen within 30 minutes is cancelled automatically.
