# Riderr Merchant API

**Written for:** developers at online shops and marketplaces who want Riderr to deliver their orders.

With the Merchant API, your shoppers pay once, on your site, for their goods and the delivery together. Your site asks Riderr for the delivery fee while the shopper enters their address, adds it to the order total, and sends Riderr the order once it's paid. Riderr's riders pick it up from you and deliver it. Your system gets an update at each step.

You keep the money your shopper pays you, including the delivery fee and any commission you add on top. You pay Riderr either **prepaid** (from a wallet you top up) or **postpaid** (an invoice each billing period). You choose which in the developer portal (see [Billing](#9-billing)).

> **Riderr developers:** how to test this feature is in [TESTING.md](TESTING.md).

**Contents**

1. [How it works](#1-how-it-works)
2. [Getting started](#2-getting-started)
3. [Basics: keys, requests and errors](#3-basics-keys-requests-and-errors)
4. [Step 1: get the delivery fee at checkout](#4-step-1-get-the-delivery-fee-at-checkout)
5. [Step 2: send the paid order](#5-step-2-send-the-paid-order)
6. [Step 3: follow the delivery](#6-step-3-follow-the-delivery)
7. [Cancelling](#7-cancelling)
8. [Test mode](#8-test-mode)
9. [Billing](#9-billing)
10. [Error codes](#10-error-codes)
11. [Going live checklist](#11-going-live-checklist)

---

## 1. How it works

```
 Shopper on your site                Your server                       Riderr
 ────────────────────                ───────────                       ──────
 enters delivery address  ──────▶  POST /quotes  ────────────────▶  prices the trip
                                                 ◀────────────────  quoteId + fee (valid 24 h)
 sees goods + delivery    ◀──────  adds fee to the total
 pays you once            ──────▶  payment confirmed
                                   POST /deliveries { quoteId } ──▶  finds a rider nearby
                                                 ◀────────────────  delivery + handover codes
                                                 ◀── webhooks ────  assigned, picked_up, delivered...
```

- **The fee is locked.** The fee in the quote is the fee you're charged, even if Riderr's prices change before the order is sent.
- **Any nearby Riderr rider can take it**, whether they ride for a delivery company or on their own. The best-rated riders near your pickup are offered it first.
- **A delivery code protects the goods.** Each delivery has one code, the **delivery code** (6 digits and a QR code). Riderr texts it to the recipient, who gives it to the rider on arrival. The rider scans the QR or types the code, and only then does the delivery count as delivered. There is **no pickup code**: your staff hand the parcel to the rider without one.

---

## 2. Getting started

Everything below is done in the **Riderr developer portal**.

1. **Create your account.** Verify your email, then log in.
2. **Add a pickup location:** the store or warehouse riders collect from. You can add several and choose a default.
3. **Create a test key** (`sk_test_...`) and start building. Test mode is free and never sends real riders (see [Test mode](#8-test-mode)).
4. **Set a test webhook URL.** You get a signing secret once: store it next to your key.
5. **Wait for approval.** Riderr reviews your business and approves it.
6. **Prepaid:** top up your wallet in the portal (Billing). Live deliveries are paid from it. **Postpaid:** nothing to do now; you'll get an invoice at the end of each billing period.
7. **Go live.** Create your live key (`sk_live_...`) and set your live webhook URL.

---

## 3. Basics: keys, requests and errors

**Base URL:** `https://riderr-backend.onrender.com/api/partner/v1`

**Authentication:** send your secret key on every request:

```
Authorization: Bearer sk_live_9f3K...
```

- The key's prefix selects the mode. `sk_test_` is test mode and `sk_live_` is live mode. Data in one mode can't be seen from the other.
- **Keep the key on your server.** Never put it in a web page, a mobile app or a public repository. Call Riderr from your backend only. Requests from browsers are blocked anyway.
- If a key leaks, replace it in the portal. The old key stops working immediately.

**Requests and responses:**

- **Request bodies:** JSON, with `Content-Type: application/json`.
- **Success:** `{ "success": true, "data": ... }`. Lists add `pagination: { total, page, limit, pages }`. Use `?page=` and `?limit=`; the maximum limit is 100.
- **Errors:** `{ "success": false, "code": "QUOTE_EXPIRED", "message": "..." }`. Use `code` in your code, and log or show `message`. All codes are in [Error codes](#10-error-codes).
- **Money:** in naira (NGN), as plain numbers.
- **Times:** ISO 8601, in UTC.
- **Phone numbers:** Nigerian, `08012345678` or `+2348012345678`.
- **Rate limit:** 120 requests a minute per key. Above that you get `429 RATE_LIMITED`; wait a moment and retry.

**Check your key:**

```http
GET /me
```

```json
{
  "success": true,
  "data": {
    "merchantId": "6b1c...",
    "businessName": "Ada Fashion",
    "livemode": false,
    "status": "pending_review",
    "liveEnabled": false,
    "pickupLocations": [
      { "id": "6b1c...", "name": "Ikeja store", "address": "1 Allen Avenue, Ikeja, Lagos", "lat": 6.6018, "lng": 3.3515, "contactPhone": "08031112222", "isDefault": true }
    ]
  }
}
```

`GET /pickup-locations` returns the same list. You manage pickup locations in the portal.

---

## 4. Step 1: get the delivery fee at checkout

Call this from your server when the shopper has chosen their delivery address, and again whenever they change it.

```http
POST /quotes
```

```json
{
  "pickupLocationId": "6b1c...",
  "dropoff": {
    "address": "12 Admiralty Way, Lekki Phase 1, Lagos",
    "lat": 6.4474,
    "lng": 3.4706
  },
  "item": { "type": "parcel", "weight": 2 },
  "commission": { "type": "fixed", "value": 300 }
}
```

| Field | Required | Notes |
|---|---|---|
| `pickupLocationId` | No | One of your pickup locations. Leave it out to use your default location |
| `pickup` | No | Instead of `pickupLocationId`, for a one-off pickup: `{ name?, address, lat, lng, phone, contactName?, instructions? }`. Useful for marketplaces where each seller ships from their own address |
| `dropoff.address` | Yes | The address as the shopper typed it. The rider sees it |
| `dropoff.lat`, `dropoff.lng` | Strongly recommended | From your map picker or address autocomplete (e.g. Google Places). Without them, Riderr looks the address up, which is less accurate and may fail with `ADDRESS_NOT_FOUND` |
| `item.type` | No | `parcel` (default), `document`, `fragile`, `electronic`, `perishable` or `furniture`. Some types add a surcharge. Any other value: `400 VALIDATION_FAILED` |
| `item.weight` | No | In kg. Default 1 |
| `commission` | No | Your own commission on top of Riderr's fee, for this quote only: `{ "type": "fixed", "value": 300 }` (naira), `{ "type": "percent", "value": 10 }` (% of Riderr's fee) or `{ "type": "none" }`. Leave it out to use the commission set in the portal |

**Response (201):**

```json
{
  "success": true,
  "data": {
    "quoteId": "6b1d2e...",
    "livemode": true,
    "fee": {
      "amount": 1630,
      "currency": "NGN",
      "breakdown": { "baseFare": 200, "distanceFare": 1386.5, "weightFare": 40, "itemSurcharge": 0, "minimumApplied": false }
    },
    "merchantCommission": { "type": "fixed", "value": 300, "amount": 300 },
    "shopperTotal": 1930,
    "pricingMethod": "haversine",
    "distanceKm": 27.7,
    "estimatedDurationMin": 54,
    "pickup": { "pickupLocationId": "6b1c...", "name": "Ikeja store", "address": "1 Allen Avenue, Ikeja, Lagos", "lat": 6.6018, "lng": 3.3515 },
    "dropoff": { "address": "12 Admiralty Way, Lekki Phase 1, Lagos", "lat": 6.4474, "lng": 3.4706 },
    "item": { "type": "parcel", "weight": 2 },
    "expiresAt": "2026-12-13T10:15:00.000Z",
    "used": false,
    "deliveryId": null,
    "createdAt": "2026-12-12T10:15:00.000Z"
  }
}
```

**What to do with it:**
- **Show `shopperTotal`** as the delivery line of the order, and add it to the total. It's Riderr's fee (`fee.amount`, what Riderr charges you) plus your commission (`merchantCommission.amount`, which you keep).
- **Save `quoteId` with the order.** You need it in step 2.
- **Validity:** a quote lasts **24 hours** (`expiresAt`) and can be used for **one** order. If the shopper changes the address, get a new quote.
- **Pricing:** in cities with a Riderr rate card (Kano today), Riderr's fee = base fare (covers the first km) + per-km charge + pickup, traffic and service charges, × demand, rounded up to ₦50, **never below the city minimum (₦1,500 in Kano)**. `pricingMethod` is `rate_card` and `fee.breakdown` lists each part (see [RATE_CARDS_API.md](RATE_CARDS_API.md)). Elsewhere: base fare + price per km × distance + price per kg + item surcharge, with a minimum fare. The distance is the straight line between pickup and drop-off (`distanceKm`). Riderr sets the rates; the portal shows the current ones. Pickup and drop-off must be at least 100 m apart (`LOCATIONS_TOO_CLOSE`), and at most 100 km (`DISTANCE_TOO_LONG`).

`GET /quotes/:quoteId` returns a quote again.

---

## 5. Step 2: send the paid order

Once the shopper has paid you, send the order. Send it **from your payment-confirmed handler**, not before.

```http
POST /deliveries
Idempotency-Key: ORD-1001
```

```json
{
  "quoteId": "6b1d2e...",
  "merchantOrderRef": "ORD-1001",
  "recipient": { "name": "Chidi Okafor", "phone": "08077777777" },
  "item": { "description": "2 dresses, 1 handbag", "value": 45000 },
  "dropoff": { "instructions": "Blue gate, call on arrival" },
  "pickup": { "instructions": "Ask for Tunde at the counter" }
}
```

| Field | Required | Notes |
|---|---|---|
| `Idempotency-Key` header | Yes | A key that is unique to this order. Your order ID is ideal. If the request times out, send it again with the same key: you get the same delivery back (`200`, `idempotentReplay: true`), never a second one |
| `quoteId` | Yes | From step 1. The pickup, drop-off and fee all come from the quote |
| `recipient.name`, `recipient.phone` | Yes | The person receiving the parcel. Riderr texts them the drop-off code |
| `merchantOrderRef` | No | Your own order number. It's shown on webhooks and lists, and you can search by it |
| `item.description` | No | What the rider is carrying |
| `item.value` | No | The value in naira, for Riderr's records |
| `dropoff.instructions`, `pickup.instructions` | No | Notes for the rider |

**Response (201):** the [delivery](#the-delivery-object), with its delivery code:

```json
{
  "success": true,
  "data": {
    "id": "6b1d3f...",
    "referenceId": "RID-1765534500000-A1B2C3",
    "merchantOrderRef": "ORD-1001",
    "livemode": true,
    "status": "searching",
    "fee": { "amount": 1630, "currency": "NGN" },
    "codes": {
      "dropoff": { "code": "105377", "qr": "RIDERR|6b1d3f...|D|105377", "who": "The recipient gives this to the rider on arrival (we text it to them)" }
    },
    "...": "rest of the delivery object"
  }
}
```

**Using the delivery code:**
- **Pickup:** none needed. The rider collects the parcel from your pickup location without a code.
- **Delivery:** Riderr texts the code to `recipient.phone`. You can also show it, with the QR code (draw `qr` as a QR image), on your order confirmation page or email. Tell your shopper to give it, or let the rider scan the QR, only once the parcel is in their hands.
- **Getting it again:** `GET /deliveries/:id/codes` returns `{ dropoff: { code, qr, who }, dropoffVerified }`.

Riderr starts finding a rider straight away. If no rider is free nearby, Riderr's team is alerted and keeps trying.

---

## 6. Step 3: follow the delivery

### Statuses

| `status` | Meaning |
|---|---|
| `searching` | Riderr is looking for a rider |
| `assigned` | A rider accepted and is on the way to your pickup. `rider` is filled in |
| `picked_up` | The rider has the parcel |
| `delayed` | The rider ran into a problem on the way; Riderr is sorting it out |
| `delivered` | Handed over (drop-off code checked). Final |
| `cancelled` | Cancelled. `cancellation` says by whom, why, and any fee. Final |
| `failed` | Couldn't be delivered. Riderr will contact you. Final |

A delivery can go from `assigned` back to `searching` if the rider has to drop out. Riderr then finds another rider, and you get `delivery.rider_reassigned`.

### Webhooks (recommended)

Riderr sends a `POST` to your webhook URL each time the delivery moves on. Set the URL in the portal, one for test mode and one for live mode.

| Event | When |
|---|---|
| `delivery.assigned` | A rider accepted |
| `delivery.rider_reassigned` | The rider dropped out; Riderr is finding another one (status `searching`) |
| `delivery.picked_up` | The rider collected the parcel |
| `delivery.delayed` | A problem on the way |
| `delivery.delivered` | Delivered |
| `delivery.cancelled` | Cancelled |
| `delivery.failed` | Couldn't be delivered |
| `ping` | Only when you press "Send test webhook" in the portal |

**The request:**

```http
POST https://your-shop.example.com/riderr/webhook
Content-Type: application/json
User-Agent: Riderr-Webhooks/1.0
Riderr-Event: delivery.picked_up
Riderr-Event-Id: evt_6b1d40...
Riderr-Signature: t=1765535100,v1=5d41402abc4b2a76b9719d911017c592...
```

```json
{
  "id": "evt_6b1d40...",
  "type": "delivery.picked_up",
  "created": "2026-12-12T10:25:00.000Z",
  "livemode": true,
  "sequence": 2,
  "data": {
    "delivery": { "id": "6b1d3f...", "status": "picked_up", "merchantOrderRef": "ORD-1001", "...": "the full delivery object" }
  }
}
```

**Handling webhooks:**
1. **Check the signature** (below). Reject anything that doesn't match.
2. **Answer `2xx` within 10 seconds.** Save the event and do slow work afterwards.
3. **Ignore duplicates.** Use `id`: an event can arrive more than once.
4. **Keep the latest state.** For one delivery, events are sent in order and carry an increasing `sequence`. If you ever see a lower `sequence` than one you've already processed, ignore it.

**Retries:** if your endpoint doesn't answer `2xx`, Riderr tries again after 1, 5, 15 and 30 minutes, then after 1, 2, 4, 8 and 12 hours, for up to 24 hours. The portal shows each event's history and lets you resend one. If your server was down, you can also catch up with [`GET /events`](#polling).

**Checking the signature.** `Riderr-Signature` holds a timestamp `t` and `v1`, which is the HMAC-SHA256 of `"<t>.<raw request body>"`, made with your webhook signing secret (`whsec_...`). Compare it against the **raw** body, before any JSON parsing, and reject requests where `t` is more than 5 minutes old.

Node.js (Express):

```js
const crypto = require("crypto");

app.post("/riderr/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const header = req.get("Riderr-Signature") || "";
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const expected = crypto
    .createHmac("sha256", process.env.RIDERR_WEBHOOK_SECRET)
    .update(`${parts.t}.${req.body}`)
    .digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
  const valid = parts.v1 && parts.v1.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected));
  if (!fresh || !valid) return res.status(400).send("bad signature");

  const event = JSON.parse(req.body);
  // save event.id, then update order event.data.delivery.merchantOrderRef
  res.sendStatus(200);
});
```

PHP:

```php
$body = file_get_contents('php://input');
parse_str(str_replace(',', '&', $_SERVER['HTTP_RIDERR_SIGNATURE'] ?? ''), $sig);
$expected = hash_hmac('sha256', $sig['t'] . '.' . $body, getenv('RIDERR_WEBHOOK_SECRET'));
if (abs(time() - (int)$sig['t']) > 300 || !hash_equals($expected, $sig['v1'] ?? '')) {
    http_response_code(400); exit('bad signature');
}
$event = json_decode($body, true);
http_response_code(200);
```

### Polling

If you can't receive webhooks, or you need to catch up:

| Endpoint | What it gives |
|---|---|
| `GET /deliveries/:id` | One delivery, including the rider's latest location while it's on the way |
| `GET /deliveries?status=&merchantOrderRef=&from=&to=&page=&limit=` | Your deliveries, newest first. `status` can list several, e.g. `assigned,picked_up` |
| `GET /events?since=<ISO time>` | Every event since that time, oldest first: the same JSON as the webhooks, plus a `webhook` field showing how sending it went. Also `?deliveryId=`, `?type=` |

Please poll no more than once a minute per delivery.

### The delivery object

```json
{
  "id": "6b1d3f...",
  "referenceId": "RID-1765534500000-A1B2C3",
  "merchantOrderRef": "ORD-1001",
  "livemode": true,
  "status": "assigned",
  "fee": { "amount": 1630, "currency": "NGN" },
  "merchantCommission": 300,
  "pickup": { "name": "Ikeja store", "address": "1 Allen Avenue, Ikeja, Lagos", "lat": 6.6018, "lng": 3.3515, "phone": "08031112222", "instructions": null },
  "dropoff": { "name": "Chidi Okafor", "address": "12 Admiralty Way, Lekki Phase 1, Lagos", "lat": 6.4474, "lng": 3.4706, "phone": "08077777777", "instructions": "Blue gate" },
  "recipient": { "name": "Chidi Okafor", "phone": "08077777777" },
  "item": { "type": "parcel", "description": "2 dresses, 1 handbag", "weight": 2, "value": 45000 },
  "estimatedDistanceKm": 27.7,
  "estimatedDurationMin": 54,
  "rider": {
    "name": "Musa Bello",
    "phone": "08066666666",
    "vehicle": { "type": "bike", "plateNumber": "LAG123AB", "make": null, "model": null },
    "location": { "lat": 6.6043, "lng": 3.3561, "updatedAt": "2026-12-12T10:20:11.000Z" }
  },
  "cancellation": null,
  "quoteId": "6b1d2e...",
  "timeline": {
    "createdAt": "2026-12-12T10:16:02.000Z",
    "assignedAt": "2026-12-12T10:17:40.000Z",
    "pickedUpAt": null,
    "deliveredAt": null,
    "cancelledAt": null
  },
  "updatedAt": "2026-12-12T10:17:40.000Z"
}
```

- `fee.amount` is Riderr's fee; `merchantCommission` is your own commission from the quote (Riderr doesn't charge it).
- `rider` is `null` until a rider accepts, and again if they drop out.
- `rider.location` is filled in by `GET /deliveries/:id` only.
- `cancellation`: `{ by: "merchant" | "riderr", reason, fee }` once the delivery is cancelled.

---

## 7. Cancelling

```http
POST /deliveries/:id/cancel
```

```json
{ "reason": "Shopper cancelled the order" }
```

Cancelling costs the same as it does for customers in the Riderr app:

| When you cancel | Cancellation fee |
|---|---|
| While Riderr is `searching` | Free |
| After a rider is `assigned` | 10% of the delivery fee |
| After `picked_up` | 20% of the delivery fee. Contact Riderr to arrange the parcel's return |

A delivery that is `delayed`, `delivered`, `cancelled` or `failed` can't be cancelled (`409 CANNOT_CANCEL`). The response is the updated delivery, and `cancellation.fee` shows any fee, which is added to your [balance](#9-billing). If the status changed while you were cancelling, you get `409 STATUS_CHANGED`; get the delivery again and decide.

You refund your shopper yourself, as you collected their payment.

---

## 8. Test mode

Use your `sk_test_` key to build and test your integration end to end. Test mode works exactly like live mode, with these differences:

- **No real riders.** Test deliveries are never sent to riders or charged.
- **No SMS.** The recipient isn't texted the drop-off code.
- **Separate data.** Test deliveries and events are kept for 30 days. They don't appear in live mode, and live data doesn't appear in test mode.
- **Real fees.** Quotes use real prices, so you can check the fees your shoppers will see.

**Moving a test delivery along:** you play the rider, and each step sends the same webhook as live mode.

```http
POST /test/deliveries/:id/simulate
```

```json
{ "status": "assigned" }
```

| `status` | Allowed from | Webhook |
|---|---|---|
| `assigned` | `searching` | `delivery.assigned`, with a "Test Rider" |
| `rider_reassigned` | `assigned` | `delivery.rider_reassigned` (back to `searching`) |
| `picked_up` | `assigned` | `delivery.picked_up` |
| `delayed` | `picked_up` | `delivery.delayed` |
| `delivered` | `picked_up`, `delayed` | `delivery.delivered` |
| `failed` | any status before `delivered` | `delivery.failed` |

Cancel test deliveries with the normal cancel endpoint. A step that doesn't fit the current status returns `409 INVALID_TRANSITION`. In live mode the endpoint returns `403 TEST_MODE_ONLY`.

---

## 9. Billing

You collect the delivery fee (and your commission) from your shopper with the rest of the order. You pay Riderr only its fee, in one of two ways. **You choose** at sign-up or any time in the portal (Billing → Settings), with no approval needed. Riderr may also set it for your business; the portal shows what applies.

### Riderr Prepaid

You fund your delivery wallet before sending orders.
- **Top up** any time in the portal (Billing → Top up), by card, bank transfer or USSD. The wallet updates as soon as the payment is confirmed.
- **Each successful delivery is deducted automatically.** When you send an order, its fee is set aside; it's deducted when the delivery is delivered. If it's cancelled or fails, the fee is freed again, minus any [cancellation fee](#7-cancelling).
- **Not enough balance:** new live orders are refused with `402 INSUFFICIENT_BALANCE`, which includes `available`, `fee` and `topUpNeeded`. Quotes keep working, so check for this code and alert your team, rather than failing checkout silently.
- The portal shows your balance and every transaction as it happens.

### Riderr Postpaid

You send deliveries without paying upfront.
- **Riderr records each charge** as it happens: the fee when a delivery is delivered, and any cancellation fee.
- **At the end of each billing period** (weekly or monthly, as agreed) you get an **invoice** for the period's charges, by email and in the portal, due a set number of days later (e.g. 7).
- **Pay the invoice** in the portal (Billing → Invoices → Pay), by card, bank transfer or USSD, or by bank transfer to Riderr. Payments are applied to your oldest invoice first.
- **Overdue invoice:** new live orders are refused with `402 INVOICE_OVERDUE` (`invoiceNumber`, `amountDue`, `dueDate` included) until it's paid. Riderr may also set a credit limit: `402 CREDIT_LIMIT_REACHED` once you reach it.
- The portal shows your charges this period, your invoices and what's outstanding.

**Test mode** is never billed. **Failed deliveries:** what is charged for a failed delivery isn't settled yet. For now none is charged automatically, and Riderr will contact you about each one.

---

## 10. Error codes

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `VALIDATION_FAILED` | A field is missing or wrong; `message` says which |
| 400 | `INVALID_ID`, `INVALID_JSON` | Malformed ID, or the body isn't JSON |
| 400 | `PICKUP_REQUIRED` | No pickup location given and no default set |
| 400 | `DROPOFF_REQUIRED` | `dropoff` missing |
| 400 | `LOCATIONS_TOO_CLOSE` | Pickup and drop-off less than 100 m apart |
| 400 | `DISTANCE_TOO_LONG` | More than 100 km by road |
| 400 | `QUOTE_REQUIRED`, `QUOTE_MODE_MISMATCH` | No `quoteId`, or a test quote used with a live key (or the other way round) |
| 400 | `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_INVALID` | Missing or malformed `Idempotency-Key` header |
| 401 | `API_KEY_REQUIRED`, `INVALID_API_KEY` | No key, or a wrong or replaced key |
| 402 | `INSUFFICIENT_BALANCE` | Prepaid: top up your wallet to send more orders (`balance`, `inProgressFees`, `available`, `fee`, `topUpNeeded` included) |
| 402 | `INVOICE_OVERDUE` | Postpaid: an invoice is past its due date. Pay it in the portal (`invoiceId`, `invoiceNumber`, `amountDue`, `dueDate` included) |
| 402 | `CREDIT_LIMIT_REACHED` | Postpaid: you've reached your credit limit. Pay what you owe (`owed`, `inProgressFees`, `creditLimit` included) |
| 403 | `LIVE_NOT_APPROVED` | Live key used before Riderr approved your business |
| 403 | `MERCHANT_SUSPENDED`, `MERCHANT_REJECTED` | Account stopped; contact Riderr |
| 403 | `TEST_MODE_ONLY` | Simulate called with a live key |
| 404 | `PICKUP_LOCATION_NOT_FOUND`, `QUOTE_NOT_FOUND`, `DELIVERY_NOT_FOUND`, `NOT_FOUND` | Not found (or belongs to the other mode) |
| 409 | `QUOTE_ALREADY_USED` | The quote was used for another order (`deliveryId` included) |
| 409 | `IDEMPOTENCY_KEY_REUSED` | The key was used for an order with a different quote |
| 409 | `CANNOT_CANCEL`, `STATUS_CHANGED`, `INVALID_TRANSITION` | The delivery's status doesn't allow it |
| 410 | `QUOTE_EXPIRED` | Older than 24 hours: get a new quote |
| 422 | `ADDRESS_NOT_FOUND` | The drop-off address couldn't be found: send `lat`/`lng` |
| 429 | `RATE_LIMITED` | Too many requests |
| 500 | `SERVER_ERROR` | Something went wrong at Riderr. Safe to retry `POST /deliveries` with the same `Idempotency-Key` |

---

## 11. Going live checklist

- [ ] Quotes are requested from your **server**, and requested again when the address changes.
- [ ] The order is sent only **after** payment is confirmed, with your order ID as the `Idempotency-Key`.
- [ ] `QUOTE_EXPIRED` (re-quote and ask the shopper to confirm) and `INSUFFICIENT_BALANCE` / `CREDIT_LIMIT_REACHED` (alert your team to top up) are handled.
- [ ] Your Riderr balance is topped up, with someone watching it.
- [ ] The delivery code (and its QR) is shown to your shopper, e.g. on the order confirmation.
- [ ] Your webhook endpoint checks the signature, answers fast, and ignores duplicate `id`s.
- [ ] You've run a full test delivery: `assigned`, `picked_up`, `delivered`, plus a cancellation.
- [ ] Your live key and webhook secret are stored as server secrets, not in code.
