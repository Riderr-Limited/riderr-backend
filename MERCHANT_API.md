# Riderr Merchant API

**Written for:** developers at online shops and marketplaces who want Riderr to deliver their orders.

With the Merchant API, your shoppers pay once, on your site, for their goods and the delivery together. Your site asks Riderr for the delivery fee while the shopper enters their address, adds it to the order total, and sends Riderr the order once it's paid. Riderr's riders pick it up from you and deliver it. Your system gets an update at each step.

**Riderr's fee is paid by your payment gateway, automatically.** When the shopper pays on your Paystack or Flutterwave checkout, the payment is split: the delivery fee goes straight to Riderr's account and the rest to yours. Riderr checks the split before sending a rider (see [Paying Riderr: split payments](#9-paying-riderr-split-payments)).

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
9. [Paying Riderr: split payments](#9-paying-riderr-split-payments)
10. [Error codes](#10-error-codes)
11. [Going live checklist](#11-going-live-checklist)

---

## 1. How it works

```
 Shopper on your site                Your server                       Riderr
 ────────────────────                ───────────                       ──────
 enters delivery address  ──────▶  POST /quotes  ────────────────▶  prices the trip
                                                 ◀────────────────  quoteId + fee + how to split
 sees goods + delivery    ◀──────  adds fee to the total
 pays once (your gateway) ──────▶  gateway splits: fee to Riderr,
                                   the rest to you
                                   POST /deliveries { quoteId,
                                     payment.reference } ─────────▶  checks the split with your
                                                                     gateway, finds a rider nearby
                                                 ◀────────────────  delivery + handover codes
                                                 ◀── webhooks ────  assigned, picked_up, delivered...
```

- **The fee is locked.** The fee in the quote is the fee you're charged, even if Riderr's prices change before the order is sent.
- **Any nearby Riderr rider can take it**, whether they ride for a delivery company or on their own. The best-rated riders near your pickup are offered it first.
- **Handover codes protect the goods.**
  - **Pickup code:** your staff give it to the rider when they collect the item.
  - **Drop-off code:** Riderr texts it to the recipient, who gives it to the rider on arrival. The delivery only counts as delivered once the rider enters it.

---

## 2. Getting started

Everything below is done in the **Riderr developer portal**.

1. **Create your account.** Verify your email, then log in.
2. **Add a pickup location:** the store or warehouse riders collect from. You can add several and choose a default.
3. **Create a test key** (`sk_test_...`) and start building. Test mode is free and never sends real riders (see [Test mode](#8-test-mode)).
4. **Set a test webhook URL.** You get a signing secret once: store it next to your key.
5. **Wait for approval.** Riderr reviews your business and approves it.
6. **Connect your payment gateway** (portal → Settlement): your Paystack or Flutterwave secret key. Riderr adds its own subaccount to your gateway account, so delivery fees can be split to Riderr.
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
  "item": { "type": "parcel", "weight": 2 }
}
```

| Field | Required | Notes |
|---|---|---|
| `pickupLocationId` | No | One of your pickup locations. Leave it out to use your default location |
| `pickup` | No | Instead of `pickupLocationId`, for a one-off pickup: `{ name?, address, lat, lng, phone, contactName?, instructions? }`. Useful for marketplaces where each seller ships from their own address |
| `dropoff.address` | Yes | The address as the shopper typed it. The rider sees it |
| `dropoff.lat`, `dropoff.lng` | Strongly recommended | From your map picker or address autocomplete (e.g. Google Places). Without them, Riderr looks the address up, which is less accurate and may fail with `ADDRESS_NOT_FOUND` |
| `item.type` | No | `parcel` (default), `document`, `fragile`, `electronic`, `perishable` or `furniture`. Some types add a small surcharge |
| `item.weight` | No | In kg. Default 1 |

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
      "breakdown": { "baseFare": 200, "distanceFare": 1386.5, "weightFare": 40, "itemSurcharge": 0 }
    },
    "distanceKm": 27.7,
    "estimatedDurationMin": 54,
    "pickup": { "pickupLocationId": "6b1c...", "name": "Ikeja store", "address": "1 Allen Avenue, Ikeja, Lagos", "lat": 6.6018, "lng": 3.3515 },
    "dropoff": { "address": "12 Admiralty Way, Lekki Phase 1, Lagos", "lat": 6.4474, "lng": 3.4706 },
    "item": { "type": "parcel", "weight": 2 },
    "expiresAt": "2026-12-13T10:15:00.000Z",
    "used": false,
    "deliveryId": null,
    "createdAt": "2026-12-12T10:15:00.000Z",
    "settlement": {
      "gateway": "paystack",
      "subaccount": "ACCT_8f4s1eq7ml6rlzj",
      "riderrAmount": 1630,
      "riderrAmountKobo": 163000,
      "bearer": "account",
      "note": "..."
    }
  }
}
```

`settlement` tells your checkout how to split the shopper's payment so Riderr gets exactly this fee ([section 9](#9-paying-riderr-split-payments)). It's `null` until you connect your gateway in the portal.

**What to do with it:**
- **Show `fee.amount`** as the delivery line of the order, and add it to the total.
- **Save `quoteId` with the order.** You need it in step 2.
- **Split the payment** as `settlement` says when the shopper pays ([section 9](#9-paying-riderr-split-payments)).
- **Validity:** a quote lasts **24 hours** (`expiresAt`) and can be used for **one** order. If the shopper changes the address, get a new quote.
- **Pricing:** fees use road distance, exactly as in the Riderr app. Pickup and drop-off must be at least 100 m apart (`LOCATIONS_TOO_CLOSE`), and at most 100 km by road.

`GET /quotes/:quoteId` returns a quote again.

---

## 5. Step 2: send the paid order

Once the shopper has paid, send the order with the payment's reference. Send it **from your payment-confirmed handler**, not before.

```http
POST /deliveries
Idempotency-Key: ORD-1001
```

```json
{
  "quoteId": "6b1d2e...",
  "payment": { "reference": "T685312322670591" },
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
| `payment.reference` | Yes, in live mode | The reference of the shopper's payment on your gateway (Paystack `reference`, Flutterwave `tx_ref`). Riderr checks with your gateway that it's paid and that Riderr's share is at least the fee, before anything is dispatched. One payment pays for one delivery. Not needed in test mode |
| `recipient.name`, `recipient.phone` | Yes | The person receiving the parcel. Riderr texts them the drop-off code |
| `merchantOrderRef` | No | Your own order number. It's shown on webhooks and lists, and you can search by it |
| `item.description` | No | What the rider is carrying |
| `item.value` | No | The value in naira, for Riderr's records |
| `dropoff.instructions`, `pickup.instructions` | No | Notes for the rider |

**Response (201):** the [delivery](#the-delivery-object), with its handover codes:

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
      "pickup": { "code": "482913", "qr": "RIDERR|6b1d3f...|P|482913", "who": "Your staff give this to the rider at pickup" },
      "dropoff": { "code": "105377", "qr": "RIDERR|6b1d3f...|D|105377", "who": "The recipient gives this to the rider on arrival (we text it to them)" }
    },
    "...": "rest of the delivery object"
  }
}
```

**Using the codes:**
- **Pickup code:** print it on the packing slip, or show it in your staff dashboard. The rider must enter it (or scan the `qr` text) to collect the item.
- **Drop-off code:** Riderr texts it to `recipient.phone`. You can also put it in your order confirmation. Tell your shopper to give it only once the parcel is in their hands.
- **Getting them again:** `GET /deliveries/:id/codes` returns both codes, and whether each has been used.

Riderr starts finding a rider straight away. If no rider is free nearby, Riderr's team is alerted and keeps trying.

---

## 6. Step 3: follow the delivery

### Statuses

| `status` | Meaning |
|---|---|
| `searching` | Riderr is looking for a rider |
| `assigned` | A rider accepted and is on the way to your pickup. `rider` is filled in |
| `picked_up` | The rider has the parcel (pickup code checked) |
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

A delivery that is `delayed`, `delivered`, `cancelled` or `failed` can't be cancelled (`409 CANNOT_CANCEL`). The response is the updated delivery, and `cancellation.fee` shows any fee, which is added to your [billing](#9-paying-riderr-split-payments). If the status changed while you were cancelling, you get `409 STATUS_CHANGED`; get the delivery again and decide.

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

## 9. Paying Riderr: split payments

Riderr's delivery fee is taken from the shopper's payment by **your own payment gateway**, which pays it straight into Riderr's bank account. You never have to send Riderr money for deliveries.

### Set up (once)

In the developer portal, open **Settlement** and connect your gateway: Paystack or Flutterwave, with your **live secret key**.
- Riderr stores the key encrypted and uses it only to check payments made to Riderr and to read Riderr's settlements. It's never shown again.
- Riderr creates a **subaccount** on your gateway account for Riderr's bank account. By default it gets **nothing**: only payments that name Riderr's share, as each quote says, pay Riderr.
- If your gateway doesn't let Riderr create the subaccount, create it yourself in your gateway dashboard with Riderr's bank details (shown in the portal), and enter its code.

### At checkout

Each quote's `settlement` says how to split. Use the quote the shopper is paying for.

**Paystack** (initialize the transaction with a subaccount; amounts in kobo):

```js
await paystack.post("/transaction/initialize", {
  email: shopper.email,
  amount: orderTotalKobo,                                   // goods + delivery fee
  subaccount: quote.settlement.subaccount,                  // Riderr
  transaction_charge: orderTotalKobo - quote.settlement.riderrAmountKobo, // what you keep
  bearer: "account",                                        // you pay Paystack's fee
  reference: "ORD-1001-PAY",
});
```

**Flutterwave** (pass the subaccounts exactly as given):

```js
await flw.post("/payments", {
  tx_ref: "ORD-1001-PAY",
  amount: orderTotal,                                       // naira
  currency: "NGN",
  subaccounts: quote.settlement.subaccounts,                // [{ id, transaction_charge_type: "flat_subaccount", transaction_charge: fee }]
  customer: { email: shopper.email },
  redirect_url: "https://your-shop.example.com/paid",
});
```

Then send the order with `payment.reference` ([step 2](#5-step-2-send-the-paid-order)). Riderr asks your gateway before dispatching:

| Check | If it fails |
|---|---|
| The payment exists on your account | `402 PAYMENT_NOT_FOUND` |
| It's successful | `402 PAYMENT_NOT_SUCCESSFUL` (send the order once it's paid) |
| It's in naira | `402 PAYMENT_CURRENCY` |
| It was split to Riderr, with at least the fee | `402 SPLIT_MISSING` / `402 SPLIT_TOO_SMALL` (`fee`, `riderrShare` included) |
| It wasn't used for another delivery | `409 PAYMENT_ALREADY_USED` |
| Riderr could reach your gateway | `503 GATEWAY_UNAVAILABLE`: retry with the same `Idempotency-Key` |

A refused order creates nothing, and its quote can still be used. To check a payment by hand, use the portal's payment checker.

**Flutterwave:** its payment check doesn't show the split, so Riderr checks the payment there and confirms Riderr's share when Flutterwave settles it.

### After the order

- **Settlement:** your gateway pays Riderr's share to Riderr's bank on its normal schedule. Riderr matches every fee with those settlements; the portal's **Settlements** list shows each delivery's fee and whether it has arrived.
- **Cancelling:** you refund your shopper yourself. Riderr keeps the [cancellation fee](#7-cancelling), if any, and owes you back the rest of the delivery fee; it shows as a credit in the portal's billing.
- **Riders** are paid by Riderr as for any delivery.

### Billing instead (by agreement)

Riderr can agree to bill some businesses instead, for example for orders paid in cash. Then an order sent without `payment.reference` is accepted, its fee is added to what you owe, and you pay Riderr by bank transfer. New orders are refused with `402 CREDIT_LIMIT_REACHED` once you reach your credit limit. Without that agreement, live orders need a split payment: `402 SETTLEMENT_NOT_SET_UP` until you connect your gateway.

**Failed deliveries:** what is charged for a failed delivery isn't settled yet. Riderr will contact you about each one.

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
| 400 | `PAYMENT_REQUIRED` | Live order without `payment.reference` |
| 401 | `API_KEY_REQUIRED`, `INVALID_API_KEY` | No key, or a wrong or replaced key |
| 402 | `SETTLEMENT_NOT_SET_UP` | Connect your payment gateway in the portal (Settlement) |
| 402 | `PAYMENT_NOT_FOUND`, `PAYMENT_NOT_SUCCESSFUL`, `PAYMENT_CURRENCY` | The payment isn't on your gateway, isn't paid, or isn't in naira |
| 402 | `SPLIT_MISSING`, `SPLIT_TOO_SMALL` | The payment wasn't split to Riderr, or Riderr's share is less than the fee (`fee`, `riderrShare`) |
| 402 | `CREDIT_LIMIT_REACHED` | Billed businesses only: pay your balance to send more orders (`owed`, `inProgressFees`, `creditLimit` included) |
| 403 | `LIVE_NOT_APPROVED` | Live key used before Riderr approved your business |
| 403 | `MERCHANT_SUSPENDED`, `MERCHANT_REJECTED` | Account stopped; contact Riderr |
| 403 | `TEST_MODE_ONLY` | Simulate called with a live key |
| 404 | `PICKUP_LOCATION_NOT_FOUND`, `QUOTE_NOT_FOUND`, `DELIVERY_NOT_FOUND`, `NOT_FOUND` | Not found (or belongs to the other mode) |
| 409 | `QUOTE_ALREADY_USED` | The quote was used for another order (`deliveryId` included) |
| 409 | `PAYMENT_ALREADY_USED` | The payment already paid for another delivery (`deliveryId` included) |
| 409 | `GATEWAY_KEY_REJECTED` | Your gateway refused the key you connected: connect it again |
| 409 | `IDEMPOTENCY_KEY_REUSED` | The key was used for an order with a different quote |
| 409 | `CANNOT_CANCEL`, `STATUS_CHANGED`, `INVALID_TRANSITION` | The delivery's status doesn't allow it |
| 410 | `QUOTE_EXPIRED` | Older than 24 hours: get a new quote |
| 422 | `ADDRESS_NOT_FOUND` | The drop-off address couldn't be found: send `lat`/`lng` |
| 429 | `RATE_LIMITED` | Too many requests |
| 503 | `GATEWAY_UNAVAILABLE` | Riderr couldn't reach your gateway to check the payment. Retry with the same `Idempotency-Key` |
| 500 | `SERVER_ERROR` | Something went wrong at Riderr. Safe to retry `POST /deliveries` with the same `Idempotency-Key` |

---

## 11. Going live checklist

- [ ] Quotes are requested from your **server**, and requested again when the address changes.
- [ ] Your gateway is connected in the portal, and your checkout splits each payment as the quote's `settlement` says.
- [ ] The order is sent only **after** payment is confirmed, with `payment.reference` and your order ID as the `Idempotency-Key`.
- [ ] `QUOTE_EXPIRED` (re-quote and ask the shopper to confirm), the split errors (`SPLIT_MISSING`, `SPLIT_TOO_SMALL`: fix your checkout) and `GATEWAY_UNAVAILABLE` (retry) are handled.
- [ ] One real live payment checked with the portal's payment checker before launch.
- [ ] The pickup code reaches the staff who hand over parcels.
- [ ] Your webhook endpoint checks the signature, answers fast, and ignores duplicate `id`s.
- [ ] You've run a full test delivery: `assigned`, `picked_up`, `delivered`, plus a cancellation.
- [ ] Your live key and webhook secret are stored as server secrets, not in code.
