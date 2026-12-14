# Developer portal API

**Written for:** Riderr's frontend engineers building the merchant developer portal.

The developer portal is where online shops sign up, get their API keys, set up pickup locations and webhooks, watch their deliveries, and see what they owe Riderr. This doc lists every endpoint the portal needs, grouped by screen.

To try the backend flow end to end before the portal exists, see [TESTING.md](TESTING.md).

**Demo login.** Ask a backend developer for the demo merchant's login, so you can see every screen without signing up. They create it with `npm run seed-demo-merchant`, which prints the email, the password and a test API key. The account has a verified email and one pickup location, and works in test mode only. With `-- --approve` it's approved for live mode too; use that only on a staging database, because live deliveries go to real riders.

Merchants' own developers integrate with the **Merchant API**, documented separately in [MERCHANT_API.md](MERCHANT_API.md). Link to it from the portal ("Docs"). Admin screens for approving merchants are in [ADMIN_API.md §15](ADMIN_API.md#15-merchants).

## Conventions

- **Base URL:** `https://riderr-backend.onrender.com/api`. Portal endpoints are under `/merchant`; login uses the normal `/auth` endpoints. Example: `https://riderr-backend.onrender.com/api/merchant/account`.
- **Auth:** `Authorization: Bearer <accessToken>` of a user with `role: "merchant"`.
  - No or a bad token returns `401`.
  - A logged-in non-merchant gets `403`.
- **Success:** `{ "success": true, "data": ... }`. Some responses add a `message` to show the user. Lists add `pagination: { total, page, limit, pages }` and take `?page=` and `?limit=`.
- **Errors:** `{ "success": false, "code": "...", "message": "..." }`. Show `message`, and branch on `code`.
- **Money:** in naira (NGN).
- **Times:** ISO 8601, UTC.
- **Mode:** most screens show either **test** or **live** data. Put a test/live switch in the header, and pass `?mode=test` or `?mode=live` (the default is `test`).
- **CORS:** the browser only allows the portal to call the API from an approved address. `http://localhost:3000`, `:3001` and `:5173` work for local development. For the deployed portal, set `DEVELOPER_PORTAL_URL` on Render to its exact address (e.g. `https://developers.riderr.ng`, no trailing slash) and redeploy.

## Screens

1. [Sign up, verify, log in](#1-sign-up-verify-log-in)
2. [Home / onboarding checklist](#2-home--onboarding-checklist)
3. [Business details](#3-business-details)
4. [API keys](#4-api-keys)
5. [Pickup locations](#5-pickup-locations)
6. [Webhooks](#6-webhooks)
7. [Deliveries](#7-deliveries)
8. [Fee calculator](#8-fee-calculator)
9. [Settlement and billing](#9-settlement-and-billing)
10. [Error codes](#10-error-codes)
11. [Build checklist](#11-build-checklist)

---

## 1. Sign up, verify, log in

### `POST /merchant/signup` (no login)

```json
{
  "businessName": "Ada Fashion",
  "contactName": "Ada Obi",
  "email": "ada@adafashion.ng",
  "phone": "08012345678",
  "password": "atleast8chars",
  "website": "https://adafashion.ng",
  "businessAddress": "1 Allen Avenue, Ikeja, Lagos",
  "cacNumber": "RC1234567"
}
```

| Field | Rules |
|---|---|
| `businessName`, `contactName` | Required |
| `email` | Required. This is the login |
| `phone` | Required. Nigerian number |
| `password` | Required. At least 8 characters |
| `website` | Optional. A full URL with `https://` |
| `businessAddress`, `cacNumber` | Optional. Riderr uses them to approve the business, so encourage merchants to fill them in |

**Response (201):** `data.user`, `data.merchant` (the [account](#get-merchantaccount)) and `nextStep: "verify_email"`. No tokens are returned: a 6-digit code is emailed.

**Errors:** `400 VALIDATION_FAILED`; `409 ACCOUNT_EXISTS` if the email or phone is already used by any Riderr account. Sign-up is limited to 10 tries per 15 minutes (`429 RATE_LIMITED`).

### Then the normal auth endpoints

| Step | Endpoint | Body |
|---|---|---|
| Verify the email | `POST /auth/verify-email` | `{ "email", "token": "123456" }` |
| Code expired (10 min) | `POST /auth/resend-verification` | `{ "email" }` |
| Log in | `POST /auth/login` | `{ "email", "password" }`. Returns `accessToken`, `refreshToken`, `user` |
| Refresh | `POST /auth/refresh` | `{ "refreshToken" }` |
| Forgot password | `POST /auth/forgot-password`, then `POST /auth/reset-password` | As in the website |
| Log out | `POST /auth/logout` | |

After login, check `user.role === "merchant"`. Another kind of account (customer, rider...) can't use the portal: tell them to sign up separately with a different email and phone.

Until the email is verified, the merchant can log in and look around, but creating keys and webhooks returns `403 EMAIL_NOT_VERIFIED`.

---

## 2. Home / onboarding checklist

### `GET /merchant/account`

```json
{
  "success": true,
  "data": {
    "id": "6b1c...",
    "businessName": "Ada Fashion",
    "contactName": "Ada Obi",
    "contactEmail": "ada@adafashion.ng",
    "contactPhone": "08012345678",
    "website": "https://adafashion.ng",
    "businessAddress": "1 Allen Avenue, Ikeja, Lagos",
    "cacNumber": "RC1234567",
    "status": "pending_review",
    "reviewNote": null,
    "reviewedAt": null,
    "suspendedReason": null,
    "liveEnabled": false,
    "keys": {
      "test": { "prefix": "sk_test_Ab3d", "last4": "x9Qz", "createdAt": "...", "lastUsedAt": "..." },
      "live": null
    },
    "webhooks": {
      "test": { "url": "https://adafashion.ng/riderr/webhook", "hasSecret": true },
      "live": { "url": null, "hasSecret": false }
    },
    "pickupLocations": [ { "id": "...", "name": "Ikeja store", "...": "see section 5" } ],
    "settlement": { "connected": true, "gateway": "paystack", "keyLast4": "x9Qz", "keyMode": "live", "subaccountCode": "ACCT_8f4s...", "subaccountCreatedByRiderr": true, "connectedAt": "...", "lastError": null },
    "allowBilled": false,
    "creditLimit": 0,
    "createdAt": "...",
    "emailVerified": true,
    "onboarding": {
      "steps": [
        { "step": "verify_email", "done": true },
        { "step": "add_pickup_location", "done": true },
        { "step": "create_test_key", "done": true },
        { "step": "set_test_webhook", "done": true },
        { "step": "riderr_approval", "done": false },
        { "step": "create_live_key", "done": false },
        { "step": "set_live_webhook", "done": false }
      ],
      "nextStep": "riderr_approval"
    }
  }
}
```

**Account `status`:** show a banner for each.

| `status` | Banner | What works |
|---|---|---|
| `pending_review` | "Riderr is reviewing your business. You can build and test now." | Test mode |
| `active` | (none) | Test and live |
| `rejected` | "Your application wasn't approved: `reviewNote`" | Nothing through the API. The portal still opens, but keys can't be created |
| `suspended` | "API access suspended: `suspendedReason`. Contact Riderr." | Nothing through the API. Deliveries already sent continue |

Show the `onboarding.steps` as a checklist, with `nextStep` highlighted. For `riderr_approval`, say there's nothing to do but wait, and that they'll get an email.

---

## 3. Business details

### `PUT /merchant/account`

Send only the fields that change: `businessName`, `contactName`, `contactPhone`, `website`, `businessAddress`, `cacNumber`. Returns the account. The email is the login and can't be changed here.

---

## 4. API keys

### `GET /merchant/keys`

`{ "test": { prefix, last4, createdAt, lastUsedAt } | null, "live": ... | null }`. Show them masked, e.g. `sk_test_Ab3d••••x9Qz`.

### `POST /merchant/keys/:mode/roll`

`:mode` is `test` or `live`. Creates the key for that mode, or replaces the old one.

```json
{
  "success": true,
  "message": "Copy this key now: it won't be shown again. Keep it on your server only.",
  "data": { "mode": "test", "secretKey": "sk_test_Ab3d...x9Qz", "prefix": "sk_test_Ab3d", "last4": "x9Qz", "createdAt": "..." }
}
```

**UI rules:**
- **Show the full key once,** in a dialog with a copy button and the warning from `message`. It can't be fetched again.
- **Confirm before replacing a key.** Say: "Your current key will stop working immediately. Your website will fail until you update it."
- **Live mode:** before approval this returns `403 LIVE_NOT_APPROVED`. Disable the live button and explain why.
- **Unverified email:** returns `403 EMAIL_NOT_VERIFIED`.

---

## 5. Pickup locations

Where riders collect parcels. Merchants need at least one before they can get quotes. The first one becomes the default.

| Endpoint | Body | Notes |
|---|---|---|
| `GET /merchant/pickup-locations` | | Active locations |
| `POST /merchant/pickup-locations` | `{ name, address, lat, lng, contactPhone, contactName?, instructions?, isDefault? }` | Returns the location (201) |
| `PUT /merchant/pickup-locations/:locationId` | Any of the same fields | |
| `DELETE /merchant/pickup-locations/:locationId` | | Removes it from the list. If it was the default, another location becomes the default |

A location:

```json
{ "id": "6b1c...", "name": "Ikeja store", "address": "1 Allen Avenue, Ikeja, Lagos", "lat": 6.6018, "lng": 3.3515,
  "contactName": "Tunde", "contactPhone": "08031112222", "instructions": "Ask at the counter", "isDefault": true }
```

**Getting the coordinates:** use a map picker or address autocomplete (Google Places). Riders navigate to `lat`/`lng`, so let the merchant drag the pin to the exact entrance.

Up to 50 locations (`400 TOO_MANY_LOCATIONS`). Show the location `id` with a copy button: developers use it as `pickupLocationId`.

---

## 6. Webhooks

One URL per mode. Riderr posts delivery updates to it (see [MERCHANT_API.md §6](MERCHANT_API.md#6-step-3-follow-the-delivery)).

### `GET /merchant/webhooks`

`{ "test": { url, hasSecret }, "live": { url, hasSecret } }`

### `PUT /merchant/webhooks/:mode`

`{ "url": "https://adafashion.ng/riderr/webhook" }`. To remove it, send `{ "url": null }`.

**Responses (200):**
- **First time for this mode:** `{ "mode": "test", "url": "https://...", "signingSecret": "whsec_..." }`, plus a `message` to show with it.
- **Changing the URL later:** `{ "mode": "test", "url": "https://...", "hasSecret": true }`. The secret stays the same.
- **Removing it:** `{ "mode": "test", "url": null }`. Events from then on show as `no_endpoint` in the log.

- **The first time** a URL is set for a mode, the response includes `signingSecret` (`whsec_...`). Show it once, with a copy button, like an API key.
- **Allowed URLs:** public `https://` addresses only. `localhost`, private IP addresses and `http://` return `400 WEBHOOK_URL_INVALID` or `WEBHOOK_URL_NOT_ALLOWED`. For local development, merchants can use a tunnel such as ngrok.
- **Live:** `403 LIVE_NOT_APPROVED` before approval.

### `POST /merchant/webhooks/:mode/secret`

Replaces the signing secret and returns `{ "mode", "signingSecret": "whsec_..." }` once (201). Confirm first: "Webhooks will be signed with the new secret straight away."

### `POST /merchant/webhooks/:mode/test`

Sends a `ping` event now and waits for the answer:

```json
{ "success": true, "data": { "delivered": false, "url": "https://...", "responseStatus": 500, "error": "Your endpoint answered HTTP 500", "eventId": "evt_..." } }
```

Show a green tick or the error. `400 WEBHOOK_NOT_SET` if there's no URL for that mode.

### `GET /merchant/webhooks/events?mode=&status=&type=&deliveryId=&page=`

The webhook log, newest first:

```json
{
  "id": "evt_6b1d40...",
  "type": "delivery.picked_up",
  "livemode": true,
  "deliveryId": "6b1d3f...",
  "sequence": 2,
  "status": "pending",
  "attempts": 2,
  "nextAttemptAt": "2026-12-12T10:45:00.000Z",
  "lastAttemptAt": "2026-12-12T10:30:00.000Z",
  "lastResponseStatus": 500,
  "lastError": "Your endpoint answered HTTP 500",
  "deliveredAt": null,
  "createdAt": "2026-12-12T10:25:00.000Z"
}
```

| `status` | Show as |
|---|---|
| `delivered` | Delivered (green) |
| `pending` | Retrying at `nextAttemptAt` (amber), or Queued if `attempts` is 0 |
| `sending` | Sending |
| `failed` | Failed after 24 h of retries (red), with a Resend button |
| `no_endpoint` | No URL was set when it happened, with a Resend button |

Filter with `status=failed,no_endpoint` for a "problems" tab.

### `POST /merchant/webhooks/events/:eventId/resend`

`:eventId` is the event's `id` (`evt_...`). Queues it to be sent again, with a fresh 24-hour retry window, and returns the event. `404 EVENT_NOT_FOUND` if it doesn't exist or is being sent right now.

---

## 7. Deliveries

All take `?mode=test|live`.

| Endpoint | Notes |
|---|---|
| `GET /merchant/deliveries?mode=&status=&merchantOrderRef=&from=&to=&page=&limit=` | Newest first. `status`: `searching`, `assigned`, `picked_up`, `delayed`, `delivered`, `cancelled`, `failed`, several comma-separated |
| `GET /merchant/deliveries/:deliveryId?mode=` | One delivery, including `rider.location` while it's on the way (refresh every 30 s on the detail screen) |
| `GET /merchant/deliveries/:deliveryId/codes?mode=` | The pickup and drop-off codes (see below). Behind a "Show codes" button |
| `POST /merchant/deliveries/:deliveryId/cancel?mode=` | `{ "reason" }`. Same rules and fees as the API |

Each delivery has the same JSON as the Merchant API: see [The delivery object](MERCHANT_API.md#the-delivery-object).

**Codes response:**

```json
{
  "success": true,
  "data": {
    "pickup": { "code": "482913", "qr": "RIDERR|6b1d3f...|P|482913", "who": "Your staff give this to the rider at pickup" },
    "dropoff": { "code": "105377", "qr": "RIDERR|6b1d3f...|D|105377", "who": "The recipient gives this to the rider on arrival (we text it to them)" },
    "pickupVerified": true,
    "dropoffVerified": false
  }
}
```

- `pickupVerified` and `dropoffVerified` (whether the rider has used each code) are returned **in live mode only**. In test mode, leave the "used" ticks out.
- Show `qr` as a QR code: riders can scan it instead of typing the code.
- `404 NO_CODES` if a live delivery has no codes (rare; contact Riderr).

**Cancel dialog:** show the fee before confirming.
- `searching`: free.
- `assigned`: 10% of `fee.amount`.
- `picked_up`: 20%.

Other statuses can't be cancelled: hide the button.

**Suggested list columns:** `merchantOrderRef`, `referenceId`, `status` (as a coloured chip), recipient, drop-off address, `fee.amount`, rider name, and `timeline.createdAt`.

**Deliveries are created only through the Merchant API,** by the merchant's website. The portal doesn't create them.

---

## 8. Fee calculator

### `POST /merchant/quotes`

The same body as the API's [`POST /quotes`](MERCHANT_API.md#4-step-1-get-the-delivery-fee-at-checkout): `{ pickupLocationId?, dropoff: { address, lat, lng }, item?: { type, weight } }`.

It always makes a **test** quote, so it never affects live data, and returns the fee, distance and time. Use it for a "What will my shoppers pay?" tool with a map. Errors are the same as the API's, e.g. `LOCATIONS_TOO_CLOSE` or `PICKUP_REQUIRED`.

---

## 9. Settlement and billing

Riderr's delivery fee is paid by **splitting the shopper's payment on the merchant's own gateway** (Paystack or Flutterwave): the gateway pays the fee straight to Riderr's bank account. The merchant connects its gateway on this screen; before each live delivery is created, Riderr checks the split with the gateway. How the merchant's checkout splits a payment is in [MERCHANT_API.md §9](MERCHANT_API.md#9-paying-riderr-split-payments).

Merchants Riderr agreed to bill (`allowBilled: true` on `/merchant/account`) can also send live orders without a split; those fees go on the ledger (billing, below). Billing is live mode only.

### `GET /merchant/settlement`

```json
{
  "success": true,
  "data": {
    "connected": true,
    "gateway": "paystack",
    "keyLast4": "x9Qz",
    "keyMode": "live",
    "subaccountCode": "ACCT_8f4s1eq7ml6rlzj",
    "subaccountCreatedByRiderr": true,
    "connectedAt": "...",
    "lastError": null,
    "riderrBank": { "bankName": "GTBank", "bankCode": "058", "accountName": "Riderr Deliveries", "accountNumber": "0123456789" },
    "canConnect": true
  }
}
```

- **Not connected:** show a "Connect your payment gateway" card. Live orders are refused (`SETTLEMENT_NOT_SET_UP`) until it's done, unless `allowBilled`.
- **`lastError`:** show it in red, e.g. the gateway refused the key; ask the merchant to connect again.
- **`riderrBank`:** shown only for merchants who create Riderr's subaccount themselves.

### `PUT /merchant/settlement`: connect

```json
{ "gateway": "paystack", "secretKey": "sk_live_...", "subaccountCode": "ACCT_..." }
```

| Field | Notes |
|---|---|
| `gateway` | `paystack` or `flutterwave` |
| `secretKey` | The **secret** key from the gateway's dashboard (Paystack `sk_live_...`, Flutterwave `FLWSECK-...`). Production refuses test keys. Use a password field; never keep it in the browser |
| `subaccountCode` | Optional. Leave it out and Riderr creates its subaccount on the merchant's account. Send it only if the merchant created Riderr's subaccount itself |

Returns the same object as `GET`. The key is never returned. Errors:
- `400 GATEWAY_KEY_REJECTED`: the gateway refused the key.
- `400 LIVE_KEY_REQUIRED`: a test key was used in production.
- `502 SUBACCOUNT_FAILED`: the gateway wouldn't let Riderr create the subaccount. Show `message`; it tells the merchant to create it with `riderrBank` and send `subaccountCode`.
- `503 SETTLEMENT_UNAVAILABLE`: Riderr's side isn't set up; contact Riderr.

Explain before the form: "Riderr uses your key only to check payments to Riderr and Riderr's settlements. It's stored encrypted."

### `DELETE /merchant/settlement`: disconnect

Forgets the key. Live orders then need billing (`allowBilled`), or are refused. Confirm first.

### `GET /merchant/settlement/check?reference=&fee=`: payment checker

For testing a checkout: the merchant enters a payment reference (and optionally the fee) and sees what Riderr sees.

```json
{ "success": true, "data": { "reference": "T6853...", "found": true, "paid": true, "status": "success", "amount": 50000, "currency": "NGN", "riderrShare": 1630, "enoughForFee": true } }
```

`riderrShare: null` means the gateway doesn't show the split (Flutterwave), so it's confirmed at settlement instead.

### `GET /merchant/settlements?status=&reference=&page=&limit=`

Each live delivery paid by split, newest first: has Riderr's fee arrived?

```json
{
  "id": "...",
  "deliveryId": "6b1d3f...",
  "referenceId": "RID-1765534500000-A1B2C3",
  "merchantOrderRef": "ORD-1001",
  "gateway": "paystack",
  "paymentReference": "T685312322670591",
  "orderAmount": 50000,
  "expectedFee": 1630,
  "verifiedShare": 1630,
  "status": "verified",
  "overdue": false,
  "paidAt": "...",
  "gatewaySettlementId": null,
  "settledAt": null,
  "settledBy": null,
  "note": null,
  "createdAt": "..."
}
```

| `status` | Show |
|---|---|
| `verified` | "Paid, on its way to Riderr" |
| `unconfirmed` | "Paid, split to be confirmed at settlement" |
| `settled` | "Settled" with `settledAt` |
| `written_off` | "Resolved by Riderr" with `note` |

`overdue: true` means it hasn't reached Riderr after a few days: show a warning ("Riderr may contact you about this payment").

### `GET /merchant/billing`

```json
{
  "success": true,
  "data": {
    "owed": 4250,
    "currency": "NGN",
    "totals": { "deliveryFees": 18400, "deliveriesCharged": 11, "cancellationFees": 350, "settled": 14500, "adjustments": 0 },
    "inProgress": { "orders": 3, "fees": 4890 },
    "creditLimit": 50000,
    "creditAvailable": 40860
  }
}
```

- **`owed`:** what the merchant owes now. A negative number is credit in the merchant's favour, e.g. the rest of a split-paid fee after a cancellation, which Riderr pays back.
- **Split-paid deliveries** don't add to `owed`: each appears in the statement as a fee and a matching `settlement` ("Paid by paystack split").
- **`inProgress`:** live deliveries not delivered yet. Their fees are charged when delivered.
- **`creditLimit`:** 0 means no limit. `creditAvailable` is `null` when there's no limit. When it's close to 0, warn: "New deliveries will be refused once you reach your limit. Pay your balance to continue."
- **How to pay (billed merchants):** say "To pay, transfer to Riderr's account and send us the reference". Get the wording and account details from the Riderr team; Riderr records the payment.

### `GET /merchant/billing/ledger?type=&from=&to=&page=&limit=`

The statement, newest first:

```json
{
  "id": "...",
  "type": "delivery_fee",
  "amount": 1630,
  "currency": "NGN",
  "description": "Delivery RID-1765534500000-A1B2C3 (order ORD-1001)",
  "deliveryId": "6b1d3f...",
  "referenceId": "RID-1765534500000-A1B2C3",
  "merchantOrderRef": "ORD-1001",
  "paymentReference": null,
  "paidAt": null,
  "note": null,
  "createdAt": "..."
}
```

| `type` | `amount` | Meaning |
|---|---|---|
| `delivery_fee` | + | A delivery was delivered |
| `cancellation_fee` | + | Cancelled after a rider was assigned |
| `settlement` | − | A payment from the merchant (`paymentReference`, `paidAt`) |
| `adjustment` | + or − | A correction by Riderr (`note` says why) |

`type` can list several, e.g. `delivery_fee,cancellation_fee`; `from` and `to` are dates (`YYYY-MM-DD`). Show a running total, or just the `owed` from `/billing` at the top.

---

## 10. Error codes

| HTTP | `code` | Where |
|---|---|---|
| 400 | `VALIDATION_FAILED` | Any form; `message` names the field |
| 400 | `INVALID_ID`, `INVALID_MODE` | Bad ID in the URL; `mode` not `test`/`live` |
| 400 | `TOO_MANY_LOCATIONS` | Pickup locations |
| 400 | `WEBHOOK_URL_INVALID`, `WEBHOOK_URL_NOT_ALLOWED`, `WEBHOOK_NOT_SET` | Webhooks |
| 401 | (no code) | Not logged in |
| 403 | (no code) | Logged in, but not a merchant account |
| 403 | `EMAIL_NOT_VERIFIED` | Keys and webhooks before email verification |
| 403 | `LIVE_NOT_APPROVED`, `MERCHANT_SUSPENDED`, `MERCHANT_REJECTED` | Live key or live webhook; account stopped |
| 404 | `MERCHANT_NOT_FOUND`, `PICKUP_LOCATION_NOT_FOUND`, `DELIVERY_NOT_FOUND`, `EVENT_NOT_FOUND`, `NO_CODES` | |
| 409 | `ACCOUNT_EXISTS` | Sign-up |
| 409 | `CANNOT_CANCEL`, `STATUS_CHANGED` | Cancel |
| 400 | `GATEWAY_KEY_REJECTED`, `LIVE_KEY_REQUIRED` | Settlement: connect |
| 409 | `SETTLEMENT_NOT_SET_UP`, `SETTLEMENT_KEY_UNREADABLE` | Payment checker before connecting; key must be connected again |
| 502 | `SUBACCOUNT_FAILED` | Settlement: connect (follow `message`) |
| 503 | `SETTLEMENT_UNAVAILABLE`, `GATEWAY_UNAVAILABLE` | Settlement: Riderr not set up, or the gateway didn't answer |
| 429 | `RATE_LIMITED` | Sign-up |

The fee calculator also returns the Merchant API's quote errors ([MERCHANT_API.md §10](MERCHANT_API.md#10-error-codes)).

---

## 11. Build checklist

Check these before releasing the portal. The backend side of each is covered by `npm test` (`tests/portal.e2e.mjs`).

**Setup**
- [ ] The API base URL comes from config: `https://riderr-backend.onrender.com/api` in production.
- [ ] The deployed portal's address is set as `DEVELOPER_PORTAL_URL` on the backend (exact address, no trailing slash), or every request is blocked by CORS. `localhost:3000`, `3001` and `5173` already work for development.

**Login**
- [ ] Sign-up → "Check your email" screen → 6-digit code → login.
- [ ] After login, refuse accounts whose `user.role` isn't `"merchant"`.
- [ ] On `401`, call `POST /auth/refresh` once, then send the user to login if that fails too.
- [ ] Unverified email: show the verify banner, and disable key and webhook buttons (`EMAIL_NOT_VERIFIED`).

**Header and home**
- [ ] A test/live switch that adds `?mode=` to every request that takes it. Disable live until `liveEnabled` is `true`.
- [ ] A status banner for `pending_review`, `rejected` and `suspended` (section 2).
- [ ] The onboarding checklist from `onboarding.steps`.

**Secrets (keys and webhook secrets)**
- [ ] Shown **once**, in a dialog with a copy button. Never stored in the browser (no localStorage).
- [ ] "Create/Roll key" sends **exactly one** request: disable the button while it runs. A second request replaces the key the user is looking at, which then fails with `INVALID_API_KEY`.
- [ ] Confirm before rolling a key or a webhook secret.

**Screens**
- [ ] Pickup locations: a map picker for `lat`/`lng`, the default star, and a copy button for the `id`.
- [ ] Webhooks: URL form, "Send test" with a green tick or the error, the event log with a "problems" filter and Resend.
- [ ] Deliveries: list with filters, detail with the rider's location (refresh every 30 s), codes behind a button, cancel showing the fee first.
- [ ] Fee calculator.
- [ ] Settlement: connect form (gateway, secret key as a password field), status card with `lastError`, disconnect with confirmation, payment checker, and the settlements list with `overdue` warnings.
- [ ] Billing: what the merchant owes (or its credit), the credit warning for billed merchants, and the statement (live only).
- [ ] Home: a "Connect your payment gateway" step when `settlement.connected` is false and `allowBilled` is false.

**Errors**
- [ ] Show `message` from every error; branch on `code` where section 10 says so.
- [ ] `429 RATE_LIMITED` on sign-up: "Too many attempts, try again in a few minutes."

**Test before release**
- [ ] Log in with the demo merchant (`npm run seed-demo-merchant`) and click through every screen.
- [ ] Follow [MERCHANT_API.md §8](MERCHANT_API.md#8-test-mode) with a test key: quote → delivery → simulate assigned, picked_up, delivered. The webhooks arrive at a webhook.site URL, and every screen of the portal shows the delivery.
