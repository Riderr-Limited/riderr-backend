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
8. [Fee calculator, rates and commission](#8-fee-calculator-rates-and-commission)
9. [Billing](#9-billing)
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
  "cacNumber": "RC1234567",
  "billingMode": "prepaid",
  "billingPeriod": "monthly"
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
| `billingMode` | Optional. `prepaid` (default) or `postpaid`: how the business pays Riderr. No approval needed; it can be changed later in [Billing settings](#billing-settings) |
| `billingPeriod` | Optional. `weekly` or `monthly` (default): the postpaid invoice period |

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
    "billingMode": "prepaid",
    "billingPeriod": "monthly",
    "paymentTermsDays": 7,
    "commission": { "type": "percent", "value": 10 },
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
| `GET /merchant/deliveries/:deliveryId/codes?mode=` | The delivery code and its QR (see below). Behind a "Show delivery code" button |
| `POST /merchant/deliveries/:deliveryId/cancel?mode=` | `{ "reason" }`. Same rules and fees as the API |

Each delivery has the same JSON as the Merchant API: see [The delivery object](MERCHANT_API.md#the-delivery-object).

**Codes response.** Merchant deliveries have one code, the delivery code. There is no pickup code: the rider collects from the shop without one.

```json
{
  "success": true,
  "data": {
    "dropoff": { "code": "105377", "qr": "RIDERR|6b1d3f...|D|105377", "who": "The recipient gives this to the rider on arrival (we text it to them)" },
    "dropoffVerified": false
  }
}
```

- **`qr`:** draw it as a QR code. The rider scans it, or types the 6 digits, on arrival.
- **`dropoffVerified`:** whether the rider has used the code. It is always `false` in test mode.
- **Errors:** `404 NO_CODES` if a delivery has no code (rare; contact Riderr).

**Cancel dialog:** show the fee before confirming.
- `searching`: free.
- `assigned`: 10% of `fee.amount`.
- `picked_up`: 20%.

Other statuses can't be cancelled: hide the button.

**Suggested list columns:** `merchantOrderRef`, `referenceId`, `status` (as a coloured chip), recipient, drop-off address, `fee.amount`, rider name, and `timeline.createdAt`.

**Deliveries are created only through the Merchant API,** by the merchant's website. The portal doesn't create them.

---

## 8. Fee calculator, rates and commission

### `POST /merchant/quotes`

The same body as the API's [`POST /quotes`](MERCHANT_API.md#4-step-1-get-the-delivery-fee-at-checkout): `{ pickupLocationId?, dropoff: { address, lat, lng }, item?: { type, weight }, commission? }`.

It always makes a **test** quote, so it never affects live data, and returns Riderr's fee (`fee`), the merchant's commission (`merchantCommission`), what the shopper pays (`shopperTotal`), the distance and the time. Use it for a "What will my shoppers pay?" tool with a map. Errors are the same as the API's, e.g. `LOCATIONS_TOO_CLOSE` or `PICKUP_REQUIRED`.

### `GET /merchant/pricing`

The rates Riderr prices merchant deliveries with (read-only). Show them on the fee calculator page.

```json
{
  "success": true,
  "data": {
    "method": "haversine",
    "baseFare": 200,
    "pricePerKm": 50,
    "minimumFare": 300,
    "pricePerKg": 20,
    "freeWeightKg": 0,
    "itemSurcharges": { "parcel": 0, "document": 0, "fragile": 100, "electronic": 150, "perishable": 80, "furniture": 200 },
    "distanceMultiplier": 1,
    "minDistanceMeters": 100,
    "maxDistanceKm": 100,
    "roundTo": 10,
    "averageSpeedKmh": 20,
    "updatedAt": "..."
  }
}
```

Fee = max(`minimumFare`, `baseFare` + km × `pricePerKm` + kg above `freeWeightKg` × `pricePerKg` + item surcharge), rounded up to `roundTo`. km = straight-line distance × `distanceMultiplier`.

### `GET /merchant/commission` and `PUT /merchant/commission`

The merchant's own commission, added on top of Riderr's fee in every quote (the merchant keeps it; Riderr charges only its fee).

```json
{ "type": "percent", "value": 10 }
```

| `type` | `value` |
|---|---|
| `none` | ignored (0) |
| `fixed` | Naira per delivery, 0 to 1,000,000 |
| `percent` | % of Riderr's fee, 0 to 100 |

`PUT` returns the saved setting. `400 VALIDATION_FAILED` for anything else. A quote can override it with its own `commission`.

**Screen:** a "Your commission" card with the choice (None / Fixed amount / Percentage), the value, and an example: "On a ₦1,630 delivery your shopper pays ₦1,793 (Riderr ₦1,630 + you ₦163)."

---

## 9. Billing

Live mode only. The merchant collects delivery fees from its shoppers, and pays Riderr in one of two ways (`billingMode`). **The merchant chooses** at sign-up or in [Billing settings](#billing-settings), with no approval. An admin can also change it, and lock it:

- **Riderr Prepaid** (`prepaid`, the default): the merchant **funds its delivery wallet first**, online, on this screen. Each successful delivery is deducted automatically. With too little balance, new live orders are refused with `402 INSUFFICIENT_BALANCE`.
- **Riderr Postpaid** (`postpaid`): the merchant sends deliveries without paying upfront. Riderr records each charge, and at the end of each billing period (`billingPeriod`: weekly or monthly) issues an **invoice**, due `paymentTermsDays` later. An overdue invoice stops new live orders (`402 INVOICE_OVERDUE`).

Show the screen for the merchant's mode: **Wallet** (prepaid) or **Invoices** (postpaid). Both show the statement.

### Billing settings

**`GET /merchant/billing/settings`**

```json
{ "success": true, "data": { "billingMode": "prepaid", "billingPeriod": "monthly", "paymentTermsDays": 7, "creditLimit": 0, "billingLocked": false } }
```

**`PUT /merchant/billing/settings`** with `{ "billingMode"?: "prepaid" | "postpaid", "billingPeriod"?: "weekly" | "monthly" }`. The change applies at once, with no approval.

- **Response:** the settings plus the [billing summary](#get-merchantbilling), and a `message` to show (e.g. "You're now on postpaid: deliveries are invoiced at the end of each billing period.").
- **Switching to postpaid:** invoicing starts from that moment. Any prepaid balance left is used against the first charges.
- **Switching back to prepaid:** only once nothing is owed. Otherwise `409 BALANCE_OUTSTANDING` with `owed`: pay first (`POST /billing/payments` with `{}`), then switch.
- **Riderr-only settings:** `paymentTermsDays` and `creditLimit` can only be set by Riderr. Sending them returns `400 VALIDATION_FAILED`.
- **Locked:** when `billingLocked` is `true`, Riderr has fixed the settings, and changes return `403 BILLING_LOCKED`. Disable the form and show "Set by Riderr. Contact Riderr to change it."

The account also has `billingLocked`.

**Screen:** a "How you pay" card with two choices, each with its description:
- **Prepaid:** "Fund your delivery wallet, and each delivery is deducted automatically."
- **Postpaid:** "Send deliveries now, and get an invoice every week or month."

For postpaid, add a Weekly / Monthly choice.

### `GET /merchant/billing`

```json
{
  "success": true,
  "data": {
    "mode": "prepaid",
    "owed": -12750,
    "balance": 12750,
    "available": 7860,
    "currency": "NGN",
    "totals": { "deliveryFees": 18400, "deliveriesCharged": 11, "cancellationFees": 350, "settled": 31500, "adjustments": 0 },
    "inProgress": { "orders": 3, "fees": 4890 },
    "creditLimit": 0,
    "creditAvailable": null
  }
}
```

**Prepaid (`mode: "prepaid"`):**
- **`balance`:** the money paid in and not yet used. Show it big, as "Balance".
- **`available`:** what new deliveries can still use, after setting aside the fees of deliveries in progress (`inProgress.fees`). Those fees are charged when each delivery is delivered; a delivery that is cancelled or fails frees its fee again (minus any cancellation fee).
- **Low balance:** when `available` is lower than a typical delivery fee, show a warning with a **Top up** button: "New deliveries will be refused until you top up."

**Postpaid (`mode: "postpaid"`):** the response also has `postpaid`:

```json
"postpaid": {
  "period": "monthly",
  "paymentTermsDays": 7,
  "currentPeriod": { "charges": 18400, "deliveries": 11, "invoiceOn": "2027-01-01T00:00:00.000Z" },
  "invoicesDue": 26000,
  "overdue": 0,
  "openInvoices": 1
}
```

- **`currentPeriod`:** charges so far this period, invoiced on `invoiceOn` (midnight, Lagos time). Show "This month so far: ₦18,400 (11 deliveries). Invoice on 1 Jan."
- **`invoicesDue`:** what's outstanding on issued invoices; **`overdue`:** the part past its due date. When `overdue` > 0, show a red banner: "Your invoice is overdue. New deliveries are paused until it's paid." with **Pay now**.
- **`owed`:** everything not yet paid (invoices + current period). A negative number is credit in the merchant's favour.
- **`creditLimit`:** New merchants start at ₦100,000; Riderr can change it. 0 means no limit. `creditAvailable` is `null` when there's no limit.

### Invoices (postpaid)

**`GET /merchant/billing/invoices?status=open|overdue|paid&page=&limit=`**: newest first.

```json
{
  "id": "6b30...",
  "number": "INV-20261201-1A2B3C",
  "periodStart": "2026-10-31T23:00:00.000Z",
  "periodEnd": "2026-11-30T23:00:00.000Z",
  "issuedAt": "2026-12-01T00:05:00.000Z",
  "dueDate": "2026-12-08T00:05:00.000Z",
  "totals": { "deliveries": 11, "deliveryFees": 18400, "cancellationFees": 350, "adjustments": 0 },
  "total": 18750,
  "amountPaid": 0,
  "amountDue": 18750,
  "status": "open",
  "paidAt": null,
  "currency": "NGN"
}
```

`status`: `open`, `overdue` (open and past `dueDate`) or `paid`. Dates are UTC; periods run from midnight Lagos time (23:00 UTC the day before).

**`GET /merchant/billing/invoices/:invoiceId`**: the same, plus `charges`: the statement entries on it (each delivery fee, cancellation fee, adjustment). Show it as the invoice page, with a **Download / Print** button (print the page) and **Pay**.

**Pay an invoice:** `POST /merchant/billing/payments` with `{ "invoiceId": "6b30..." }` (see below): the amount is what's due on it. Payments are applied to the **oldest** invoice first. Errors: `409 INVOICE_PAID`, `404 INVOICE_NOT_FOUND`.

`inProgress` is the live deliveries not delivered yet, in both modes.

### Paying online (top up / pay now)

The merchant pays by card, bank transfer or USSD on Flutterwave's checkout page. The balance updates **by itself** once Flutterwave confirms the payment. No one at Riderr needs to record it.

**1. Start the payment: `POST /merchant/billing/payments`**

```json
{ "amount": 20000, "redirectUrl": "https://developers.riderr.ng/billing" }
```

| Field | Notes |
|---|---|
| `amount` | Naira, ₦100 to **₦100,000** per payment. Leave it out to pay what is owed (only when `owed` > 0; at most ₦100,000 in one payment) |
| `invoiceId` | Postpaid: pay what's due on this invoice (instead of `amount`). An invoice over ₦100,000 is paid in parts: each payment covers up to ₦100,000, then pay again |
| `redirectUrl` | Optional: the portal page Flutterwave sends the merchant back to. It must be on the portal's own address (`DEVELOPER_PORTAL_URL`); `localhost` works outside production. Default: `<DEVELOPER_PORTAL_URL>/billing` |

Response `201`:

```json
{
  "success": true,
  "data": {
    "id": "6b2a...",
    "reference": "RMB-1765534500000-9F3A1C2B",
    "amount": 20000,
    "currency": "NGN",
    "status": "pending",
    "checkoutUrl": "https://checkout.flutterwave.com/v3/hosted/pay/...",
    "channel": null,
    "paidAt": null,
    "failureReason": null,
    "createdAt": "..."
  }
}
```

**2. Send the merchant to `checkoutUrl`** (same tab: `window.location.href = checkoutUrl`).

**3. Back on the portal**, Flutterwave adds `?status=...&tx_ref=RMB-...&transaction_id=...` to `redirectUrl`. Don't trust `status` in the URL: call

**`GET /merchant/billing/payments/:reference`** with the `tx_ref`. It asks Flutterwave and returns `{ payment, billing }`:
- `payment.status: "successful"`: show "Payment received" and the new `billing.balance`.
- `"pending"`: show "Waiting for confirmation…" and call again every 5 seconds for up to a minute. Bank transfers can take a few minutes; the balance still updates by itself later.
- `"failed"` or `"expired"`: show `failureReason` and a "Try again" button (start a new payment).

**`GET /merchant/billing/payments?status=&page=&limit=`** lists the merchant's online payments, newest first (same object). `checkoutUrl` is only filled in while a payment is `pending`, so the merchant can go back and finish it.

Errors: `400 VALIDATION_FAILED` (amount or `redirectUrl`), `404 NOT_FOUND` (unknown reference), `502 PAYMENT_UNAVAILABLE` (Flutterwave couldn't open a checkout: "Try again in a few minutes").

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
| `settlement` | − | A payment from the merchant: online (`description: "Online payment"`, `paymentReference` is the `RMB-...` reference) or recorded by Riderr (`paymentReference`, `paidAt`) |
| `adjustment` | + or − | A correction by Riderr (`note` says why) |

`type` can list several, e.g. `delivery_fee,cancellation_fee`; `from` and `to` are dates (`YYYY-MM-DD`). Show a running total, or just the `balance` (prepaid) or `owed` (postpaid) from `/billing` at the top.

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
| 404 | `INVOICE_NOT_FOUND` | Invoices |
| 409 | `INVOICE_PAID` | Paying an invoice that's already paid |
| 409 | `BALANCE_OUTSTANDING` | Switching to prepaid while owing (`owed` included) |
| 403 | `BILLING_LOCKED` | Changing billing settings Riderr has locked |
| 502 | `PAYMENT_UNAVAILABLE` | Top up / pay now |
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
- [ ] Deliveries: list with filters, detail with the rider's location (refresh every 30 s), the delivery code and QR behind a button, cancel showing the fee first.
- [ ] Fee calculator showing Riderr's fee, the commission and the shopper total; the current rates; the commission setting.
- [ ] Billing: for `prepaid`, the wallet balance, `available`, a low-balance warning and **Top up**; for `postpaid`, the current period, invoices (list, detail, **Pay**), the overdue banner. The statement and the list of online payments (live only).
- [ ] After checkout, the billing page reads `tx_ref` from the URL and calls `GET /merchant/billing/payments/:reference` until it isn't `pending` (max 1 minute).

**Errors**
- [ ] Show `message` from every error; branch on `code` where section 10 says so.
- [ ] `429 RATE_LIMITED` on sign-up: "Too many attempts, try again in a few minutes."

**Test before release**
- [ ] Log in with the demo merchant (`npm run seed-demo-merchant`) and click through every screen.
- [ ] Follow [MERCHANT_API.md §8](MERCHANT_API.md#8-test-mode) with a test key: quote → delivery → simulate assigned, picked_up, delivered. The webhooks arrive at a webhook.site URL, and every screen of the portal shows the delivery.
