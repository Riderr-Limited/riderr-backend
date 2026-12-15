# Pricing, commission, prepaid and postpaid: API changes

Only what's new or changed. Everything else is unchanged; see the full docs:
- [MERCHANT_API.md](MERCHANT_API.md): the Merchant API used by the merchant's server.
- [DEVELOPER_PORTAL_API.md](DEVELOPER_PORTAL_API.md): the developer portal.
- [ADMIN_API.md](ADMIN_API.md): the admin panel.

**Base URLs**

| App | Base | Auth |
|---|---|---|
| Developer portal (merchant) | `/api/merchant` | `Authorization: Bearer <accessToken>` of a `merchant` user |
| Admin panel | `/api/admin/partners` | `Authorization: Bearer <JWT>` of an `admin` user |
| Merchant API (merchant's server) | `/api/partner/v1` | `Authorization: Bearer sk_live_...` / `sk_test_...` |

**Responses.** A success looks like `{ "success": true, "data": ... }`. Lists also return `pagination: { total, page, limit, pages }`.

**Errors.** An error looks like `{ "success": false, "code": "...", "message": "...", ...extra fields }`:
- Branch on `code`.
- Show `message` to the user.

**Money and dates.** Money is in naira, as plain numbers. Dates are ISO 8601 in UTC.

---

## Contents

1. [Quotes: new fields](#1-quotes-new-fields) (portal fee calculator and the Merchant API)
2. [Portal: commission](#2-portal-commission)
3. [Portal: rates](#3-portal-rates)
4. [Portal: billing (prepaid and postpaid)](#4-portal-billing), including [choosing prepaid or postpaid](#choosing-prepaid-or-postpaid)
5. [Portal: invoices](#5-portal-invoices)
6. [Portal: paying](#6-portal-paying)
7. [Admin: pricing](#7-admin-pricing)
8. [Admin: billing settings](#8-admin-billing-settings)
9. [Admin: invoices](#9-admin-invoices)
10. [New error codes](#10-new-error-codes)
11. [Screens checklist](#11-screens-checklist)

---

## 1. Quotes: new fields

These endpoints have new fields:
- `POST /api/merchant/quotes`: the portal fee calculator. It always makes a test quote.
- `POST /api/partner/v1/quotes`: the Merchant API.

Merchant deliveries are now priced by **straight-line distance**.

**City rate cards:** a pickup inside a city's rate card area (Kano motorcycles: **minimum ₦1,500**) is priced with that card, for both merchants and the customer app. Then `pricingMethod` is `rate_card`, and `fee.breakdown` also has `pickupDifficultyCharge`, `trafficAllowance`, `serviceCharge`, `includedKm`, `chargeableKm`, `subtotal`, `demandMultiplier`, `calculatedFare`, `roundingAdjustment`, `minimumFare`, `minimumAdjustment` and `rateCard: { city, vehicleType }`. `GET /api/merchant/pricing` also returns `rateCards`. Full details: [RATE_CARDS_API.md](RATE_CARDS_API.md).

### Request: new optional `commission`

```json
{
  "pickupLocationId": "6a1f...",
  "dropoff": { "address": "12 Zoo Road, Kano", "lat": 11.98, "lng": 8.53 },
  "item": { "type": "fragile", "weight": 2 },
  "commission": { "type": "fixed", "value": 300 }
}
```

| Field | Notes |
|---|---|
| `commission` | Optional. Overrides the merchant's saved commission for this quote only. It takes one of these forms:<br>• `{ "type": "fixed", "value": 300 }`: naira, 0 to 1,000,000<br>• `{ "type": "percent", "value": 10 }`: % of Riderr's fee, 0 to 100<br>• `{ "type": "none" }`<br>Leave it out to use the saved setting. |
| `item.type` | Must be one of `parcel` (default), `document`, `fragile`, `electronic`, `perishable` or `furniture`. Anything else returns `400 VALIDATION_FAILED`. |

### Response: new fields

```json
{
  "success": true,
  "data": {
    "quoteId": "6b2c...",
    "livemode": false,
    "fee": {
      "amount": 1630,
      "currency": "NGN",
      "breakdown": {
        "baseFare": 200,
        "distanceFare": 1290,
        "weightFare": 40,
        "itemSurcharge": 100,
        "minimumApplied": false
      }
    },
    "merchantCommission": { "type": "fixed", "value": 300, "amount": 300 },
    "shopperTotal": 1930,
    "distanceKm": 25.8,
    "pricingMethod": "haversine",
    "estimatedDurationMin": 78,
    "pickup": { "...": "unchanged" },
    "dropoff": { "...": "unchanged" },
    "item": { "type": "fragile", "weight": 2 },
    "expiresAt": "...",
    "used": false,
    "deliveryId": null,
    "createdAt": "..."
  }
}
```

| New field | Meaning | Show it as |
|---|---|---|
| `fee.amount` | Riderr's fee: what Riderr charges the merchant | "Riderr fee" |
| `fee.breakdown.minimumApplied` | `true` when the minimum fare was used instead of the calculation | A "Minimum fare" tag |
| `merchantCommission.amount` | The merchant's commission in naira (for `percent`, the computed amount). The merchant keeps it | "Your commission" |
| `shopperTotal` | `fee.amount` + `merchantCommission.amount` | "Shopper pays": **this is the delivery line at checkout** |
| `pricingMethod` | `"haversine"` (straight line) | Optional |

**Deliveries.** Delivery objects (from `GET /deliveries` and `GET /deliveries/:id`, in both the portal and the API) have a new number field, `merchantCommission`, taken from the quote.

**Distance errors.** Both are `400`:
- `LOCATIONS_TOO_CLOSE`: pickup and drop-off are less than 100 m apart.
- `DISTANCE_TOO_LONG`: they are more than 100 km apart.

---

### Delivery code (no pickup code)

Merchant deliveries now have **only a delivery code**. There is no pickup code: the rider collects from the shop without one, and the recipient gives the rider the delivery code (or the rider scans its QR) on arrival.

- **`codes` on create** (`POST /deliveries`) and **`GET /deliveries/:id/codes`** return `{ dropoff: { code, qr, who } }`, with no `pickup`.
- **The codes endpoint** (`GET /deliveries/:id/codes`) also returns `dropoffVerified`.
- **QR:** draw `qr` as a QR image on the order confirmation page, and in the portal behind a "Show delivery code" button.
- **Rider app:** merchant deliveries have `handover.pickupCodeRequired: false`. Skip the pickup code screen and call `POST /deliveries/:id/start` with `{}`.

---

## 2. Portal: commission

### `GET /api/merchant/commission`

```json
{ "success": true, "data": { "type": "percent", "value": 10 } }
```

### `PUT /api/merchant/commission`

```json
{ "type": "percent", "value": 10 }
```

| `type` | `value` |
|---|---|
| `none` | ignored, saved as 0 |
| `fixed` | naira per delivery, 0 to 1,000,000 |
| `percent` | % of Riderr's fee, 0 to 100 |

**Success:** returns the saved setting, in the same shape as `GET`.

**Error:** a bad type or value returns `400 VALIDATION_FAILED`.

The account object (`GET /api/merchant/account`) also has `commission: { type, value }`.

**UI:**
- A radio group: None / Fixed amount (₦) / Percentage (%).
- A number input for the value.
- A live example: "On a ₦1,630 delivery your shopper pays ₦1,793 (Riderr ₦1,630 + you ₦163)."

---

## 3. Portal: rates

### `GET /api/merchant/pricing`

This is read-only. It returns the rates merchant deliveries are priced with.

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
    "updatedAt": "2026-12-14T10:00:00.000Z"
  }
}
```

**How the fee is calculated:**

```text
km  = straight-line distance × distanceMultiplier
fee = max(minimumFare,
          baseFare
          + km × pricePerKm
          + max(0, weight − freeWeightKg) × pricePerKg
          + itemSurcharges[itemType])
fee is then rounded up to a multiple of roundTo
```

Show it as a "Delivery rates" card next to the fee calculator.

---

## 4. Portal: billing

### `GET /api/merchant/billing`

The account object now has these billing fields:
- `billingMode`: `prepaid` or `postpaid`;
- `billingPeriod`: `weekly` or `monthly`;
- `paymentTermsDays`: for example 7.

Use `data.mode` to choose which screen to show.

**Prepaid** (`mode: "prepaid"`). Show a **Wallet** screen.

```json
{
  "success": true,
  "data": {
    "mode": "prepaid",
    "owed": -18500,
    "currency": "NGN",
    "totals": { "deliveryFees": 31500, "deliveriesCharged": 20, "cancellationFees": 0, "settled": 50000, "adjustments": 0 },
    "balance": 18500,
    "available": 15240,
    "inProgress": { "orders": 2, "fees": 3260 },
    "creditLimit": 0,
    "creditAvailable": null
  }
}
```

| Field | Show it as |
|---|---|
| `balance` | "Wallet balance" |
| `available` | "Available for new deliveries": the balance minus the fees of deliveries in progress |
| `inProgress` | "₦3,260 reserved for 2 deliveries in progress" |
| (button) | **Top up**, which calls `POST /billing/payments` with `{ amount }` (see [§6](#6-portal-paying)) |

When `available` is low, show a warning: "Top up to keep sending deliveries."

**Postpaid** (`mode: "postpaid"`). Show an **Invoices** screen. The response also has a `postpaid` object.

```json
{
  "success": true,
  "data": {
    "mode": "postpaid",
    "owed": 44400,
    "balance": -44400,
    "available": null,
    "inProgress": { "orders": 1, "fees": 1630 },
    "creditLimit": 0,
    "creditAvailable": null,
    "totals": { "...": "..." },
    "postpaid": {
      "period": "monthly",
      "paymentTermsDays": 7,
      "currentPeriod": { "charges": 18400, "deliveries": 11, "invoiceOn": "2026-12-31T23:00:00.000Z" },
      "invoicesDue": 26000,
      "overdue": 0,
      "openInvoices": 1
    }
  }
}
```

| Field | Show it as |
|---|---|
| `postpaid.currentPeriod` | "This month so far: ₦18,400 (11 deliveries). Invoice on 1 Jan." `invoiceOn` is midnight Lagos time, so display it in Africa/Lagos time. |
| `postpaid.invoicesDue` | "Outstanding on invoices" |
| `postpaid.overdue` | If it is above 0, show a red banner: "Your invoice is overdue. New deliveries are paused until it's paid." with a **Pay now** button. |
| `owed` | "Total unpaid": the invoices plus the current period |
| `creditLimit` / `creditAvailable` | Only if `creditLimit` is above 0 |

The statement (`GET /api/merchant/billing/ledger`) is unchanged and works in both modes.

### Choosing prepaid or postpaid

**Merchants choose for themselves, with no admin approval.** An admin can still change it, and lock it.

**At sign-up:** `POST /api/merchant/signup` accepts two optional fields:
- `billingMode`: `prepaid` (default) or `postpaid`;
- `billingPeriod`: `weekly` or `monthly` (default).

Approval keeps the merchant's choice.

#### `GET /api/merchant/billing/settings`

```json
{
  "success": true,
  "data": { "billingMode": "prepaid", "billingPeriod": "monthly", "paymentTermsDays": 7, "creditLimit": 0, "billingLocked": false }
}
```

#### `PUT /api/merchant/billing/settings`

```json
{ "billingMode": "postpaid", "billingPeriod": "weekly" }
```

Both fields are optional, but send at least one. The change applies immediately.

**Response (200):** the settings, plus the billing summary from above, plus a `message` to show.

```json
{
  "success": true,
  "message": "You're now on postpaid: deliveries are invoiced at the end of each billing period.",
  "data": {
    "billingMode": "postpaid",
    "billingPeriod": "weekly",
    "paymentTermsDays": 7,
    "creditLimit": 0,
    "billingLocked": false,
    "mode": "postpaid",
    "owed": 0,
    "postpaid": { "...": "as above" }
  }
}
```

**Rules:**
- **Switching to postpaid:** invoicing starts from that moment. Any wallet balance left is used against the first charges.
- **Switching back to prepaid:** only allowed once nothing is owed. Otherwise the response is `409 BALANCE_OUTSTANDING`, with `owed`. Offer **Pay now** (`POST /billing/payments` with `{}`), then let the merchant switch.
- **Riderr-only settings:** `paymentTermsDays` and `creditLimit` can only be set by Riderr. Sending them returns `400 VALIDATION_FAILED`.
- **Locked settings:** `billingLocked: true` means Riderr has fixed the settings. Changes return `403 BILLING_LOCKED`.

`GET /api/merchant/account` also returns `billingLocked`.

**UI:** a "How you pay" card with two choices:
- **Prepaid:** "Fund your delivery wallet, and each delivery is deducted automatically."
- **Postpaid:** "Send deliveries now, and get an invoice every week or month." Shown with a Weekly / Monthly choice.

When `billingLocked` is true:
- disable the card;
- show "Set by Riderr. Contact Riderr to change it."

Add the same choice to the sign-up form.

---

## 5. Portal: invoices

These are for postpaid merchants. A prepaid merchant gets an empty list.

### `GET /api/merchant/billing/invoices?status=&page=&limit=`

| Query | Values |
|---|---|
| `status` | `open`, `overdue` or `paid`. Combine them with commas, e.g. `open,overdue`. Leave it out for all. |
| `page`, `limit` | Default 1 and 20 |

```json
{
  "success": true,
  "pagination": { "total": 3, "page": 1, "limit": 20, "pages": 1 },
  "data": [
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
  ]
}
```

**Fields:**
- `status`: `open`, `overdue` (still open and past `dueDate`) or `paid`.
- `periodEnd`: the period ends just before this moment. Show the last day as `periodEnd` minus 1 ms, in Lagos time.

**Table columns:** Number, Period, Issued, Due, Total, Paid, Due now, Status (badge), and a **Pay** button when `amountDue` is above 0.

### `GET /api/merchant/billing/invoices/:invoiceId`

This returns the same invoice plus `charges`, the statement lines on it.

```json
{
  "success": true,
  "data": {
    "id": "6b30...",
    "number": "INV-20261201-1A2B3C",
    "...": "same fields as the list",
    "charges": [
      {
        "id": "6b31...",
        "type": "delivery_fee",
        "amount": 1630,
        "currency": "NGN",
        "description": "Delivery RID-...",
        "deliveryId": "6a99...",
        "referenceId": "RID-...",
        "merchantOrderRef": "ORDER-1042",
        "paymentReference": null,
        "paidAt": null,
        "note": null,
        "createdAt": "..."
      }
    ]
  }
}
```

`charges[].type` is one of:
- `delivery_fee`;
- `cancellation_fee`;
- `adjustment`: positive is an extra charge, negative is a credit.

**Invoice page:**
- a header with the number, period, issue date, due date and status;
- a table of the charges, with columns Date, Order ref, Description, Amount;
- the totals;
- **Pay** and **Print** buttons (use `window.print()`).

**Errors:**
- `404 INVOICE_NOT_FOUND`;
- `400 INVALID_ID`.

---

## 6. Portal: paying

### `POST /api/merchant/billing/payments`

The endpoint already existed. It now also accepts `invoiceId`.

| Body | Use |
|---|---|
| `{ "amount": 20000 }` | Prepaid top-up, or any amount |
| `{ "invoiceId": "6b30..." }` | Postpaid: pay what's due on this invoice, up to ₦100,000 per payment (larger invoices are paid in parts) |
| `{}` | Pay what is owed, up to ₦100,000 (only when `owed` is above 0) |
| `redirectUrl` (optional, with any of the above) | Where Flutterwave sends the merchant back. It must be on the portal's address. |

**Response (201):**

```json
{
  "success": true,
  "data": {
    "id": "...",
    "reference": "RMB-...",
    "amount": 18750,
    "currency": "NGN",
    "status": "pending",
    "checkoutUrl": "https://checkout.flutterwave.com/...",
    "channel": null,
    "paidAt": null,
    "failureReason": null,
    "createdAt": "..."
  }
}
```

**Limit: ₦100,000 per online payment.** Set `max="100000"` on the top-up input. For more, the merchant pays several times, or pays by bank transfer and Riderr records it.

**Flow:**
1. Redirect the merchant to `checkoutUrl`.
2. On return, the merchant lands on `<DEVELOPER_PORTAL_URL>/billing?tx_ref=RMB-...&status=...` (or on your `redirectUrl`, with `tx_ref` added by Flutterwave). If `DEVELOPER_PORTAL_URL` isn't set on the server and you sent no `redirectUrl`, the merchant sees a simple Riderr page with the result instead. Poll `GET /api/merchant/billing/payments/:reference` until `status` is `successful` or `failed`.
3. Then refresh the billing summary and the invoices.

Payments are applied to the **oldest** open invoice first, so the invoice shows as `paid` by itself.

**Errors:**

| HTTP | Code | When |
|---|---|---|
| 409 | `INVOICE_PAID` | Nothing is due on that invoice |
| 404 | `INVOICE_NOT_FOUND` | The invoice doesn't exist |
| 400 | `VALIDATION_FAILED` | `amount` is outside ₦100 to ₦100,000 |
| 502 | `PAYMENT_UNAVAILABLE` | Flutterwave is down |

---

## 7. Admin: pricing

### `GET /api/admin/partners/pricing`

This returns the rates object from [§3](#3-portal-rates), plus `updatedBy` (an admin user id).

### `PATCH /api/admin/partners/pricing`

Send only the fields you want to change.

```json
{ "pricePerKm": 60, "minimumFare": 400, "itemSurcharges": { "fragile": 300 }, "distanceMultiplier": 1.3 }
```

| Field | Range | Meaning |
|---|---|---|
| `baseFare` | 0 – 1,000,000 | Naira charged on every delivery |
| `pricePerKm` | 0 – 100,000 | Naira per km |
| `minimumFare` | 0 – 1,000,000 | The lowest fee |
| `pricePerKg` | 0 – 100,000 | Naira per kg above `freeWeightKg` |
| `freeWeightKg` | 0 – 1,000 | Kilograms included in the fee |
| `itemSurcharges` | 0 – 1,000,000 each | `{ parcel, document, fragile, electronic, perishable, furniture }`. Send only the ones you change. |
| `distanceMultiplier` | 1 – 3 | Multiplies the straight-line km. 1.3 is about road distance. |
| `minDistanceMeters` | 0 – 10,000 | Below this, the quote fails with `LOCATIONS_TOO_CLOSE` |
| `maxDistanceKm` | 1 – 2,000 | Above this, the quote fails with `DISTANCE_TOO_LONG` |
| `roundTo` | 1 – 1,000 | The fee is rounded up to a multiple of this |
| `averageSpeedKmh` | 1 – 200 | Used for the time estimate |

**Success:** returns the updated rates. New quotes use them within 30 seconds; existing quotes keep their fee.

**Errors:** an unknown field or a value out of range returns `400 VALIDATION_FAILED`.

### `GET /api/admin/partners/pricing/preview?km=10&weight=2&itemType=fragile`

This shows what a delivery would cost at the current rates. Use it as a live preview on the pricing form.
- `km`: straight-line km, required.
- `weight`: kg, default 1.
- `itemType`: default `parcel`.

```json
{
  "success": true,
  "data": {
    "straightLineKm": 10,
    "chargedKm": 13,
    "weight": 2,
    "itemType": "fragile",
    "fee": {
      "baseFare": 200,
      "distanceFare": 650,
      "weightFare": 40,
      "itemSurcharge": 100,
      "minimumApplied": false,
      "totalFare": 990,
      "currency": "NGN"
    }
  }
}
```

---

## 8. Admin: billing settings

Merchants pick prepaid or postpaid themselves (see [§4](#choosing-prepaid-or-postpaid)). Admins can override it on any merchant, and lock it. Two endpoints take the billing settings:
- `PATCH /api/admin/partners/:partnerId/approve`. Body: `{ billingMode?, billingPeriod?, paymentTermsDays?, creditLimit?, note? }`.
- `PATCH /api/admin/partners/:partnerId/billing`. Body: `{ billingMode?, billingPeriod?, paymentTermsDays?, creditLimit? }`. Send at least one field.

| Field | Values | Default |
|---|---|---|
| `billingMode` | `prepaid` or `postpaid` | `prepaid` |
| `billingPeriod` | `weekly` (Monday to Sunday) or `monthly` (calendar month), Lagos time | `monthly` |
| `paymentTermsDays` | whole number, 0 to 90: how many days after the invoice is issued it is due | 7 |
| `creditLimit` | naira, 0 = no limit | 100000 |
| `billingLocked` | `true`: the merchant can't change its own settings; `false`: it can again | `false` |

Switching to `postpaid` starts recording charges for invoicing from that moment.

**`PATCH /billing` response:**

```json
{
  "success": true,
  "data": {
    "billingMode": "postpaid",
    "billingPeriod": "weekly",
    "paymentTermsDays": 3,
    "mode": "postpaid",
    "owed": 0,
    "...": "the billing summary from §4, with postpaid"
  }
}
```

The merchant detail (`GET /:partnerId`) now includes `billingMode`, `billingPeriod`, `paymentTermsDays` and `commission: { type, value }`. Its `billing` object includes the `postpaid` block.

**UI:** on the merchant page, add a "Billing" form with:
- a Prepaid / Postpaid toggle;
- shown only when Postpaid is selected: Period (Weekly / Monthly), Payment terms (days) and Credit limit.

---

## 9. Admin: invoices

Invoices are issued automatically within an hour after a period ends. The merchant is emailed when an invoice is issued, and once more if it becomes overdue.

### `GET /api/admin/partners/invoices?partnerId=&status=&page=&limit=`

This lists the invoices of all merchants, newest first. Each item has the invoice fields from [§5](#5-portal-invoices), plus `partnerId` and `businessName`.
- `status=overdue` gives the list of invoices to chase.
- `partnerId` limits the list to one merchant.

### `GET /api/admin/partners/invoices/:invoiceId`

This returns one invoice with its `charges`, plus `partnerId`.

### `GET /api/admin/partners/:partnerId/invoices?status=&page=`

This lists one merchant's invoices. Use it on the merchant detail page.

### `POST /api/admin/partners/:partnerId/invoices`

This invoices everything not invoiced yet, immediately (for example when an agreement ends). The body is empty.

**Success:** `201`, with the invoice and its `charges`.

**Errors:**
- `409 NOT_POSTPAID`: the merchant is prepaid.
- `409 NOTHING_TO_INVOICE`: there's nothing to invoice.

**Recording a bank transfer.** Use the existing `POST /:partnerId/settlements` with `{ amount, paymentReference?, paidAt?, note? }`. It now also marks invoices as paid, oldest first.

**Billing a failed delivery or waiving a fee.** Use the existing `POST /:partnerId/adjustments`. The adjustment goes on the next invoice.

---

## 10. New error codes

| HTTP | Code | Where | Extra fields | What to do |
|---|---|---|---|---|
| 402 | `INVOICE_OVERDUE` | Creating a live order (API) | `invoiceId`, `invoiceNumber`, `amountDue`, `dueDate` | Postpaid. Show "Invoice X is overdue" with a link to pay it. |
| 402 | `INSUFFICIENT_BALANCE` | Creating a live order (API) | `balance`, `inProgressFees`, `available`, `fee`, `topUpNeeded` | Prepaid. Show "Top up ₦{topUpNeeded}". |
| 402 | `CREDIT_LIMIT_REACHED` | Creating a live order (API) | `owed`, `inProgressFees`, `creditLimit` | Postpaid with a limit. Ask the merchant to pay. |
| 409 | `INVOICE_PAID` | `POST /billing/payments` | | Refresh the invoice. |
| 404 | `INVOICE_NOT_FOUND` | Invoice endpoints | | |
| 409 | `NOT_POSTPAID` | Admin `POST /:partnerId/invoices` | | |
| 409 | `NOTHING_TO_INVOICE` | Admin `POST /:partnerId/invoices` | | |
| 400 | `DISTANCE_TOO_LONG` | Quotes | | The drop-off is too far. |
| 409 | `BALANCE_OUTSTANDING` | `PUT /billing/settings` (to prepaid) | `owed` | Pay first, then switch. |
| 403 | `BILLING_LOCKED` | `PUT /billing/settings` | | Riderr has fixed the settings. |

Example:

```json
{
  "success": false,
  "code": "INVOICE_OVERDUE",
  "message": "Invoice INV-20261201-1A2B3C (₦18,750) was due on 8 Dec 2026. Pay it in the Riderr developer portal to send more deliveries.",
  "invoiceId": "6b30...",
  "invoiceNumber": "INV-20261201-1A2B3C",
  "amountDue": 18750,
  "dueDate": "2026-12-08T00:05:00.000Z"
}
```

---

## 11. Screens checklist

**Developer portal**
- [ ] Fee calculator: Riderr fee, the commission, **shopper pays**, and a "Minimum fare" tag. Optionally a per-quote commission override.
- [ ] "Delivery rates" card (`GET /pricing`).
- [ ] "Your commission" settings (`GET`/`PUT /commission`).
- [ ] "How you pay" choice (`GET`/`PUT /billing/settings`), also on the sign-up form; disabled when `billingLocked`.
- [ ] Billing, switched on `mode`:
  - [ ] Prepaid: wallet balance, available, in progress, low-balance warning, **Top up**.
  - [ ] Postpaid: current period, outstanding, overdue banner, **Pay now**, and the invoice list.
- [ ] Invoice detail page with the charges, **Pay** and **Print**.
- [ ] Payment return page: poll the payment, then refresh the billing summary and invoices.
- [ ] Deliveries list and detail: show `merchantCommission`, and the delivery code with its QR (no pickup code).
- [ ] Top-up form: ₦100 to ₦100,000.

**Admin panel**
- [ ] Merchant pricing page: a form for all the rates and a live preview (`/pricing/preview`).
- [ ] Merchant billing form: mode, period, terms, credit limit and a **Lock** switch (on approval and on the merchant page).
- [ ] Invoices page for all merchants, with a status filter (default view: overdue).
- [ ] Merchant page: an invoices tab and an "Invoice now" button.
