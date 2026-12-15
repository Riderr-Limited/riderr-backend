# Admin API: merchant pricing, billing and invoices

The admin-panel endpoints for merchant pricing, prepaid and postpaid billing, and invoices. Other admin endpoints are in [ADMIN_API.md](ADMIN_API.md).

- **Base:** `/api/admin/partners`
- **Auth:** `Authorization: Bearer <JWT>` of a user with `role: "admin"`.
- **Success:** `{ "success": true, "data": ... }`. Lists also return `pagination: { total, page, limit, pages }`. `limit` defaults to 20.
- **Error:** `{ "success": false, "code": "...", "message": "..." }`. Branch on `code` and show `message`.
- **Money:** naira, as plain numbers. **Dates:** ISO 8601, in UTC. Billing periods run in Lagos time, so display dates in Africa/Lagos.

## Endpoints at a glance

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/pricing` | Current merchant delivery rates |
| `PATCH` | `/pricing` | Change rates |
| `GET` | `/pricing/preview?km=&weight=&itemType=` | Fee preview with the current rates |
| `PATCH` | `/:partnerId/approve` | Approve a merchant (optionally override its billing) |
| `PATCH` | `/:partnerId/billing` | Change a merchant's billing (prepaid or postpaid, period, terms, limit, lock) |
| `GET` | `/billing/summary` | What every merchant owes or holds |
| `GET` | `/invoices` | All merchants' invoices |
| `GET` | `/invoices/:invoiceId` | One invoice with its charges |
| `GET` | `/:partnerId/invoices` | One merchant's invoices |
| `POST` | `/:partnerId/invoices` | Invoice a merchant now |
| `GET` | `/:partnerId/ledger` | A merchant's statement |
| `GET` | `/:partnerId/payments` | A merchant's online payments |
| `POST` | `/:partnerId/settlements` | Record a payment made outside the portal |
| `POST` | `/:partnerId/adjustments` | Add an extra charge or a credit |

The billing-summary, ledger, payments, settlements and adjustments endpoints already existed. Their sections below say what has changed.

---

## 1. Merchant pricing

> **City rate cards come first.** A pickup inside a city's rate card area (Kano motorcycles: minimum ₦1,500, ₦800 base including 3 km, then ₦150/km) is priced with that card, for both the customer app and merchants. Endpoints: `/api/admin/pricing/rate-cards`, documented in [RATE_CARDS_API.md](RATE_CARDS_API.md). The merchant rates in this section apply only outside every card's area; the merchant distance settings (`distanceMultiplier`, `minDistanceMeters`, `maxDistanceKm`, `averageSpeedKmh`) apply everywhere.

Merchant API deliveries are priced by **straight-line distance**, using the rates below. The customer app keeps its own pricing.

```text
km  = straight-line distance × distanceMultiplier
fee = max(minimumFare,
          baseFare
          + km × pricePerKm
          + max(0, weight − freeWeightKg) × pricePerKg
          + itemSurcharges[itemType])
fee is then rounded up to a multiple of roundTo
```

### `GET /pricing`

Returns the current rates.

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
    "updatedAt": "2026-12-14T10:00:00.000Z",
    "updatedBy": "65f0..."
  }
}
```

### `PATCH /pricing`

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
| `itemSurcharges` | 0 – 1,000,000 each | Keys: `parcel`, `document`, `fragile`, `electronic`, `perishable`, `furniture`. Send only the ones you change |
| `distanceMultiplier` | 1 – 3 | Multiplies the straight-line km. 1 = pure straight line; about 1.3 approximates road distance |
| `minDistanceMeters` | 0 – 10,000 | Closer than this, the quote fails with `LOCATIONS_TOO_CLOSE` |
| `maxDistanceKm` | 1 – 2,000 | Further than this (after the multiplier), the quote fails with `DISTANCE_TOO_LONG` |
| `roundTo` | 1 – 1,000 | The fee is rounded up to a multiple of this |
| `averageSpeedKmh` | 1 – 200 | Used for the delivery time estimate |

- **Success:** the updated rates, in the same shape as `GET`.
- **Timing:** new quotes use the new rates within 30 seconds. Quotes already given keep their fee.
- **Error:** an unknown field or a value out of range returns `400 VALIDATION_FAILED`, and the message names the field.

### `GET /pricing/preview?km=10&weight=2&itemType=fragile`

Shows what a delivery would cost with the current rates.

| Query | Notes |
|---|---|
| `km` | Required. Straight-line km, 0 to 2,000 |
| `weight` | Kg. Default 1 |
| `itemType` | Default `parcel` |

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

**UI:** a "Merchant pricing" page with:
- a form for every rate, with a **Save** button that sends the `PATCH`;
- a preview panel (km, weight and item type inputs) that calls `/pricing/preview`. It uses the saved rates, so save first to preview a change.

---

## 2. Merchant billing settings

**Merchants choose prepaid or postpaid themselves**, at sign-up or in the portal, with no admin approval. You can change it for any merchant at any time. With `billingLocked: true`, only admins can change it.

Each merchant uses one of two billing modes:
- **Prepaid** (the default). The merchant tops up a wallet in the developer portal, and each delivery is paid from it. When the balance is too low, new live orders are refused.
- **Postpaid.** Charges are recorded as they happen. An invoice is issued at the end of each weekly or monthly period, due `paymentTermsDays` later. While any invoice is overdue, new live orders are refused.

### `PATCH /:partnerId/approve`

The approve endpoint (which already existed) now accepts billing fields.

```json
{ "billingMode": "postpaid", "billingPeriod": "monthly", "paymentTermsDays": 7, "creditLimit": 0, "billingLocked": false, "note": "Signed agreement" }
```

All fields are optional. Without `billingMode`, the merchant keeps the mode it chose itself. The merchant is emailed: prepaid merchants are told to top up, postpaid merchants are told their invoice period and terms.

### `PATCH /:partnerId/billing`

```json
{ "billingMode": "postpaid", "billingPeriod": "weekly", "paymentTermsDays": 3, "creditLimit": 50000, "billingLocked": true }
```

| Field | Values | Default |
|---|---|---|
| `billingMode` | `prepaid` or `postpaid` | `prepaid` |
| `billingPeriod` | `weekly` (Monday to Sunday) or `monthly` (calendar month), in Lagos time | `monthly` |
| `paymentTermsDays` | Whole number, 0 to 90: how many days after an invoice is issued it falls due | `7` |
| `creditLimit` | Naira. 0 = no limit (postpaid only) | `100000` |
| `billingLocked` | `true`: the merchant can no longer change its own mode or period (it gets `403 BILLING_LOCKED`). `false`: it can again | `false` |

- **Body:** send at least one field. Sending none returns `400 VALIDATION_FAILED`.
- **Switching to postpaid:** invoicing starts from that moment. Earlier charges are never invoiced.
- **Mode changed:** the merchant gets a notification and an email.
- **Unlike merchants, admins can switch a merchant that owes money to prepaid.** The debt then reduces its wallet balance, so it has to top up past it before sending live orders.

```json
{
  "success": true,
  "data": {
    "billingMode": "postpaid",
    "billingPeriod": "weekly",
    "paymentTermsDays": 3,
    "mode": "postpaid",
    "owed": 0,
    "currency": "NGN",
    "totals": { "deliveryFees": 0, "deliveriesCharged": 0, "cancellationFees": 0, "settled": 0, "adjustments": 0 },
    "balance": 0,
    "available": null,
    "inProgress": { "orders": 0, "fees": 0 },
    "billingLocked": true,
    "creditLimit": 50000,
    "creditAvailable": 50000,
    "postpaid": {
      "period": "weekly",
      "paymentTermsDays": 3,
      "currentPeriod": { "charges": 0, "deliveries": 0, "invoiceOn": "2026-12-20T23:00:00.000Z" },
      "invoicesDue": 0,
      "overdue": 0,
      "openInvoices": 0
    }
  }
}
```

### Merchant detail: `GET /:partnerId`

The merchant detail now also includes:
- `billingMode`, `billingPeriod`, `paymentTermsDays` and `billingLocked`;
- `commission: { type, value }`, the merchant's own commission setting. This is what the merchant adds on top of Riderr's fee and keeps; Riderr charges only its fee;
- `billing`, the summary shown above (with `postpaid` for postpaid merchants).

**UI:** a "Billing" card on the merchant page:
- a Prepaid / Postpaid toggle and a **Lock** switch ("Only Riderr can change this");
- for Postpaid only: Period (Weekly or Monthly), Payment terms (days) and Credit limit;
- figures: wallet balance for prepaid; current period, outstanding and overdue for postpaid.

---

## 3. Billing summary: `GET /billing/summary`

This endpoint already existed. It returns `totalOwed`, `merchantsOwing`, and `merchants: [{ partnerId, businessName, status, owed, billingMode, creditLimit, lastEntryAt }]`, sorted by most owed first. A negative `owed` is prepaid money held in the merchant's wallet.

---

## 4. Invoices

Invoices are issued automatically within an hour after a postpaid merchant's period ends (the job runs at 5 minutes past each hour). The merchant gets an email and a notification when an invoice is issued, and one reminder when it becomes overdue.

### The invoice object

```json
{
  "id": "6b30...",
  "partnerId": "6a10...",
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

| Field | Meaning |
|---|---|
| `status` | `open`, `overdue` (open and past `dueDate`) or `paid` |
| `periodEnd` | The period ends just before this time. For the last day, show `periodEnd` minus 1 ms in Lagos time |
| `amountPaid` / `amountDue` | Updated automatically by payments, oldest invoice first |

### `GET /invoices?partnerId=&status=&page=&limit=`

All merchants' invoices, newest first. Each item also has `businessName`.

| Query | Values |
|---|---|
| `status` | `open`, `overdue` or `paid`, comma-separated for more than one. Leave it out for all. `status=overdue` gives the list of invoices to chase |
| `partnerId` | Only this merchant's invoices |
| `page`, `limit` | Default 1 and 20, at most 100 |

```json
{
  "success": true,
  "pagination": { "total": 1, "page": 1, "limit": 20, "pages": 1 },
  "data": [ { "id": "6b30...", "businessName": "Kabuga Foods", "number": "INV-20261201-1A2B3C", "...": "the invoice fields" } ]
}
```

### `GET /invoices/:invoiceId`

One invoice, with `charges`: the statement entries on it.

```json
{
  "success": true,
  "data": {
    "id": "6b30...",
    "...": "the invoice fields",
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

### `GET /:partnerId/invoices?status=&page=&limit=`

One merchant's invoices, with the same filters. Use it for the invoices tab on the merchant page.

### `POST /:partnerId/invoices`

Invoices everything not invoiced yet, immediately (for example when an agreement ends or before switching a merchant back to prepaid). The body is empty.

- **Success:** `201`, with the invoice and its `charges`.
- **Errors:** `409 NOT_POSTPAID` if the merchant is prepaid; `409 NOTHING_TO_INVOICE` if there are no charges to invoice.

---

## 5. Payments, settlements and adjustments

### `GET /:partnerId/payments?status=&page=`

The merchant's online payments: wallet top-ups and invoice payments. Each has `reference` (`RMB-...`), `amount`, `status` (`pending`, `successful`, `failed` or `expired`), `channel`, `paidAt` and `failureReason`. Successful payments are added to the ledger, and applied to invoices, automatically.

### `GET /:partnerId/ledger?type=&from=&to=&page=`

Returns `{ billing, entries }`. Entry types are `delivery_fee`, `cancellation_fee`, `settlement` and `adjustment`.

### `POST /:partnerId/settlements`

Records a payment the merchant made **outside the portal**, such as a bank transfer. **Changed:** it now also marks the merchant's invoices as paid, oldest first.

```json
{ "amount": 18750, "paymentReference": "GTB-TRF-0042", "paidAt": "2026-12-05T10:00:00Z", "note": "Invoice INV-20261201-1A2B3C" }
```

- **`amount`:** more than 0. Other fields are optional.
- **Success:** `201`, with `{ entry, billing }`. The merchant is notified.
- **Don't record online payments here:** they're added automatically.

### `POST /:partnerId/adjustments`

**Changed:** for postpaid merchants, adjustments now appear on the next invoice.

```json
{ "amount": 1630, "note": "Failed delivery RID-... (agreed charge)", "deliveryId": "6a99..." }
```

- **`amount`:** positive is an extra charge, negative is a credit (for example a waived fee).
- **`note`:** required.
- **`deliveryId`:** optional. An unknown ID returns `404 DELIVERY_NOT_FOUND`.
- **Success:** `201`, with `{ entry, billing }`.

---

## 6. Errors

| HTTP | Code | When |
|---|---|---|
| 400 | `VALIDATION_FAILED` | Bad or unknown pricing field, bad billing setting, bad `status` filter, bad preview `km` or `weight` |
| 400 | `INVALID_ID` | A malformed `partnerId` or `invoiceId` |
| 404 | `MERCHANT_NOT_FOUND` | Unknown merchant |
| 404 | `INVOICE_NOT_FOUND` | Unknown invoice |
| 404 | `DELIVERY_NOT_FOUND` | An adjustment's `deliveryId` doesn't exist |
| 409 | `NOT_POSTPAID` | Tried to invoice a prepaid merchant |
| 409 | `NOTHING_TO_INVOICE` | No charges to invoice |

Merchants see these errors when creating live orders. They're useful context for support:

| HTTP | Code | Meaning |
|---|---|---|
| 402 | `INSUFFICIENT_BALANCE` | Prepaid: the wallet is too low |
| 402 | `INVOICE_OVERDUE` | Postpaid: an invoice is past due |
| 402 | `CREDIT_LIMIT_REACHED` | Postpaid: the credit limit has been reached |

---

## 7. Admin screens checklist

- [ ] **Merchant pricing page:** the rates form and a preview panel.
- [ ] **Approve dialog:** shows the merchant's chosen mode; optionally override it (plus period, terms, credit limit, lock).
- [ ] **Merchant page, Billing card:** the mode toggle, the settings, the Lock switch, and the figures for that mode.
- [ ] **Merchant page, Invoices tab:** the list, invoice detail, and an **Invoice now** button.
- [ ] **Merchant page, money actions:** **Record payment** (settlement) and **Add adjustment**.
- [ ] **Invoices page (all merchants):** a status filter (default: overdue), the business name, and a link to the merchant.
- [ ] **Billing summary page:** who owes and who holds a prepaid balance.
