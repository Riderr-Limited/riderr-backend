# Riderr admin API: full reference

**Written for:** engineers building the Riderr admin dashboard.

Every admin endpoint, grouped by dashboard screen: what it takes, what it returns and what it changes. The rider and customer apps are documented in [RIDERR_APP_API.md](RIDERR_APP_API.md), the riderr.ng website (customers, riders, companies) in [WEB_APP_API.md](WEB_APP_API.md), and the rider side alone in [DRIVER_API.md](DRIVER_API.md).

Related docs:
- **[MERCHANT_API.md](MERCHANT_API.md)** and **[DEVELOPER_PORTAL_API.md](DEVELOPER_PORTAL_API.md):** how online shops send deliveries from their own site, and their portal. The admin side is [section 15](#15-merchants).
- **[UNASSIGNED_DELIVERY_FALLBACK_API.md](UNASSIGNED_DELIVERY_FALLBACK_API.md):** walkthrough for manually assigning a rider to an unassigned delivery.

## Conventions

- **Base URL:** `https://<your-api>/api`. Paths below start after `/api`. Most are under `/admin`; the exceptions are marked.
- **Auth:** `Authorization: Bearer <JWT>` of a user with `role: "admin"`.
  - A non-admin gets `403`; a missing or invalid token gets `401`.
  - Get a token with `POST /auth/login { "email", "password" }`.
  - Create the first admin on the server with `node scripts/createAdmin.js`.
- **Success:** `{ "success": true, "data": ... }`. Lists add `pagination: { total, page, limit, pages }`.
- **Errors:** `{ "success": false, "message": "...", "code"?: "..." }`. Show `message`.
- **IDs:** a malformed ID in any URL returns `400 INVALID_ID`.
- **`DELETE` with a body:** axios needs `axios.delete(url, { data: { ... } })`; with fetch, put the JSON in `body` as usual.
- **Money:** amounts are in naira (NGN).
- **Lists:** most take `page` (default 1), `limit` (default 20), `sortBy` (default `createdAt`) and `sortOrder` (default `desc`).
- **Boolean filters** such as `isActive=true` are compared with the string `"true"`.

## Contents

1. [Daily work queue](#1-daily-work-queue)
2. [Dashboard and analytics](#2-dashboard-and-analytics)
3. [Rider verification (KYC)](#3-rider-verification-kyc)
4. [Riders](#4-riders)
5. [Users](#5-users)
6. [Companies](#6-companies)
7. [Deliveries](#7-deliveries)
8. [Rides](#8-rides)
9. [Payments and refunds](#9-payments-and-refunds)
10. [Commission owed by riders](#10-commission-owed-by-riders)
11. [Rider payouts](#11-rider-payouts)
12. [Bonuses: challenges, peak pay, referrals](#12-bonuses-challenges-peak-pay-referrals)
13. [Support tickets and chat](#13-support-tickets-and-chat)
14. [Notifications, system and export](#14-notifications-system-and-export)
15. [Merchants](#15-merchants)
16. [Error codes](#16-error-codes)
17. [Known limitations](#17-known-limitations)

---

## 1. Daily work queue

These need a person. Put them on the dashboard home page, each with a count badge:

| Queue | Endpoint | Action |
|---|---|---|
| Riders waiting for approval | `GET /admin/kyc?status=pending_review` | Review, then approve or reject ([3](#3-rider-verification-kyc)) |
| Refunds to pay back | `GET /admin/refunds` | Refund in Flutterwave, then record it ([9](#9-payments-and-refunds)) |
| Failed payouts | `GET /admin/payouts?status=failed` | Fix the cause, then retry ([11](#11-rider-payouts)) |
| Riders owing commission | `GET /admin/commissions` | Chase, or record payments ([10](#10-commission-owed-by-riders)) |
| Deliveries with no rider | `GET /admin/deliveries?status=created` | Assign a rider ([7](#7-deliveries)) |
| Open support tickets | `GET /admin/support-tickets?status=open` | Reply ([13](#13-support-tickets-and-chat)) |
| Failed bonus withdrawals | `GET /admin/rider-withdrawals?status=failed` | Check the rider's bank account; they can retry |
| Withdrawals to check | `GET /admin/rider-withdrawals?status=unsure&kind=earnings` | Check Flutterwave, then resolve ([11](#11-rider-payouts)) |
| Merchants waiting for approval | `GET /admin/partners?status=pending_review` | Check the business, then approve or reject ([15](#15-merchants)) |
| Merchants who owe Riderr | `GET /admin/partners/billing/summary` | Chase, then record payments ([15](#15-merchants)) |
| Failed merchant deliveries | `GET /admin/deliveries?source=partner_api&status=failed` | Agree what happens with the merchant (no automatic charge) |

Admins also get push notifications for:
- every new delivery;
- each delivery still without a rider (every minute until one is assigned);
- `data.type: "payment_amount_mismatch"`: a customer paid less than the fare (see [9](#9-payments-and-refunds));
- `data.type: "payment_after_cancel"`: money arrived for a booking that was already cancelled; it's now in the refund queue.

---

## 2. Dashboard and analytics

### `GET /admin/dashboard`

**Query:** `startDate` and `endDate` (ISO dates, used together), or `period`: `7days`, `30days` (the default) or `90days`.

```json
{
  "success": true,
  "data": {
    "users": { "total": 1520, "byRole": [{ "_id": "customer", "count": 1300 }], "verified": 1400, "active": 1480, "newThisPeriod": 120 },
    "drivers": { "total": 180, "online": 42, "available": 30, "byVehicleType": [{ "_id": "bike", "count": 150 }], "topRated": [] },
    "companies": { "total": 12, "active": 10, "pending": 2 },
    "deliveries": {
      "total": 8400,
      "byStatus": [{ "_id": "delivered", "count": 7600 }],
      "thisPeriod": { "count": 950, "totalRevenue": 1900000, "avgFare": 2000 },
      "byVehicleType": [],
      "dailyStats": [{ "_id": "2026-11-30", "count": 31, "revenue": 62000 }]
    },
    "revenue": { "totalRevenue": 1900000, "platformFees": 190000, "companyRevenue": 1710000, "totalTransactions": 950, "avgTransactionValue": 2000 },
    "recentActivities": ["...the 10 latest deliveries"]
  }
}
```

### `GET /admin/analytics`

**Query:**
- `period`: as above.
- `metric`: `all` (the default), `users`, `deliveries`, `revenue` or `drivers`.

**Response:** `{ period, data }`. `data` only has the keys for the chosen `metric`: `userGrowth`, `deliveryPerformance`, `completionRate`, `revenueAnalytics` and `topDrivers`.

---

## 3. Rider verification (KYC)

Individual riders pass a NIN check, a selfie check and upload their vehicle documents (vehicle photo with the plate visible, and registration papers), then wait here for an admin. Guarantors are switched off. Company riders never appear in this queue.

### `GET /admin/kyc?status=pending_review&page=1&limit=20`

`status` is one of:
- `pending_review` (default): waiting for an admin.
- `in_progress`: still completing their steps.
- `approved`, `rejected`, `not_started` or `all`.

The oldest applications come first.

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "_id": "6b0d...",
        "userId": { "_id": "6b0c...", "name": "Amina Bello Yusuf", "email": "amina@example.com", "phone": "08012345678" },
        "vehicleType": "bike", "plateNumber": "KAN123AB",
        "kyc": { "status": "pending_review", "submittedAt": "2026-11-30T10:00:00.000Z", "nin": { "status": "passed" }, "face": { "status": "manual_review" }, "guarantors": { "status": "passed" } },
        "createdAt": "2026-11-29T09:00:00.000Z"
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 4, "pages": 1 }
  }
}
```

### `GET /admin/kyc/:driverId`

Everything needed to decide:

```json
{
  "success": true,
  "data": {
    "driver": { "id": "6b0d...", "user": { "name": "Amina Bello Yusuf", "email": "...", "phone": "..." }, "vehicleType": "bike", "plateNumber": "KAN123AB", "vehicleColor": "Red", "documents": {}, "approvalStatus": "pending", "createdAt": "..." },
    "kyc": {
      "status": "pending_review",
      "nin": { "status": "passed", "last4": "8901", "providerName": { "firstName": "AMINA", "middleName": "BELLO", "lastName": "YUSUF" }, "nameMatchScore": 1, "dateOfBirth": "1995-01-01", "attempts": 1 },
      "face": { "status": "manual_review", "livenessScore": 0.97, "matchScore": 0.71, "attempts": 1, "failureReason": "Face match was unclear. A reviewer will check it." },
      "guarantors": { "status": "passed" },
      "history": [{ "action": "nin_passed", "at": "...", "by": "..." }]
    },
    "selfieUrl": "/api/admin/kyc/6b0d.../selfie",
    "vehicle": {
      "status": "pending", "required": ["vehicle_photo", "vehicle_registration"], "missing": [],
      "documents": [ { "type": "vehicle_photo", "url": "/api/documents/6b0e...", "verified": false } ],
      "details": { "vehicleType": "bike", "plateNumber": "KAN123AB", "vehicleColor": "Red", "vehicleMake": "Bajaj", "vehicleModel": "Boxer", "vehicleYear": 2022 },
      "plate": { "status": "mismatch", "plateNumber": "KAN123AB", "vehicleName": "TOYOTA", "vehicleColor": "BLUE", "matches": { "make": false, "color": false }, "message": "...", "checkedAt": "..." }
    },
    "plate": { "status": "mismatch", "plateNumber": "KAN123AB", "...": "same as vehicle.plate" },
    "plateCheckedIsSaved": true,
    "plateNeedsAttention": true,
    "plateVerified": false,
    "guarantors": [
      { "id": "...", "name": "Musa Ibrahim", "phone": "08031110001", "relationship": "family", "address": "...", "occupation": "Teacher", "status": "confirmed", "ninLast4": "4321", "phoneVerifiedAt": "...", "confirmedAt": "...", "failureReason": null }
    ]
  }
}
```

**On the review page:**
- **NIN:** compare `kyc.nin.providerName` (the name NIMC holds) with the rider's account name.
- **Selfie scores:** `livenessScore` and `matchScore` run from 0 to 1.
- **Selfie image:** `GET /admin/kyc/:driverId/selfie` needs the auth header, so it can't go straight into an `<img>`. Fetch it as a blob, then `URL.createObjectURL(blob)`.
- **Vehicle:** open each document (`GET /api/documents/:id` with the auth header, as a blob). Check that the plate in the photo and on the papers matches `details.plateNumber`, and that the vehicle matches the type and colour.
- **Plate on the national register** (`plate`, looked up through Prembly). It never approves anything by itself:
  - **`plateVerified: true`:** show a green "matches national register" note.
  - **`plateNeedsAttention: true`:** the plate wasn't found (`not_found`), or the register's make or colour differs from what the rider entered (`mismatch`; compare `plate.vehicleName` and `plate.vehicleColor`). Look closely at the papers.
  - **`unavailable`:** the register couldn't be checked; check the papers as usual.
  - **`plateCheckedIsSaved: false`:** the last check was for a different plate than the one saved, so it says nothing about the saved plate.
  - **Queue rows** (`GET /admin/kyc`) include `kyc.vehicle.plate.status`.
- **Guarantors:** only when switched on (`KYC_REQUIRED_GUARANTORS`); the list is then included.
- **What's never shown:** the full NIN is never sent; only the last 4 digits.

### Decisions

| Endpoint | Body | Notes |
|---|---|---|
| `POST /admin/kyc/:driverId/checks/nin` or `/checks/face` | `{ "status": "passed" \| "failed", "note": "why" }` | Settle a check that's in `manual_review`, or overrule one. `note` is required |
| `POST /admin/kyc/:driverId/checks/vehicle` | `{ "status": "passed" \| "failed", "note": "why" }` | `failed` sends the rider back to re-upload (they're told `note`). `passed` verifies the vehicle documents |
| `POST /admin/kyc/:driverId/approve` | `{ "note": "optional" }` | Works only once the NIN and face checks have passed and the vehicle documents are uploaded (not rejected). Approving also marks the vehicle documents verified. The rider is notified, adds a bank account, then can work |
| `POST /admin/kyc/:driverId/reject` | `{ "reason": "required" }` | Takes the rider offline and notifies them with the reason |
| `POST /admin/kyc/:driverId/reopen` | `{ "note": "required" }` | Lets a rejected or locked-out rider (out of attempts) try again |

Each returns the updated application. Every action is recorded in `kyc.history`, with the admin and the time.

---

## 4. Riders

Riders have an `onboardingType`:
- **`individual`:** a solo rider who has gone through KYC and is paid to their own bank account.
- **`company`:** belongs to a company, which receives their pay.

### `GET /admin/drivers`

**Query (all optional):**

| Filter | Values |
|---|---|
| `isOnline`, `isAvailable`, `isActive` | `true` or `false` |
| `vehicleType` | `bike`, `car`, `van` or `truck` |
| `companyId` | A company ID |
| `search` | Text search |
| `minRating` | Lowest average rating |
| `sortBy`, `sortOrder`, `page`, `limit` | See [Conventions](#conventions) |

**Response:** riders (with `userId` and `companyId` filled in), each with `.stats`: `{ totalDeliveries, completedDeliveries, totalEarnings, avgRating, totalTips }`.

### `GET /admin/drivers/for-assignment?search=&companyId=`

A short list for "assign rider" dropdowns, without pages. `search` matches name, phone or plate number.

**Response:** `{ count, data: [{ _id, name, phone, email, avatarUrl, company, companyId, vehicleType, vehicleColor, plateNumber, isOnline, isAvailable, approvalStatus, isSuspended, hasActiveDelivery, status }] }`.

### `GET /admin/drivers/:driverId`

`{ driver, deliveries (latest 20), earnings (monthly, up to 12 months), recentActivity (5) }`. `404` if not found.

### `PUT /admin/drivers/:driverId`

**Body (only these fields are applied):** `isActive`, `isVerified`, `vehicleType`, `plateNumber`, `companyId`, `notes` (saved as `adminNotes`).
- **Taking a rider off the road:** `isActive: false` also forces `isOnline` and `isAvailable` to `false`. Nothing is deleted.
- **Notification:** the rider gets a `driver_update` notification.

### `PUT /admin/drivers/:driverId/approve`

**Body:** `{ "approve": true | false, "reason": "..." }`

For approving or rejecting a **company rider's** application. Individual riders are approved through KYC ([3](#3-rider-verification-kyc)).
- **What it sets:** `approvalStatus` (`approved` or `rejected`), `isVerified`, `isActive`, `verificationStatus`, the notes and who did it. It also updates the linked user's `isVerified`.
- **Effect:** dispatch and assignment read `approvalStatus`, so a rejected rider is never offered or assigned jobs.
- **Notification:** the rider is notified (`driver_approved` or `driver_rejected`).

### `DELETE /admin/drivers/:driverId`

**Body:** `{ "permanent": false }`
- **`false`** (default): the rider is deactivated (`isActive`, `isOnline` and `isAvailable` set to false).
- **`true`:** the rider record is deleted, along with their KYC selfies.

Either way, the linked user account is soft-deleted (`isDeleted: true`) and the rider gets an urgent `driver_suspended` notification.

Commission owed is in [10](#10-commission-owed-by-riders), and bonuses in [12](#12-bonuses-challenges-peak-pay-referrals).

---

## 5. Users

### `GET /admin/users`

**Query:**
- `role`: `customer`, `driver`, `company_admin` or `admin`.
- `isVerified`, `isActive`.
- `search`: matches name, email or phone.
- `companyId`, `startDate`, `endDate`.
- `sortBy`, `sortOrder`, `page`, `limit`.

**Response:** users (without password or refresh token), each with `.stats`:
- **Customers:** `{ totalDeliveries, totalSpent, completedDeliveries }`.
- **Riders:** `{ totalDeliveries, completedDeliveries, totalEarnings, avgRating }`.

`pagination` also has `hasNextPage` and `hasPrevPage`.

### `GET /admin/users/:userId`

`{ user, stats, deliveries (20), payments (20), supportTickets (10) }`. `404` if not found.

### `PUT /admin/users/:userId`

**Body (only these fields are applied):** `isActive`, `isVerified`, `role`, `companyId`, `name`, `email`, `phone`, `notes` (saved as `adminNotes`).
- **`isVerified: true`:** also records the email and phone as verified.
- **Notification:** the user gets an `account_update` notification listing what changed.
- **`400`:** if you target your own admin account, or send none of these fields.

### `PUT /admin/users/:userId/suspend`

**Body:** `{ "suspend": true | false, "reason": "..." }` (`reason` is used when suspending).
- **What it sets:** `isActive` to the opposite of `suspend`.
- **Riders:** their rider record is also taken offline and deactivated.
- **Notification:** the user is notified.
- **`400`:** if you try to suspend your own account.

### `POST /admin/users/:userId/reset-password`

**Body:** `{ "newPassword": "at least 6 characters" }`
- **Effect:** sets the password and logs the user out everywhere (their refresh token is cleared).
- **Notification:** the user gets a `password_reset` notification.
- **No email:** the user is **not** emailed the new password (see [17](#17-known-limitations)). Give it to them yourself.

### `DELETE /admin/users/:userId`

**Body:** `{ "permanent": false }`
- **`false`** (default): soft delete (`isActive: false`, `isDeleted: true`, `deletedAt`, `deletedBy`). A rider's record is deactivated.
- **`true`:** deletes the user, and their rider record if they have one.
- **`400`:** if you target your own account.

---

## 6. Companies

### `GET /admin/companies`

**Query:** `status`, `search` (name, email or phone), `sortBy`, `sortOrder`, `page`, `limit`.

**Response:** companies, each with `.stats`: `{ totalDrivers, totalDeliveries, completedDeliveries, totalRevenue }`.

### `GET /admin/companies/:companyId`

`{ company, drivers (20), deliveries (20), payments (20), admins }`.

### `PUT /admin/companies/:companyId`

**Body (only these fields are applied):** `status`, `name`, `email`, `contactPhone`, `address`, `notes`.
- **`status: "suspended"`:** also deactivates all the company's riders.
- **Notification:** the company's admins are notified.

### `PUT /admin/companies/:companyId/approve`

**Body:** `{ "approve": true | false, "reason": "..." }`. Sets `status` to `active` or `rejected` and notifies the company's admins.

### `PUT /admin/companies/:companyId/bank-details/approve`

No body. Marks the company's bank account verified; its riders' payouts are sent there. Returns `400` if the company hasn't added an account.

### `DELETE /admin/companies/:companyId`

**Body:** `{ "permanent": false }`
- **`false`** (default): suspends the company and deactivates its riders and users.
- **`true`:** deletes the company and its riders, and soft-deletes its users.

The company's admins are notified either way.

---

## 7. Deliveries

**Delivery statuses:**

| Status | Meaning |
|---|---|
| `created` | Waiting for a rider |
| `assigned` | A rider is on the way to pickup |
| `picked_up` | The rider has the item |
| `delivered` | Dropped off |
| `completed` | The customer confirmed (in-app payment released) |
| `cancelled` | Cancelled |
| `failed` | Couldn't be delivered |
| `rescue_requested` | The rider asked for help after pickup |

### `GET /admin/deliveries`

**Query:**

| Filter | Values |
|---|---|
| `status` | Any status above |
| `vehicleType` | `bike`, `car`, `van` or `truck` |
| `customerId`, `driverId`, `companyId` | IDs |
| `source` | `app` or `partner_api` |
| `partnerId` | A partner ID |
| `startDate`, `endDate` | Date range |
| `search` | Matches reference or tracking number |
| `sortBy`, `sortOrder`, `page`, `limit` | See [Conventions](#conventions) |

**Response:** deliveries, with customer, rider, company and partner (`businessName`, `contactEmail`) filled in. For the "no rider yet" queue use `?status=created` (see [UNASSIGNED_DELIVERY_FALLBACK_API.md](UNASSIGNED_DELIVERY_FALLBACK_API.md)).

### `GET /admin/deliveries/:deliveryId`

`{ delivery, payment, chatMessages, voiceCalls }`.

Useful fields on `delivery`:
- **`payment.method`:** `checkout` (paid on the Flutterwave page) for new deliveries. **Cash is no longer accepted** for new bookings; older cash deliveries still show `cash`.
- **`handover.pickup` / `handover.dropoff`:** the pickup and delivery code checks: `attempts`, `verifiedAt`, `lockedAt`. The codes themselves are never shown.
- **`schedule`:** for scheduled deliveries: `scheduledFor`, `releaseAt` (30 min before), `hold` (true while waiting), `claimedBy` (the rider who booked it), `releasedAt`, `unclaims` (riders who dropped it).
- **`dispatch.lastRanking`:** the top riders it was offered to, with score, distance, rating and reliability. It shows why each one was chosen.
- **`driverCancellations`:** riders who accepted and then cancelled.
- **`redispatchCount`:** how many times it has gone back out to other riders.

### `PUT /admin/deliveries/:deliveryId/assign-driver`

```json
{ "driverId": "6b0d...", "reassign": false }
```

Manual dispatch.
- **Notifications:** the rider and the customer are notified.
- **Payment:** the payment is linked to the new rider, so the payout goes to them.
- **Response:** `{ delivery: { _id, referenceId, status, assignedAt }, driver: { _id, name, phone, plateNumber, vehicleType, company } }`.

**Moving it to another rider:** send `"reassign": true`. This only works before pickup. The previous rider is freed and told it was reassigned. Without `reassign` you get `ALREADY_ASSIGNED`.

| Error | When |
|---|---|
| `400` | Missing `driverId` or rider not active |
| `409 RIDER_BUSY` | The rider can't take it. `reason`: `JOB_LIMIT_REACHED` (already 3 jobs), `JOB_TOO_FAR` (pickup more than 3 km from their current jobs), or `ACTIVE_JOB` (on a ride; rides can't be combined). `activeJobs` lists their jobs |
| `400 KYC_REQUIRED` | Individual rider hasn't passed identity checks |
| `400 BANK_ACCOUNT_REQUIRED` | Individual rider has no verified bank account, so they couldn't be paid |
| `400 COMMISSION_LIMIT_REACHED` | Rider owes too much commission |
| `400 NOT_ASSIGNABLE` | The delivery is picked up, delivered, cancelled, etc. Only `created` or `assigned` deliveries can be assigned |
| `400 ALREADY_ASSIGNED` | It already has a rider: send `reassign: true` (or it's already that rider) |
| `404` | Delivery or rider not found |

### `PUT /admin/deliveries/:deliveryId/status`

```json
{ "status": "delivered", "reason": "Customer confirmed by phone" }
```

For fixing a delivery stuck in the wrong state.
- **`status`:** `created`, `assigned`, `picked_up`, `delivered`, `completed` or `failed`.
- **`reason`:** required.
- **Times:** the matching time (picked up, delivered, completed) is filled in.
- **Ending a job:** `delivered`, `completed` or `failed` frees the rider.
- **Older cash deliveries:** marking one delivered records Riderr's commission, as when the rider completes it.
- **Locked codes:** when a rider enters 5 wrong pickup or delivery codes, that step locks (`423 CODE_LOCKED`) and the customer is notified. After checking with the customer and rider, move it on here (`picked_up` or `delivered`); this skips the code.
- **Notifications:** the customer and the rider are notified.

| Error `code` | Meaning |
|---|---|
| `INVALID_STATUS` | Not one of the statuses above (`validStatuses` lists them) |
| `USE_CANCEL_ENDPOINT` | Cancelling isn't done here; see below |
| `REASON_REQUIRED` | Add a reason |
| `NO_RIDER` | Assign a rider before moving it past `created` |
| `DELIVERY_CANCELLED` | A cancelled delivery can't be changed |

### Cancelling: `POST /deliveries/:deliveryId/cancel` (not under `/admin`)

```json
{ "reason": "Customer requested by phone" }
```

Admins can cancel any delivery that's created, assigned or picked up. This frees the rider, notifies everyone and queues the customer's refund ([9](#9-payments-and-refunds)). Cancellation fees, as for customers:
- 10% once a rider is assigned.
- 20% after pickup.

### `DELETE /admin/deliveries/:deliveryId`

**Body:** `{ "permanent": false, "reason": "Duplicate" }`
- **`false`** (default): marks it cancelled and hidden.
- **`true`:** deletes it.
- **`400 CANCEL_FIRST`:** a rider is on it (`assigned`, `picked_up` or `rescue_requested`), or it's paid. Cancel it first (above), so the rider is freed and the refund is queued.

---

## 8. Rides

These are under `/rides`, not `/admin`; admin only.

| Endpoint | Body | What it does |
|---|---|---|
| `GET /rides/admin/all?status=&companyId=&page=&limit=` | | All rides, with customer, company and rider filled in |
| `GET /rides/:rideId` | | One ride, including `dispatch.lastRanking`, `driverCancellations`, `redispatchCount` and `payment` |
| `POST /rides/:rideId/assign` | `{ "driverId": "...", "companyId"? }` | Assign a ride to a rider. The rider then confirms it by accepting |

Cancelled paid rides go to the refund queue ([9](#9-payments-and-refunds)).

---

## 9. Payments and refunds

### `GET /admin/payments`

**Query:** `status`, `customerId`, `driverId`, `companyId`, `startDate`, `endDate`, `minAmount`, `maxAmount`, `sortBy`, `sortOrder`, `page`, `limit`.

```json
{
  "success": true,
  "data": [ { "_id": "...", "amount": 2000, "platformFee": 300, "companyAmount": 1700, "status": "successful", "paymentMethod": "card", "deliveryId": "...", "metadata": { "payoutStatus": "paid" } } ],
  "totals": { "totalAmount": 1900000, "totalPlatformFees": 190000, "totalCompanyRevenue": 1710000 },
  "pagination": { "total": 950, "page": 1, "limit": 20, "pages": 48 }
}
```

**Payment fields:**
- **`platformFee`:** Riderr's commission.
- **`companyAmount`:** the rider's or company's share.
- **`metadata.payoutStatus`:** `paid`, `processing`, `failed`, or missing if not paid out yet.

`GET /admin/payments/:paymentId` returns one payment with its full `auditLog`.

**New payment fields:**
- **`paymentMethod`:** for checkout payments, how the customer actually paid: `card`, `bank_transfer`, `opay` or `ussd` (`checkout` while still unpaid).
- **`errandId`:** set for errand payments. Their `metadata` has `kind: "errand"`, `itemMoney`, `deliveryFee`, `itemMoneyStatus` (`processing`, `sent`, `failed`: the item money sent to the rider at the start), `unusedRefundId`, and `errandDebtRecorded` (unused money the rider kept beyond their fee, added to their commission owed).
- **`checkoutRefs`:** extra references used when a checkout page was reopened. Search Flutterwave by these too.

### Payments confirmed without the webhook

Riderr asks Flutterwave about pending payments itself, so they no longer stay pending when the webhook doesn't arrive. It checks when the app polls, every 2 minutes in the background (payments 1 minute to 24 hours old), and before an unpaid booking is auto-cancelled.

**New payment fields (`GET /admin/payments`, `GET /admin/payments/:paymentId`):**

| Field | Meaning |
|---|---|
| `metadata.confirmedBy` | What confirmed it: `webhook`, `gateway_check` (Riderr asked Flutterwave), `card`, `otp` or `pin` |
| `metadata.paidWithReference` | The Flutterwave tx_ref that was actually paid (search Flutterwave by this) |
| `metadata.lastGatewayCheckAt` | When Riderr last asked Flutterwave about it |
| `metadata.amountMismatch` | `{ expected, received, currency, reference, at }`: the customer paid less than the fare (or not in NGN). The payment stays **pending** and the job isn't sent to riders |
| `metadata.failedBy: "gateway_check"`, `metadata.failureCode`, `failureReason` | Marked failed by the check. `GATEWAY_FAILED`: Flutterwave said the payment failed or was cancelled. `TRANSFER_EXPIRED`: the one-off transfer account expired with nothing received. Re-checked for 24 hours; money that arrives later is still accepted |
| `metadata.paidAfterCancel: true` | Paid after the booking was cancelled. `refund.status` is `pending`, so it's in `GET /admin/refunds` |

The `auditLog` has a `payment_successful` entry with `details.source`, and a `payment_failed` entry with the reason.

**Check one payment now: `GET /payments/verify/:reference`** (admins can use it for any payment). It accepts the payment's reference or any of its `checkoutRefs`. It asks Flutterwave and applies the answer straight away:
- `200` with `data.status: "successful"`: paid.
- `200` with `data.status: "pending"`: not paid yet. When there's a `code: "AMOUNT_MISMATCH"`, the response also has a `message`.
- `400` with `code: "PAYMENT_FAILED"`: failed.

It never fails a transfer just because it hasn't landed.

**When you get "Payment amount doesn't match":**
1. Open the payment (`data.paymentId`) and compare `metadata.amountMismatch.received` with `expected`.
2. Find the transaction in the Flutterwave dashboard by `metadata.amountMismatch.reference`.
3. Contact the customer. Either they pay the difference with a new booking and you refund this payment, or you refund it in full. Nothing is marked paid automatically.

**Payments to Riderr's own account** (the manual transfer fallback, `paymentMethod: "manual_bank_transfer"`) can't be seen by Flutterwave. They're never marked failed automatically and still need checking by hand.

### Refunds are done by hand

When a paid delivery, ride or errand is cancelled, the payment is marked **refund pending**. Item money a rider didn't spend on an errand is also queued here (a separate entry for the unused amount, reason "Unused item money from errand ..."). Riderr doesn't send the money back automatically. Customers are told it takes up to 3 working days.

**Step 1. `GET /admin/refunds?status=pending|refunded|all&page=`**

Pending refunds are listed oldest first.

```json
{
  "success": true,
  "data": {
    "refunds": [
      {
        "paymentId": "6b0e...",
        "job": { "type": "delivery", "id": "6b0d..." },
        "customer": { "id": "...", "name": "Customer One", "email": "c@example.com", "phone": "08090000001" },
        "paidAmount": 2000,
        "refundAmount": 1800,
        "cancellationFee": 200,
        "paymentMethod": "card",
        "transactionReference": "RIDERR-1764...",
        "flutterwaveTransactionId": "1234567",
        "reason": "Delivery RID-123 cancelled by customer: changed my mind",
        "requestedAt": "2026-11-30T10:00:00.000Z"
      }
    ],
    "totalAmount": 1800,
    "pagination": { "page": 1, "limit": 20, "total": 1, "pages": 1 }
  }
}
```

`job.type` can also be `commission_overpayment`: a rider paid more commission than they owed. Refund the extra to the rider.

**Step 2. Pay the money back.** Refund the card in the Flutterwave dashboard (search by `transactionReference`), or send a bank transfer.

**Step 3. `POST /admin/refunds/:paymentId/complete`**

```json
{ "reference": "FLW-REFUND-889", "note": "Refunded from Flutterwave dashboard" }
```

This marks the payment (and the delivery or ride) as refunded and notifies the customer. A refund can't be recorded twice. Returns `{ paymentId, refund, status }`.

**Notes:**
- **Pending refunds:** a payment with a refund pending is never paid out to a rider.
- **Already paid out:** a payment already paid out can't be refunded here. Recover the money from the rider or company first.
- **In the rider's balance:** a completed job whose earnings are in the rider's balance is refused with `400 IN_RIDER_BALANCE`. To refund anyway, and take the money out of the rider's balance, send `"takeFromRiderBalance": true`.
- **Being withdrawn:** `409 PAYOUT_IN_PROGRESS`; try again in a few minutes.
- **Older route:** `POST /admin/payments/:paymentId/refund { amount, reason, reference }` records a refund the same way as `/complete`.
- **Neither route moves money;** step 2 does.

---

## 10. Commission owed by riders

New jobs are all paid in the app, so new debts come only from older cash jobs and from errands where the rider kept more unused item money than their fee. The debt:
- **Recovered automatically:** it's taken out of the rider's next in-app payout.
- **Paid by the rider:** riders can also pay it in the app.
- **Limit:** above ₦5,000 owed (`COMMISSION_OWED_LIMIT`), a rider is taken offline until they pay it down.

### `GET /admin/commissions?page=`

Riders who owe, most owed first:

```json
{
  "success": true,
  "data": {
    "riders": [ { "driverId": "6b0d...", "name": "Amina Bello Yusuf", "phone": "08012345678", "company": null, "onboardingType": "individual", "owed": 6200, "lastChargedAt": "2026-11-30T18:00:00.000Z" } ],
    "totalOwed": 48500,
    "pagination": { "page": 1, "limit": 20, "total": 14, "pages": 1 }
  }
}
```

### `GET /admin/commissions/:driverId`

```json
{
  "success": true,
  "data": {
    "owed": 6200, "limit": 5000, "overLimit": true,
    "totalCharged": 9000, "totalDeducted": 2500, "totalPaidByRider": 300, "totalSettledManually": 0,
    "openJobs": [ { "paymentId": "...", "job": { "type": "delivery", "id": "..." }, "fare": 2000, "commission": 300, "recovered": 0, "status": "owed" } ]
  }
}
```

### `POST /admin/commissions/:driverId/settle`

```json
{ "amount": 3000, "note": "Paid by bank transfer, ref 7781" }
```

Records commission a rider paid Riderr outside the app. It's capped at what they owe, and the message says if less was recorded. Returns `recorded` plus the updated summary.

---

## 11. Rider payouts

In-app job earnings are fare minus commission. They're earned when a ride completes, or when the customer confirms a delivery or errand.
- **Individual riders:** the money goes into the rider's **Riderr balance**. Nothing is sent until the rider withdraws (`POST /driver/earnings/withdraw`); then the whole balance goes in **one** Flutterwave transfer.
- **Company riders:** the company is paid automatically by Flutterwave transfer, as before.
- **Once only:** each job's money can only be sent once.

### Rider withdrawals

**`GET /admin/rider-withdrawals?kind=earnings|bonus&status=processing|paid|failed|unsure`** lists withdrawals with the rider's name and phone, `amount`, `jobs`, `commissionDeducted`, `amountSent`, `bank` (last 4 digits), `failureCode` and `error`.

**When a withdrawal fails,** the money stays in the rider's balance and they can try again. If the cause is on Riderr's side, admins get a "Rider payouts are failing" notification:

| `failureCode` | Fix |
|---|---|
| `PAYOUT_BALANCE_LOW` | Fund the NGN payout balance in Flutterwave (or settle collections to the Flutterwave balance) |
| `PAYOUT_IP_NOT_WHITELISTED` | Flutterwave only accepts transfers from whitelisted IPs and Render's IP changes. Set `FLW_PROXY_URL` (static-IP proxy) and whitelist its IP |
| `PAYOUT_NOT_ENABLED` | Ask Flutterwave to enable transfers (also shown for "This request cannot be processed. Please contact your account administrator") |
| `PAYOUT_KEY_REJECTED` | Check `FLW_SECRET_KEY` on Render |
| `PAYOUT_BANK_DETAILS` | The rider's bank refused it; the rider fixes their account |

**Withdrawals failing? `GET /admin/payouts/setup-check`** tells you why. It tests the Flutterwave secret key the server is using (a read-only balance lookup; no money moves):

```json
{ "success": true, "data": {
    "ok": false,
    "problems": ["Flutterwave rejected FLW_SECRET_KEY. Copy the live Secret key again from Flutterwave > Settings > API keys and paste it into Render (no spaces or quotes), then redeploy. If IP whitelisting is on, also add Render's outbound IPs."],
    "notes": [],
    "flutterwave": { "keyType": "live", "keyAccepted": false, "ngnBalance": null, "httpStatus": 401, "flutterwaveMessage": "Invalid authorization key", "fixedIpProxy": true, "transferIp": "203.0.113.10" },
    "ridersWaitingToWithdraw": { "total": 5100, "jobs": 3 },
    "recentFailedWithdrawals": [ { "id": "...", "kind": "earnings", "amount": 1700, "status": "failed", "failureCode": "PAYOUT_KEY_REJECTED", "flutterwaveSaid": "Invalid authorization key", "at": "..." } ] } }
```

| Field | What it tells you |
|---|---|
| `ok` | `true` when the key works and the NGN balance can cover at least ₦100. `false` shows a red banner |
| `problems` | Each one is a sentence saying what to fix |
| `notes` | Warnings, e.g. the balance is lower than what riders are waiting to withdraw |
| `flutterwave.keyType` | `live`, `test` (wrong for production) or `missing` |
| `flutterwave.ngnBalance` | `{ available, ledger }`. Withdrawals are paid from `available` |
| `flutterwave.transferIp` | The public IP Flutterwave sees for transfers. **This must be on Flutterwave → Settings → IP Whitelisting.** `{ error }` if it couldn't be looked up |
| `flutterwave.transferIpsSeen` | Without a proxy: the Render addresses fresh connections used during the check. Whitelist each one (IPv4) |
| `flutterwave.fixedIpProxy` | `true` when transfers go through the static-IP proxy (`FLW_PROXY_URL`) |
| `recentFailedWithdrawals[].flutterwaveSaid` | Flutterwave's own words for the last 5 failures |

Failed transfers are also logged in Render as `Flutterwave REFUSED transfer ref=...: <reason>`.

**Fixed IP for transfers.** Flutterwave only accepts API transfers from IPs on your whitelist, and Render sends traffic from a changing pool of addresses. Get a static-IP proxy (QuotaGuard Static, Fixie, or any HTTP proxy on a server with a fixed IP), set its URL on Render as `FLW_PROXY_URL` (e.g. `http://user:pass@host:9293`; `QUOTAGUARDSTATIC_URL` and `FIXIE_URL` also work), and whitelist the proxy's IP(s) in Flutterwave. Only transfer calls and the setup check use it.

Without a proxy, a transfer Flutterwave refuses only because of the IP (nothing is created, no money moves) is retried straight away on a new connection, up to `FLW_IP_RETRY_ATTEMPTS` times (default 8), in case it leaves from a whitelisted Render address. Other refusals and timeouts are never retried this way. The connection is a tunnel, so the proxy can't see the secret key or the request.

**`status: "unsure"`:** the transfer request timed out, so it may or may not have gone. The jobs are held until you check. The same applies to a withdrawal stuck in `processing` for over 10 minutes (the server stopped in the middle of it):

**`POST /admin/rider-withdrawals/:id/resolve`**

```json
{ "sent": false }
```

- **`sent: true`:** Flutterwave shows the transfer went. The jobs are marked paid.
- **`sent: false`:** it didn't go. The money goes back into the rider's balance and they can withdraw again.
- **Errors:** `400 SENT_REQUIRED` without a true/false `sent`; `400 NOT_UNSURE` for any other withdrawal (or one in `processing` for under 10 minutes).

### Company payouts

### `GET /admin/payouts?status=failed|processing&page=`

```json
{
  "success": true,
  "data": {
    "payouts": [
      { "paymentId": "6b0e...", "job": { "type": "ride", "id": "..." }, "driverId": "...", "companyId": null, "amount": 1700, "status": "failed", "error": "Insufficient balance", "requiresAction": null, "startedAt": "2026-11-30T12:00:00.000Z" }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 3, "pages": 1 }
  }
}
```

This list is for company payouts (and older rider payouts from before withdrawals).

**What `requiresAction` means:**
- **`rider_add_bank_account`:** older rider payout; it's in the rider's balance and they withdraw it once they add a bank account.
- **`company_add_bank_account`:** the company needs to add its bank account.
- **`null`:** fix the cause (for example, top up the Flutterwave balance), then retry.

### `POST /admin/payouts/:paymentId/retry`

```json
{}
```

Sends a failed company payout again and returns the transfer result. For an individual rider's job, it puts the money back in the rider's balance instead (`data.held: true`); the rider withdraws it.

**Payouts stuck in `processing`** (the server stopped in the middle of one):
- **Check first:** in the Flutterwave dashboard, confirm that no transfer went out.
- **Then retry:** send `{ "confirmedNotSent": true }`.
- **Without that flag:** you get `409 PAYOUT_IN_PROGRESS`.

Other errors:
- **`400` "This payout has already been sent":** it was already paid.
- **`400` with `requiresAction`:** still blocked; see above.

---

## 12. Bonuses: challenges, peak pay, referrals

Bonuses are for individual riders only. They're awarded automatically from completed jobs every 5 minutes, and never twice. Riders withdraw them to their bank account; any commission they owe is deducted first.

### `POST /admin/incentives`

**Daily challenge** (5 jobs a day earns ₦1,000):
```json
{ "type": "challenge", "title": "Complete 5 today", "description": "Earn ₦1,000 extra", "target": 5, "period": "daily", "reward": 1000, "startsAt": "2026-12-01T00:00:00+01:00" }
```
**Weekly challenge:**
```json
{ "type": "challenge", "title": "20 this week", "target": 20, "period": "weekly", "reward": 5000 }
```
**Weekend challenge** (only Saturday and Sunday jobs count):
```json
{ "type": "challenge", "title": "Weekend 15", "target": 15, "period": "weekly", "daysOfWeek": [0, 6], "reward": 4000 }
```
**Campaign** (needs `endsAt`):
```json
{ "type": "challenge", "title": "December 100", "target": 100, "period": "campaign", "reward": 25000, "startsAt": "2026-12-01T00:00:00+01:00", "endsAt": "2027-01-01T00:00:00+01:00" }
```
**Peak pay** (+₦200 per job in the windows, at most 10 a day per rider):
```json
{ "type": "peak_pay", "title": "Evening peak", "perJobBonus": 200, "dailyCapPerRider": 10, "windows": [{ "days": [1,2,3,4,5], "start": "17:00", "end": "20:00" }, { "days": [6], "start": "12:00", "end": "22:00" }] }
```
**Referral** (the referrer earns ₦1,500 when the new rider completes 10 jobs):
```json
{ "type": "referral", "title": "Refer a rider", "reward": 1500, "referralJobsRequired": 10 }
```

**Field rules:**
- **Days:** `0` = Sunday to `6` = Saturday.
- **Times:** `"HH:mm"`, Nigeria time. A window whose end is before its start runs past midnight.
- **Options for any type:**
  - `jobTypes`: `["delivery"]`, `["ride"]` or both (the default).
  - `zone`: `{ "name", "lat", "lng", "radiusKm" }`, so only jobs picked up there count.
  - `startsAt`: defaults to now.
  - `endsAt` and `active`.
- **Response:** `201` with the programme.
- **Bad input:** `400 INVALID_INCENTIVE`, with `message` naming the field.

| Endpoint | What it does |
|---|---|
| `GET /admin/incentives?type=&active=` | All programmes, each with `stats: { totalAwarded, ridersRewarded, rewardsByStatus }` |
| `GET /admin/incentives/:id` | One programme with stats |
| `PATCH /admin/incentives/:id` | Change any field except `type`. `{ "active": false }` stops it |
| `POST /admin/incentives/evaluate` | Award earned bonuses now instead of waiting up to 5 minutes. Returns `{ challenge, peak_pay, referral }` counts |
| `GET /admin/rider-rewards?status=&driverId=&incentiveId=&page=&limit=` | Rewards with the rider's name and phone. `status`: `available`, `withdrawing`, `paid` or `cancelled` |
| `POST /admin/rider-rewards/:id/cancel` | `{ "reason": "Self-ordered deliveries" }`. Only rewards not yet withdrawn (`NOT_CANCELLABLE` otherwise; `REASON_REQUIRED` without a reason) |
| `GET /admin/rider-withdrawals?status=paid\|failed\|processing` | Bonus withdrawals, with the amount, commission deducted, amount sent, bank (last 4 digits) and error |

**Watch for abuse.** Riders could order their own deliveries to hit targets. Look for the same customer appearing again and again on one rider's jobs, and cancel those rewards before they're withdrawn. A `dailyCapPerRider` on peak pay limits the damage.

---

## 13. Support tickets and chat

### Support tickets

| Endpoint | Body | What it does |
|---|---|---|
| `GET /admin/support-tickets?status=&priority=&issueType=&search=&page=` | | Tickets. `search` matches ID, title or description |
| `GET /admin/support-tickets/:ticketId` | | One ticket |
| `PUT /admin/support-tickets/:ticketId` | `{ status?, priority?, assignedTo?, response?, internalNotes? }` | Reply, assign or close. `status: "resolved"` records who resolved it and when. The user is notified when the status or response changes; `response` becomes the notification text |

### Chat with users

These are under `/admin-chat`, not `/admin`; `/admin/chat/...` works as an alias.

| Endpoint | Body | What it does |
|---|---|---|
| `GET /admin-chat/conversations` | | Chats with users |
| `GET /admin-chat/admin-unread` | | Unread count for admins |
| `GET /admin-chat/users/:userId/messages` | | Messages with one user |
| `POST /admin-chat/messages` | `{ "userId": "...", "message": "...", "messageType": "text" }` | Send a message |
| `PUT /admin-chat/users/:userId/mark-read` | | Mark a conversation read |
| `DELETE /admin-chat/messages/:messageId` | | Delete a message |

---

## 14. Notifications, system and export

### `POST /admin/notifications/bulk`

```json
{ "title": "Heavy rain today", "message": "Ride carefully. Peak pay is on until 8pm.", "roles": ["driver"], "type": "announcement" }
```

Sends a push and in-app message.
- **Who gets it:** the users in `userIds` if given, otherwise everyone with one of `roles`.
- **Careful:** with **neither, every active user gets it**.
- **`targetRole`:** the old Swagger docs mention it, but it isn't used.
- **Response:** `{ recipientCount }`.

### `GET /admin/export/:dataType?startDate=&endDate=`

- **`dataType`:** `users`, `drivers`, `deliveries` or `payments`. Anything else returns `400`.
- **Response:** `{ dataType, format, count, data: [...] }`.
- **Always JSON:** the result is JSON whatever `format` says. Convert to CSV in the dashboard if needed.

### `GET /admin/system/stats`

Counts per collection: `{ users, drivers, companies, deliveries, payments, supportTickets, chatMessages, voiceCalls }`.

---

## 15. Merchants

Online shops that send deliveries from their own website through the [Merchant API](MERCHANT_API.md). They sign up themselves in the developer portal and can use test mode straight away. **An admin approves them before they can send real (live) deliveries.**

**How money works:** the merchant collects the delivery fee (plus its own commission, which Riderr doesn't touch) from its shopper with the goods. Riderr gets its fee in one of two ways (`billingMode`). **Merchants choose for themselves** (at sign-up or in the portal), with no approval. You can change it for any merchant, and set `billingLocked: true` so only admins can change it:
- **Prepaid** (`prepaid`, the default): the merchant funds its delivery wallet online in the developer portal (Flutterwave checkout) **before** sending live orders. Each order must fit in what's left of the balance after the fees of its orders in progress, otherwise it's refused (`402 INSUFFICIENT_BALANCE`). Riderr is never owed money.
- **Postpaid** (`postpaid`): the merchant sends deliveries without paying upfront. Charges are recorded as they happen, and at the end of each billing period (`billingPeriod`: weekly Monday-Sunday, or monthly; Lagos time) an **invoice** is issued automatically, due `paymentTermsDays` later (default 7). While an invoice is overdue, new live orders are refused (`402 INVOICE_OVERDUE`). The merchant is emailed when an invoice is issued and once when it becomes overdue. Optional credit limit on top. Use it for merchants you trust.

**Pricing:** merchant deliveries are priced with their own rates, not the customer app's: straight-line (Haversine) km between pickup and drop-off, with rates you set ([Merchant pricing](#merchant-pricing)).

Riderr keeps a ledger for each merchant (the same in both modes):
- **Delivery fee:** added when a delivery is delivered.
- **Cancellation fee:** added when the merchant cancels after a rider was assigned. It's 10% of the fee, or 20% after pickup, the customer app's rule. Admin cancellations of merchant orders follow the same rule.
- **Settlement:** a payment from the merchant. **Online payments from the portal are added automatically** once Flutterwave confirms them (by the webhook, or by a background check every 30 seconds if the webhook is missed). Record a bank transfer yourself.
- **Adjustment:** a correction you add.

**Riders are paid as for any delivery,** as soon as the drop-off code is checked: there's no shopper confirmation step. With `prepaid` the merchant has already paid; with `postpaid` Riderr pays riders before the merchant pays Riderr, and the credit limit caps that exposure.

Merchant deliveries are normal deliveries: they appear in [Deliveries](#7-deliveries) with `source=partner_api`, `partnerId` and `partnerOrderRef`, and can be assigned, reassigned and cancelled there. Their payment has `paymentMethod: "merchant_billed"`. They never enter the refund queue, because Riderr didn't take the shopper's money. Correct the merchant's balance with an adjustment instead.

All endpoints are under `/admin/partners`. Errors have a `code`.

### `GET /admin/partners?status=&search=&page=&limit=`

Merchants, newest first, each with `owed`. `status`: `pending_review`, `active`, `rejected` or `suspended` (several, comma-separated). `search` matches business name, contact name or email.

### `GET /admin/partners/:partnerId`

The merchant's details as in the portal, plus:
- `owner`: the portal login (`name`, `email`, `phone`, `emailVerified`, `lastLoginAt`);
- `billingMode`: `prepaid` or `postpaid`; `billingPeriod` (`weekly`/`monthly`) and `paymentTermsDays` for postpaid;
- `commission`: the merchant's own commission setting (`type`, `value`);
- `billing`: `mode`, `owed`, `balance` (prepaid money not yet used, = −`owed`), `available` (prepaid: what new orders can use), `totals`, `inProgress`, `creditLimit`, `creditAvailable`, and for postpaid `postpaid: { period, paymentTermsDays, currentPeriod: { charges, deliveries, invoiceOn }, invoicesDue, overdue, openInvoices }`;
- `lastUsedAt` and `requestCount` for the API.

Check `businessAddress`, `cacNumber` and `website` before approving.

### Approval and access

| Endpoint | Body | Effect |
|---|---|---|
| `PATCH /:partnerId/approve` | `{ billingMode?, billingPeriod?, paymentTermsDays?, creditLimit?, billingLocked?, note? }` | `active`: live keys can be created. The merchant is notified and emailed (told to top up if prepaid, or its invoice period if postpaid). Without `billingMode`, the merchant keeps the mode it chose |
| `PATCH /:partnerId/reject` | `{ reason }` (required, the merchant sees it) | `rejected`: no API access in either mode |
| `PATCH /:partnerId/suspend` | `{ reason }` (required) | `suspended`: both modes stop at once. Deliveries already sent carry on |
| `PATCH /:partnerId/activate` | `{ note? }` | Undoes a suspension or rejection |
| `PATCH /:partnerId/billing` | `{ billingMode?, billingPeriod?, paymentTermsDays?, creditLimit?, billingLocked? }` | `billingMode`: `prepaid` or `postpaid`. `billingPeriod`: `weekly` or `monthly` (default). `paymentTermsDays`: 0 to 90 (default 7). `billingLocked`: `true` stops the merchant changing its own settings (`false` lets it again). Switching to postpaid starts invoicing from that moment. When the mode changes, the merchant is notified and emailed. Returns `{ billingMode, billingPeriod, paymentTermsDays, creditLimit, billingLocked, ...billing summary }` |
| `PATCH /:partnerId/credit-limit` | `{ creditLimit }` | Postpaid only. In naira; `0` = no limit. New merchants start at `100000`. Once what the merchant owes plus the fees of its deliveries in progress would pass the limit, new orders get `402 CREDIT_LIMIT_REACHED` |

### Money

| Endpoint | Body | Notes |
|---|---|---|
| `GET /admin/partners/billing/summary` | | `totalOwed`, `merchantsOwing`, and `merchants: [{ partnerId, businessName, status, owed, billingMode, creditLimit, lastEntryAt }]`, most owed first. A negative `owed` is a prepaid balance |
| `GET /:partnerId/payments?status=&page=` | | The merchant's online payments: `reference` (`RMB-...`), `amount`, `status` (`pending`, `successful`, `failed`, `expired`), `channel`, `paidAt`, `failureReason`. Successful ones are already in the ledger |
| `GET /:partnerId/ledger?type=&from=&to=&page=` | | `{ billing, entries }`. Entry types: `delivery_fee`, `cancellation_fee`, `settlement`, `adjustment` |
| `POST /:partnerId/settlements` | `{ amount, paymentReference?, paidAt?, note? }` | The merchant paid Riderr **outside the portal** (e.g. bank transfer). `amount` > 0, in naira. The merchant is notified. Returns `{ entry, billing }`. Don't record online payments: they're added automatically |
| `POST /:partnerId/adjustments` | `{ amount, note, deliveryId? }` | Positive adds to what the merchant owes, negative reduces it. `note` is required. Use it for failed deliveries once you've agreed a charge, or to waive a fee |

### Postpaid invoices

Issued automatically within an hour of each period ending. Payments (online in the portal, or a settlement you record) are applied to the oldest invoice first, so `amountPaid` and `status` update by themselves.

| Endpoint | Body | Notes |
|---|---|---|
| `GET /admin/partners/invoices?partnerId=&status=open,overdue,paid&page=` | | All merchants' invoices, newest first, each with `businessName`. `status=overdue` for the chase list |
| `GET /admin/partners/invoices/:invoiceId` | | One invoice with its `charges` (ledger entries) |
| `GET /:partnerId/invoices?status=&page=` | | One merchant's invoices |
| `POST /:partnerId/invoices` | | Invoice everything not invoiced yet, now (e.g. when an agreement ends). `409 NOTHING_TO_INVOICE`, `409 NOT_POSTPAID` |

Invoice: `id`, `partnerId`, `number` (`INV-YYYYMMDD-XXXXXX`), `periodStart`, `periodEnd`, `issuedAt`, `dueDate`, `totals: { deliveries, deliveryFees, cancellationFees, adjustments }`, `total`, `amountPaid`, `amountDue`, `status` (`open`, `overdue`, `paid`), `paidAt`.

To bill a failed delivery or waive a fee for a postpaid merchant, add an adjustment: it goes on the next invoice.

### Merchant pricing

> **City rate cards come first.** Deliveries picked up inside a city's rate card area (Kano motorcycles: minimum ₦1,500) are priced with that card, for both the customer app and merchants. Manage cards at `/api/admin/pricing/rate-cards`: see [RATE_CARDS_API.md](RATE_CARDS_API.md). The merchant rates below apply outside every card's area.

Merchant API quotes use these rates (the customer app has its own). Changes apply to new quotes within 30 seconds; quotes already given keep their fee.

| Endpoint | Body | Notes |
|---|---|---|
| `GET /admin/partners/pricing` | | The current rates (below), with `updatedAt`, `updatedBy` |
| `PATCH /admin/partners/pricing` | Any of the fields below | Only the fields you send change. Unknown fields and out-of-range values: `400 VALIDATION_FAILED` |
| `GET /admin/partners/pricing/preview?km=&weight=&itemType=` | | What a delivery of `km` straight-line km would cost now: `{ straightLineKm, chargedKm, fee: { baseFare, distanceFare, weightFare, itemSurcharge, minimumApplied, totalFare } }` |

| Field | Default | Range | Meaning |
|---|---|---|---|
| `baseFare` | 200 | 0 – 1,000,000 | Naira on every delivery |
| `pricePerKm` | 50 | 0 – 100,000 | Naira per km |
| `minimumFare` | 300 | 0 – 1,000,000 | The fee is never below this |
| `pricePerKg` | 20 | 0 – 100,000 | Naira per kg above `freeWeightKg` |
| `freeWeightKg` | 0 | 0 – 1,000 | Kilograms included |
| `itemSurcharges` | parcel 0, document 0, fragile 100, electronic 150, perishable 80, furniture 200 | 0 – 1,000,000 each | Extra naira by item type; send only the ones to change, e.g. `{ "fragile": 300 }` |
| `distanceMultiplier` | 1 | 1 – 3 | Straight-line km × this. 1 = pure straight line; e.g. 1.3 to allow for roads |
| `minDistanceMeters` | 100 | 0 – 10,000 | Closer than this: `LOCATIONS_TOO_CLOSE` |
| `maxDistanceKm` | 100 | 1 – 2,000 | Further than this (after the multiplier): `DISTANCE_TOO_LONG` |
| `roundTo` | 10 | 1 – 1,000 | The fee is rounded up to a multiple of this |
| `averageSpeedKmh` | 20 | 1 – 200 | For the time estimate |

Fee = max(`minimumFare`, `baseFare` + km × `pricePerKm` + chargeable kg × `pricePerKg` + item surcharge), rounded up to `roundTo`.

**Merchant commission:** each merchant can add its own commission on top of Riderr's fee (fixed naira or a % of the fee), set in the portal or per quote. It's shown to the shopper and kept by the merchant; Riderr charges only its fee, and riders are paid from Riderr's fee as usual.

**Failed deliveries** (`status: failed`, set from [Deliveries](#7-deliveries)) aren't charged or paid out automatically: no rule has been decided yet. Agree it with the merchant, then add an adjustment if needed.

### `GET /:partnerId/webhook-events?mode=live&status=&page=`

The merchant's webhook log. Use it to help a merchant whose updates aren't arriving: `lastResponseStatus` and `lastError` show what their server answered.

### Errors

`MERCHANT_NOT_FOUND` (404), `ALREADY_ACTIVE` (409), `VALIDATION_FAILED` (400), `DELIVERY_NOT_FOUND` (404, an adjustment's `deliveryId`), `INVOICE_NOT_FOUND` (404), `NOTHING_TO_INVOICE` / `NOT_POSTPAID` (409). `POST /admin/refunds/:paymentId/complete` on a merchant order's payment returns `400 MERCHANT_BILLED`.

---

## 16. Error codes

| Code | HTTP | Where |
|---|---|---|
| `INVALID_ID` | 400 | Any URL with an ID |
| `INVALID_STATUS`, `USE_CANCEL_ENDPOINT`, `REASON_REQUIRED`, `NO_RIDER`, `DELIVERY_CANCELLED` | 400 | Delivery status |
| `NOT_ASSIGNABLE`, `ALREADY_ASSIGNED`, `KYC_REQUIRED`, `BANK_ACCOUNT_REQUIRED`, `COMMISSION_LIMIT_REACHED` | 400 | Assign rider |
| `RIDER_BUSY` | 409 | Assigning a job to a rider who is full (3 jobs), on a ride, or too far away; `reason` says which |
| `CANCEL_FIRST` | 400 | Delete delivery |
| `PAYOUT_IN_PROGRESS` | 409 | Payout retry (needs `confirmedNotSent`) |
| `INVALID_INCENTIVE` | 400 | Create or edit a bonus programme |
| `NOT_CANCELLABLE`, `REASON_REQUIRED` | 400 | Cancel a reward |
| (message only) | 400 | KYC decisions: wrong status filter, already approved or rejected, missing note |
| (no code) | 401 / 403 | Missing token / not an admin |

---

## 17. Known limitations

**Still open:**
1. **Export is JSON only.** `format=csv` is accepted but ignored.
2. **Bulk notification with no `userIds` or `roles` goes to everyone.** The dashboard should always send one, or ask "send to everyone?" first.
3. **Admin password reset doesn't email the user** (`sendEmail` does nothing). Tell them the new password yourself.

**Fixed (these were listed as gaps before):**
- **Approving a rider** now sets `approvalStatus`, the field dispatch and assignment read, as well as `verificationStatus`.
- **Reassigning a delivery** works with `reassign: true`. Before, the reassignment code could never run.
- **Changing a delivery's status** only accepts real statuses. Before, it accepted names like `driver_assigned` or `in_transit` that failed when saved, and wrote to the wrong time fields. Cancelling now goes through the cancel endpoint, so the refund is queued.
- **Deleting a delivery** checks the real statuses. Before, an assigned or paid delivery could be deleted, leaving the rider stuck or skipping the refund.
- **Refunds:** `POST /admin/payments/:paymentId/refund` records a manual refund properly (same as `/refunds/:paymentId/complete`). Money is still refunded in Flutterwave by hand.
- **Suspending yourself:** admins can no longer suspend their own account, and malformed IDs are rejected (`INVALID_ID`) everywhere.
- **Notifications:** riders and users now actually receive admin notifications (approved, rejected, suspended, account updates, delivery status changes). Before, many of them failed silently because of an invalid notification type.
