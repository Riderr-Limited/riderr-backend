# Riderr API guide: rider app, customer app and admin

> **Building the riderr.ng website?** See [WEB_APP_API.md](WEB_APP_API.md): the same endpoints, plus the company portal and what's different in a browser.

Everything the apps need, in the order a rider uses it: sign up, verify identity, add a bank account, go online, take jobs, get paid, and the earnings, bonus and performance screens. After that come the customer-app changes and the admin endpoints.

**Conventions**

- **Base URL:** `https://<your-api>/api`. Every path below starts after `/api`.
- **Auth:** send `Authorization: Bearer <accessToken>`. Rider endpoints need a rider account (`role: driver`), customer endpoints a customer account, and admin endpoints an admin account.
- **Success:** `{ "success": true, "data": { ... } }`. Some endpoints also include a `message`.
- **Errors:** `{ "success": false, "message": "...", "code": "..." }`. Show `message` to the user, and branch on `code`. Every code is listed in [Error codes](#rider-error-codes).
- **IDs:** a malformed ID in a URL returns `400 INVALID_ID`.
- **Money:** amounts are in naira (NGN), as plain numbers.
- **Times:** dates are ISO 8601 (UTC). Schedule times (`"HH:mm"`) are **Nigeria time** (Africa/Lagos, UTC+1). Days are numbered `0` = Sunday to `6` = Saturday.

**Contents**

Part 1: Rider app
1. [Sign up and log in](#1-sign-up-and-log-in)
2. [Onboarding checklist](#2-onboarding-checklist)
3. [Identity verification (KYC)](#3-identity-verification-kyc)
4. [Bank account](#4-bank-account)
5. [Going online and sending location](#5-going-online-and-sending-location)
6. [How jobs reach the rider](#6-how-jobs-reach-the-rider)
7. [Delivery jobs](#7-delivery-jobs)
8. [Ride jobs](#8-ride-jobs)
9. [Getting paid, cash and commission](#9-getting-paid-cash-and-commission)
10. [Earnings dashboard](#10-earnings-dashboard)
11. [Hotspots / demand map](#11-hotspots--demand-map)
12. [Work schedule, zones and breaks](#12-work-schedule-zones-and-breaks)
13. [Bonuses, challenges and rewards](#13-bonuses-challenges-and-rewards)
14. [Performance and ratings](#14-performance-and-ratings)
15. [Push notifications and socket events](#15-push-notifications-and-socket-events)
16. [Rider error codes](#rider-error-codes)

Part 2: [Customer app changes](#part-2-customer-app-changes)
Part 3: [Admin endpoints](#part-3-admin-endpoints) (full reference: [ADMIN_API.md](ADMIN_API.md))
Part 4: [Server settings](#part-4-server-settings)

**Who is this for?** *Individual (solo) riders* sign up themselves and go through identity checks; they're paid into their own bank account. *Company riders* are added by a delivery company, which vouches for them and receives their pay. They skip identity checks, bank accounts, bonuses and referrals. Everything else works the same for both.

---

# Part 1: Rider app

> **The complete rider reference is [DRIVER_API.md](DRIVER_API.md):** sign-up to payout, including documents, profile, errands, chat and calls. This part is kept for the full example responses it links to.

> **Riders see only what they receive.** Every fare, offer and payment amount sent to the rider app is the rider's share (the customer's price minus Riderr's 10% commission). There is no fare breakdown, and Riderr's fee is never included. Details: [RIDER_EARNINGS_VIEW.md](RIDER_EARNINGS_VIEW.md).

## 1. Sign up and log in

### `POST /auth/signup-individual-driver` (no login)

```json
{
  "name": "Amina Bello Yusuf",
  "email": "amina@example.com",
  "phone": "08012345678",
  "password": "atleast8chars",
  "vehicleType": "bike",
  "plateNumber": "KAN123AB",
  "vehicleColor": "Red",
  "referralCode": "RDRK7M2Q"
}
```

| Field | Rules |
|---|---|
| `name` | **Full name exactly as on the NIN**, at least two words. The NIN check compares against it |
| `phone` | Nigerian: `08012345678` or `+2348012345678` |
| `password` | At least 8 characters |
| `vehicleType` | `bike`, `car`, `van` or `truck` |
| `plateNumber` | At least 5 characters, unique |
| `referralCode` | Optional. The code of the rider who invited them (see [Referrals](#get-driverreferral)). Not case-sensitive |

**Response (201):** `accessToken`, `refreshToken`, `user`, and `kyc: { status: "not_started", nextStep: "submit_nin" }`.

**Errors:**
- **400:** validation (`message` says what), or `INVALID_REFERRAL_CODE` (let them fix or remove the code).
- **409:** email or phone already used, or the plate number is already registered.

### Email verification, login, tokens

| Endpoint | Body | Notes |
|---|---|---|
| `POST /auth/verify-email` | `{ "email": "...", "token": "123456" }` | The 6-digit code sent by email |
| `POST /auth/resend-verification` | `{ "email": "..." }` | |
| `POST /auth/login` | `{ "email": "...", "password": "..." }` (or `phone`, or `emailOrPhone`) | Returns `accessToken` and `refreshToken` |
| `POST /auth/refresh` | `{ "refreshToken": "..." }` | New `accessToken` |
| `GET /auth/me` | | The logged-in user |
| `PUT /auth/profile` | `{ "name": "..." }` | Use this to fix the name after `NIN_NAME_MISMATCH` |
| `POST /auth/forgot-password`, `POST /auth/reset-password` | | As before |
| `PUT /notifications/push-token` | `{ "token": "ExponentPushToken[...]", "platform": "android" \| "ios" }` | Call after login. Pushes are sent through **Expo**, so register the Expo push token (`getExpoPushTokenAsync`), not a raw FCM/APNs token |

### Continue with Google / Apple

| Endpoint | Body | Notes |
|---|---|---|
| `POST /auth/google` | `{ "idToken": "...", "platform": "ios" \| "android" }` | ID token from the native Google SDK |
| `POST /auth/apple` | `{ "identityToken": "...", "rawNonce": "...", "authorizationCode": "...", "fullName": { "givenName", "familyName" }, "platform": "ios" }` | `rawNonce` is the unhashed value whose SHA-256 was given to Apple. Apple sends the name only the first time, so pass it whenever you have it |
| `POST /auth/complete-profile` (logged in) | `{ "phone": "080...", "name": "..." }` | Adds the phone a Google/Apple sign-up lacks. `409 PHONE_IN_USE` if another account has it (either `0...` or `+234...` form) |

Both return the same shape as `/auth/login`, plus `isNewUser`, `linked` and `needsProfile`. What happens:

1. An account already linked to this Google/Apple identity signs in, even if its email changed.
2. Otherwise an account with the **same email** gets linked (`linked: true`), as long as the provider verified the email. If that account had never verified its email, its password is removed and all its sessions end, because someone else may have registered that address.
3. Otherwise a new **customer** account is created: email-verified, `hasPassword: false`, no phone. When `needsProfile` is true, send the user to complete-profile before anything else.

Errors (all carry a `code`): `SOCIAL_TOKEN_INVALID` / `SOCIAL_TOKEN_EXPIRED` (401), `SOCIAL_EMAIL_MISSING` (400), `ACCOUNT_DEACTIVATED` / `ACCOUNT_DELETED` / `ACCOUNT_LOCKED` / `ROLE_NOT_ALLOWED` (403, admins and company admins can't use social sign-in), `EMAIL_NOT_VERIFIED_BY_PROVIDER` / `PROVIDER_ACCOUNT_MISMATCH` (409), `PROVIDER_NOT_CONFIGURED` (503), `RATE_LIMITED` (429; limit is 30 per IP per 15 minutes).

Accounts without a password (`user.hasPassword === false`):
- `POST /auth/login` returns `400 PASSWORD_NOT_SET` and says which provider to use.
- `POST /auth/change-password` (or `PUT /users/change-password`) sets a first password with just `{ newPassword }`. Forgot password works as well.
- `DELETE /users/account` takes `{ "confirm": "DELETE" }` in place of the password. When an account is deleted, its Apple grant is revoked.

Server env: `GOOGLE_CLIENT_IDS` (comma-separated; must include the **Web** client ID the app passes as `webClientId`, plus the iOS one), `APPLE_CLIENT_IDS` (default `com.usman260.rider`), and optionally `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (the Sign in with Apple `.p8` key, newlines may be written as `\n`). The Apple key is what makes revoke-on-delete work. On first start, the server switches the `phone_1` index to a partial unique index by itself.

---

## 2. Onboarding checklist

### `GET /kyc/status`

Call this after login and whenever the rider opens the app. It tells you which onboarding screen to show.

```json
{
  "success": true,
  "data": {
    "onboardingType": "individual",
    "required": true,
    "status": "in_progress",
    "canWork": false,
    "nextStep": "submit_selfie",
    "checks": {
      "nin":  { "status": "passed", "last4": "8901", "attemptsLeft": 2 },
      "face": { "status": "not_started", "attemptsLeft": 3 },
      "guarantors": { "status": "not_started", "required": 2, "confirmed": 0, "list": [] },
      "bankAccount": { "status": "not_started" }
    }
  }
}
```

| `nextStep` | Screen to show |
|---|---|
| `submit_nin` | NIN entry with a consent checkbox ([3.1](#31-nin)) |
| `submit_selfie` | Camera, front-facing, live capture only, not the gallery ([3.2](#32-selfie)) |
| `submit_vehicle` | Vehicle photo and registration papers ([DRIVER_API.md §5.3](DRIVER_API.md#53-vehicle)) |
| `add_guarantors` | Only if guarantors are switched back on ([3.3](#33-guarantors)) |
| `await_review` | "We're reviewing your application" |
| `add_bank_account` | Approved; now add a bank account ([4](#4-bank-account)) |
| `contact_support` | Rejected: show `rejectionReason` |
| `null` | All done, `canWork: true`: the rider can go online |

**Statuses:**
- **Each check:** `not_started`, `pending`, `passed`, `failed` or `manual_review`.
- **Overall:** `not_started`, `in_progress`, `pending_review`, `approved` or `rejected`.
- **Company riders** get `{ "onboardingType": "company", "required": false, "canWork": true }` and skip straight to going online.

---

## 3. Identity verification (KYC)

Individual riders pass these checks before they can work (by default: NIN, selfie, vehicle, bank account, admin approval):
1. **NIN:** it must exist with NIMC, and the name on it must match the account name.
2. **Selfie:** a live selfie, matched against the NIN photo. Can be switched off with `KYC_REQUIRE_SELFIE=false`; then `checks.face.status` is `"not_required"` and `nextStep` never says `submit_selfie`.
3. **Vehicle:** the plate number and a vehicle photo (plate visible). Registration papers are only asked for if `KYC_VEHICLE_DOCS` includes `vehicle_registration` (`checks.vehicle.required` lists what is needed): `POST /kyc/vehicle` ([DRIVER_API.md §5.3](DRIVER_API.md#53-vehicle)). The plate number can be checked on the national register first with `POST /kyc/vehicle/plate` ([Checking the plate number](DRIVER_API.md#checking-the-plate-number)).
4. **Bank account:** asked for before the review wait (`nextStep: "add_bank_account"`), so the rider finishes in one sitting.
5. **Admin approval:** a Riderr admin approves the application.

**Guarantors are switched off for now.** Section 3.3 only applies if Riderr turns them back on.

**Provider:** the checks run through Prembly. If Prembly is unreachable, the rider gets `503 KYC_PROVIDER_UNAVAILABLE` ("try again in a few minutes"), and the failed try **doesn't** use up an attempt.

### 3.1 NIN

`POST /kyc/nin`

```json
{ "nin": "12345678901", "consent": true }
```

`consent` must be `true`: the rider agrees to Riderr checking their NIN with NIMC. Show the consent text next to the checkbox. Returns the same as `GET /kyc/status`.

| Error `code` | Meaning |
|---|---|
| `CONSENT_REQUIRED` | The box isn't ticked |
| `INVALID_NIN` | Not 11 digits |
| `NIN_NOT_FOUND` | NIMC has no record of it |
| `NIN_NAME_MISMATCH` | The name doesn't match the NIN. The rider fixes their name (`PUT /auth/profile`), then tries again |
| `NIN_IN_USE` (409) | The NIN is already on another Riderr account |
| `NIN_ATTEMPTS_EXCEEDED` (429) | 3 tries used. They contact support; an admin can reopen the application |
| `KYC_PROVIDER_UNAVAILABLE` (503) | Verification service down; try later (no attempt used) |
| `KYC_TRY_LATER` (429) | Too many checks on this NIN in a short time; try in 10 minutes (no attempt used) |

A partial name match returns 200 with `nin.status: "manual_review"`. The rider carries on, and an admin decides later.

### 3.2 Selfie

`POST /kyc/selfie`: `multipart/form-data` with one field, **`selfie`** (JPEG, PNG or WEBP, at most 8 MB). Use the front camera with live capture. Returns the same as `GET /kyc/status`.

| Error `code` | Meaning |
|---|---|
| `NIN_REQUIRED` | Do the NIN step first |
| `INVALID_IMAGE` | The file isn't an image |
| `FACE_FAILED` | Not a live photo, or it doesn't match the NIN photo. `message` says what to fix (lighting, glasses, caps) |
| `FACE_ATTEMPTS_EXCEEDED` (429) | 3 tries used |
| `KYC_PROVIDER_UNAVAILABLE` (503), `KYC_TRY_LATER` (429) | As above |

A borderline match returns 200 with `face.status: "manual_review"`. Selfies are encrypted and stored privately; only admins can view them.

### 3.3 Guarantors

`POST /kyc/guarantors`

```json
{
  "guarantors": [
    { "name": "Musa Ibrahim", "phone": "08031110001", "relationship": "family", "address": "12 Zoo Rd, Kano", "occupation": "Teacher" },
    { "name": "Grace Okafor", "phone": "08031110002", "relationship": "employer" }
  ]
}
```

- **`relationship`:** `family`, `employer`, `religious_leader`, `community_leader`, `friend`, `colleague` or `other`.
- **Phones:** the rider can't use their own phone number, and the two guarantors need different numbers. There can be at most 2 active guarantors.
- **Links:** the response has a **`link` for each guarantor, returned only this once.** Open the share sheet (SMS or WhatsApp) so the rider can send it. Links expire after 72 hours.

```json
{ "success": true, "data": { "guarantors": [ { "id": "6b0d...", "name": "Musa Ibrahim", "link": "https://riderr.ng/guarantor/<token>", "expiresAt": "2026-12-04T10:00:00.000Z" } ] } }
```

| Endpoint | Use |
|---|---|
| `POST /kyc/guarantors/:guarantorId/link` | New link (the old one stops working). For an expired or lost link |
| `DELETE /kyc/guarantors/:guarantorId` | Remove a guarantor who declined or failed, so the rider can add someone else |

**The guarantor's side:** this is a web page, not the app. It uses the link's token to call the public endpoints:
- `GET /guarantors/:token`
- `POST /guarantors/:token/otp`
- `POST /guarantors/:token/otp/verify` with `{ "code" }`
- `POST /guarantors/:token/respond` with `{ "accept": true, "nin", "consent": true }` or `{ "accept": false }`

The guarantor's NIN name must match the name the rider entered. [KYC_API.md](KYC_API.md) has the details for the web page.

The rider gets a push notification when a guarantor confirms, declines or fails. Once everything is in, the application goes to admin review (`nextStep: "await_review"`).

---

## 4. Bank account

Individual riders are paid straight into their own bank account. **They can't go online, accept jobs or be offered jobs until they've added one** (`BANK_ACCOUNT_REQUIRED`).

### `GET /payments/banks` (no login needed)

```json
{ "success": true, "data": [ { "code": "058", "name": "GTBank" }, { "code": "044", "name": "Access Bank" } ] }
```
The list is cached for a day. If it can't be loaded at all, you get `503 BANK_LIST_UNAVAILABLE`; ask the rider to try again.

### `PUT /driver/bank-account`

```json
{ "bankCode": "058", "accountNumber": "0234567890", "bankName": "GTBank" }
```

The account is looked up with the bank, and **the account name must match the rider's NIN name**.

```json
{
  "success": true,
  "message": "Bank account saved. You can withdraw 850 from Earnings.",
  "data": { "bankName": "GTBank", "bankCode": "058", "accountName": "AMINA BELLO YUSUF", "accountNumber": "******7890", "verified": true, "balance": { "available": 850, "withdrawable": 850, "canWithdraw": true, "...": "same as GET /driver/earnings/balance" } }
}
```

Nothing is sent automatically: `data.balance` shows what the rider can now withdraw ([Withdrawing earnings](#withdrawing-earnings-individual-riders)). `balance` is `null` for company riders.

**Errors:**
- **400 `ACCOUNT_NAME_MISMATCH`:** the account isn't in the rider's name.
- **400:** the bank couldn't find the account ("Check the bank and account number").

### `GET /driver/bank-account`

Returns the saved account, masked.

---

## 5. Going online and sending location

### `POST /driver/online-status`

```json
{ "isOnline": true }
```

| Error `code` (403) | Show the rider |
|---|---|
| `KYC_REQUIRED` | Finish verification (go to `GET /kyc/status`) |
| `BANK_ACCOUNT_REQUIRED` | Add a bank account |
| `COMMISSION_LIMIT_REACHED` | They owe too much cash commission. The response has the amount owed and the limit. Pay it ([9](#9-getting-paid-cash-and-commission)) |

`{ "isOnline": false }` takes the rider offline. Going online or offline also ends a break ([12](#12-work-schedule-zones-and-breaks)).

### `POST /driver/location`

```json
{ "lat": 12.0021, "lng": 8.5167, "accuracy": 12, "heading": 90, "speed": 8.5, "address": "optional" }
```

**Keep sending this every 1-2 minutes while the rider is online,** including during jobs. It's used for:
- **Dispatch:** who is near a pickup.
- **Customer tracking.**
- **The hotspots map.**
- **Active hours:** if no location arrives for 30 minutes, the rider stops counting as active.

The rider must be online.

---

## 6. How jobs reach the rider

The best riders near a pickup are offered each job first, in **waves**:

| Wave | Who | When |
|---|---|---|
| 1 | Top 3 riders | As soon as the customer has paid (every job is paid in the app first) |
| 2 | Next 5 | After 30 s with no accept, or as soon as all of wave 1 decline |
| Final | Every eligible rider nearby, including riders who come online later | After another 30 s |

**How riders are ranked:** customer rating (weighted by how many reviews they have), distance (within 25 km), and reliability (jobs completed versus jobs cancelled or failed). [Performance](#14-performance-and-ratings) shows the rider these numbers.

**Who is never offered jobs:**
- Riders who are offline or on a break.
- Riders already carrying 3 jobs, on a ride, or whose other jobs are more than 3 km from this pickup ([details](DRIVER_API.md#several-jobs-at-once-up-to-3)).
- Riders outside their [preferred zones](#put-driverzones), if they limited themselves to them.
- Individual riders without approved KYC or a bank account.
- Riders over the commission limit.
- For rides, riders whose vehicle type doesn't match.

**New job alerts:** a push notification plus a socket event (`delivery:new_request` or `ride:new_request`, with pickup, drop-off, fare and distance).

**Lists of offered jobs:**

| Endpoint | Returns |
|---|---|
| `GET /deliveries/driver/nearby?lat=&lng=` | Delivery requests offered to this rider |
| `GET /rides/driver/nearby?lat=&lng=` | Ride requests offered to this rider, nearest first |

Accepting a job that hasn't been offered to this rider yet returns `403 NOT_OFFERED_YET`.

**Several jobs at once:** a rider can carry up to 3 deliveries or errands with pickups within 3 km of each other; rides can't be combined. `GET /driver/active-jobs` returns `{ jobs, count, max, canTakeMore, canTakeRides, stackRadiusKm }`. Full: `409 JOB_LIMIT_REACHED`; too far: `409 JOB_TOO_FAR`; ride mixing: `409 ACTIVE_JOB`. Full details: [DRIVER_API.md](DRIVER_API.md#several-jobs-at-once-up-to-3).

**Scheduled deliveries** are booked from the marketplace: `GET /deliveries/marketplace?lat=&lng=`, `POST /deliveries/:deliveryId/claim`, `POST /deliveries/:deliveryId/unclaim`, `GET /driver/scheduled` ([details](DRIVER_API.md#scheduled-deliveries-marketplace)).

---

## 7. Delivery jobs

| Step | Endpoint | Notes |
|---|---|---|
| Accept | `POST /deliveries/:deliveryId/accept` | `403 NOT_OFFERED_YET`; `400` if another rider already took it. Also needs KYC, a bank account, and being under the commission limit |
| Offer (negotiable requests) | `POST /deliveries/:deliveryId/offers { action: "accept" }` or `{ action: "counter", amount }`; withdraw with `DELETE /deliveries/:deliveryId/offers/mine` | Requests with `negotiable: true` take offers instead of `/accept` (`409 NEGOTIATED_USE_OFFERS`). The customer chooses, pays, then the rider gets `delivery:assigned`. See [NEGOTIATION_API.md](NEGOTIATION_API.md) |
| Decline | `POST /deliveries/:deliveryId/reject` `{ "reason": "Too far" }` | Only open requests (`NOT_OPEN` otherwise). Declining doesn't count as a cancellation |
| Picked up | `POST /deliveries/:deliveryId/start { "code" }` | The sender's pickup code: the 6 digits or the scanned QR text. `CODE_REQUIRED`, `CODE_INVALID` (`attemptsLeft`), `423 CODE_LOCKED` after 5 wrong tries. **When the delivery has `handover.pickupCodeRequired: false`** (merchant deliveries), don't ask for a code: send `{}` |
| Delivered | `POST /deliveries/:deliveryId/complete { "code" }` | The recipient's delivery code, same rules ([details](DRIVER_API.md#pickup-and-delivery-codes-qr-or-6-digits)) |
| Delivered, several stops | the same endpoint, once per stop | Checks the code of the stop in `dropoff`. While stops remain: `data.allDelivered: false`, `stopsRemaining`, and `data.delivery` with the new `dropoff` and `stops`; keep the job open. `409 CODE_FOR_OTHER_STOP`: the code belongs to another recipient (not counted as a wrong try). See [Several stops](#several-stops-one-delivery-2-to-5-recipients) |
| Change the next stop | `POST /deliveries/:deliveryId/stops/:stopId/next` | E.g. a recipient isn't in yet. `409 STOP_ALREADY_DELIVERED` |
| Current job | `GET /deliveries/driver/active` | |
| History | `GET /deliveries/driver/my-deliveries` | |
| Details | `GET /deliveries/:deliveryId` | Only the customer, the assigned rider, the company and admins can see it |
| Need help | `POST /rescue/deliveries/:deliveryId/request-help` `{ "reason", "details", "currentLat", "currentLng" }` | Breakdown or accident after pickup: another rider is sent |

**Payment:** every delivery is paid in the app before it's offered (no cash on delivery). When the customer confirms the delivery, the rider's share is sent to their bank automatically ([9](#9-getting-paid-cash-and-commission)).

**Errands:** the item money is sent to the rider when they start the errand, and the fee after the customer confirms ([details](DRIVER_API.md#13-errands-and-pay-on-delivery-jobs)).

### Rider cancels: `POST /deliveries/:deliveryId/cancel` `{ "reason": "Bike broke down" }`

| When | What happens |
|---|---|
| Before pickup | The delivery goes to **other riders**, never back to this one. The rider is freed, and the customer pays no fee and is told "Finding you another rider". Response: `data.redispatched: true` |
| The delivery's 3rd rider cancellation | The delivery is cancelled and the customer gets a full refund. Response: `data.redispatched: false` |
| After pickup | Refused with `ITEM_PICKED_UP`. Finish the delivery, or use the help request above |

Each cancellation lowers the rider's reliability score, so they're offered jobs later.

---

## 8. Ride jobs

Rides are paid in the app before they're offered.

| Step | Endpoint | Notes |
|---|---|---|
| Accept | `POST /rides/:rideId/accept` | The first rider wins; others get `409 RIDE_TAKEN`. Also `NOT_OFFERED_YET`, `BANK_ACCOUNT_REQUIRED`, `COMMISSION_LIMIT_REACHED` |
| Decline | `POST /rides/:rideId/reject` `{ "reason": "..." }` | |
| Arrived at pickup | `POST /rides/:rideId/arrive` | Optional |
| Trip started | `POST /rides/:rideId/start` | Order is enforced: accepted → arrived → started → completed |
| Trip completed | `POST /rides/:rideId/complete` | No body. The fare is fixed at booking. The response includes `payout` (`status: "paid"`, the amount, and any `commissionDeducted`) |
| Current ride | `GET /rides/active` | |
| History | `GET /rides/driver/my-rides` | |

### Rider cancels: `POST /rides/:rideId/cancel` `{ "reason": "..." }`

- **Before the trip starts:** the ride goes to other riders (`data.redispatched: true`). After 3 rider cancellations it's cancelled and fully refunded to the customer.
- **After the trip starts:** refused with `TRIP_IN_PROGRESS`.

---

## 9. Getting paid, cash and commission

**In-app jobs (card or transfer):**
- **Commission:** Riderr keeps its commission; the rest is the rider's.
- **Individual riders:** the rest goes into the rider's **Riderr balance**, and the rider **withdraws it** when they want (below).
- **Company riders:** it's paid to the company automatically.
- **Timing:** for rides, when the trip completes. For deliveries and errands, when the customer confirms.

**Older cash jobs** (new deliveries are all paid in the app):
- **The fare:** the rider keeps the whole fare.
- **Commission:** Riderr's commission on it becomes a debt (`commission.owed`).
- **Recovery:** the debt is taken out of the rider's **next in-app payout** automatically. The rider can also pay it in the app.

**The limit:** above ₦5,000 owed (Riderr can change this), the rider is taken offline and can't work until they pay it down (`COMMISSION_LIMIT_REACHED`).

### `GET /driver/commission`

```json
{
  "success": true,
  "data": {
    "owed": 1200, "limit": 5000, "overLimit": false,
    "totalCharged": 3000, "totalDeducted": 1500, "totalPaidByRider": 300, "totalSettledManually": 0,
    "openJobs": [ { "paymentId": "6b0d...", "job": { "type": "delivery", "id": "6b0c..." }, "fare": 2000, "commission": 300, "recovered": 0, "status": "owed" } ],
    "message": "You owe ₦1,200 in commission from cash jobs. Pay it in the app, or it will be deducted from your next card or transfer job."
  }
}
```

### `POST /driver/commission/pay`

```json
{ "method": "card", "amount": 1200 }
```
- **`method`:** `card` or `bank_transfer`.
- **`amount`:** optional; it defaults to everything owed. The minimum is ₦100.

```json
{
  "success": true,
  "data": {
    "paymentId": "6b0e...", "reference": "RIDERR-...", "amount": 1200, "method": "card",
    "next": { "endpoint": "POST /api/payments/charge-card", "body": { "reference": "RIDERR-...", "cardDetails": "{ number, cvv, expiry_month, expiry_year, pin? }" } },
    "polling": { "url": "/api/payments/status/RIDERR-...", "intervalSeconds": 5 }
  }
}
```

**Paying:**
- **Card:** call `POST /payments/charge-card { reference, cardDetails }`, then `POST /payments/submit-otp` or `POST /payments/submit-pin` if asked.
- **Bank transfer:** the response has `bankDetails` (a one-off account to transfer into). If that can't be created, you get `503`; ask the rider to pay by card.
- **Confirmation:** poll `polling.url` until the payment is successful, then refresh `GET /driver/commission`. The rider also gets a push notification.

**Earnings records** are in [section 10](#10-earnings-dashboard).

---

### Withdrawing earnings (individual riders)

Job earnings are **not** sent to the bank after each job. They go into the rider's **Riderr balance**, and the rider taps **Withdraw** when they want the money. Company riders' earnings still go to their company automatically.

**`GET /driver/earnings/balance`**

```json
{ "success": true, "data": {
    "currency": "NGN",
    "available": 5100, "jobs": 3,
    "commissionToDeduct": 0, "withdrawable": 5100,
    "beingSent": 0, "paidToBank": 12400,
    "minimum": 100,
    "canWithdraw": true, "blockedReason": null,
    "bankAccount": { "bankName": "GTBank", "accountLast4": "7890" },
    "lastWithdrawal": { "id": "6b12...", "amount": 3400, "jobs": 2, "amountSent": 3400, "status": "paid", "problem": null, "createdAt": "..." } } }
```

- **Enable the Withdraw button** with `canWithdraw`. When it's `false`, `blockedReason` says why: `BANK_ACCOUNT_REQUIRED`, `BELOW_MINIMUM`, `WITHDRAWAL_IN_PROGRESS` or `INDIVIDUAL_ONLY`.
- **`withdrawable`** is what reaches the bank: `available` minus any commission the rider owes.
- **Commission owed** (from older cash jobs or errand debt) is settled from new earnings as soon as they reach the balance, so the debt never blocks a rider who has money waiting.

**`POST /driver/earnings/withdraw`** (no body) sends the whole balance in one transfer:

```json
{ "success": true, "message": "5,100 sent to your GTBank account",
  "data": { "withdrawalId": "6b12...", "jobs": 3, "amount": 5100, "commissionDeducted": 0, "amountSent": 5100, "bank": { "bankName": "GTBank", "accountLast4": "7890" }, "status": "paid", "reference": "RIDERR-EARN-6b12..." } }
```

| Response | Meaning | Show |
|---|---|---|
| `200`, `status: "paid"` | Sent | `message` |
| `202`, `status: "checking"` | The bank didn't answer in time; Riderr is checking | `message`. Don't let them withdraw again until the balance shows `canWithdraw` |
| `400 BANK_ACCOUNT_REQUIRED` | No verified bank account | Open the bank account screen |
| `400 BELOW_MINIMUM` | Under `minimum` (₦100) | |
| `409 WITHDRAWAL_IN_PROGRESS` | One is already being sent | Refresh |
| `502 WITHDRAWAL_FAILED` | The transfer was refused. The money **stays in the balance** | `message`. `reason` is `PAYOUT_BANK_DETAILS` (rider should check their bank account) or a Riderr-side code (try later) |
| `403 INDIVIDUAL_ONLY` | Company rider | Hide the button |

- **Disable the button** while the request runs. Two taps never send the money twice.
- **History:** `GET /driver/earnings/withdrawals?page=1` lists withdrawals (same fields as `lastWithdrawal`).
- **In job history** (`GET /driver/earnings/history`), a job in the balance shows `payout.status: "in_balance"`.
- **If the bank refuses a transfer later,** the money goes back into the balance and the rider gets a `withdrawal_failed` notification.
- **Bonuses are separate:** they're withdrawn with `POST /driver/rewards/withdraw`.

## 10. Earnings dashboard

### `GET /driver/dashboard`

Everything for the earnings home screen in one call.

```json
{
  "success": true,
  "data": {
    "currency": "NGN",
    "timezone": "Africa/Lagos",
    "paidTo": "rider",
    "today": {
      "from": "2026-11-30T23:00:00.000Z", "to": "2026-12-01T15:00:00.000Z",
      "jobs": 3, "deliveries": 3, "rides": 0,
      "fares": 6000, "commission": 900,
      "jobEarnings": 5100,
      "bonuses": 1400,
      "totalEarnings": 6500,
      "activeHours": 2,
      "earningsPerJob": 1700,
      "earningsPerActiveHour": 3250,
      "cash": { "jobs": 1, "collected": 1000, "commissionCharged": 150 },
      "inApp": {
        "jobs": 2, "earned": 4250, "paidToBank": 1700, "commissionDeductedFromPayouts": 0,
        "beingSent": 0, "failed": 0, "failedJobs": 0, "awaitingCustomerConfirmation": 2550
      },
      "daily": [{ "date": "2026-12-01", "jobs": 3, "fares": 6000, "commission": 900, "earnings": 5100, "cash": 1000, "inApp": 4250 }]
    },
    "thisWeek": { "...": "same fields as today, Monday to now" },
    "thisMonth": { "...": "same fields, 1st of the month to now" },
    "goals": {
      "daily": { "target": 10000, "earned": 6500, "remaining": 3500, "percent": 65, "reached": false },
      "weekly": null
    },
    "pending": { "inBalance": 1700, "payoutsBeingSent": 0, "payoutsFailed": 0, "payoutsFailedJobs": 0, "awaitingCustomerConfirmation": 2550 },
    "bonuses": { "available": 1400, "withdrawing": 0, "paid": 2900, "totalEarned": 4300 },
    "withdrawable": { "rewardsAvailable": 1400, "commissionToDeduct": 0, "amount": 1400, "minimum": 500, "canWithdraw": true },
    "earningsBalance": { "available": 1700, "jobs": 1, "withdrawable": 1700, "minimum": 100, "canWithdraw": true, "blockedReason": null, "...": "same as GET /driver/earnings/balance" },
    "commissionOwedNow": 0,
    "bankAccount": { "bankName": "GTBank", "accountLast4": "7890" },
    "notes": {
      "jobPayouts": "In-app job earnings go into your Riderr balance after each job. Withdraw them to your bank any time (see earningsBalance).",
      "withdrawable": "Bonuses build up here until you withdraw them."
    }
  }
}
```

| Field | Meaning |
|---|---|
| `jobEarnings` | The rider's share of fares (fare minus Riderr's commission), deliveries and rides |
| `bonuses` | Bonuses earned in the period |
| `totalEarnings` | `jobEarnings + bonuses` |
| `activeHours` | Hours online, not on a break, with the app sending location. Time on a job counts |
| `earningsPerActiveHour` | `totalEarnings / activeHours`. `null` under 6 minutes online |
| `cash.collected` | Fares collected in cash. The commission on these is owed (`commissionOwedNow`) |
| `inApp.paidToBank` | Actually transferred to the rider's bank |
| `inApp.awaitingCustomerConfirmation` | In-app jobs the customer hasn't confirmed yet |
| `earningsBalance` | Job earnings the rider can withdraw now. Drives the **Withdraw** button (`canWithdraw`) |
| `pending.inBalance` | This month's job earnings still in the balance |
| `pending.payoutsFailed` | Company payouts that failed, or a withdrawal Riderr is checking |
| `withdrawable.amount` | Bonus money the rider can withdraw now, after any commission owed |
| `goals` | `null` when no goal is set |

### `PUT /driver/goals`

```json
{ "daily": 10000, "weekly": 50000 }
```
Either field may be sent alone; `0` removes a goal. Returns `{ "goals": { "daily": 10000, "weekly": 50000 } }`.

**Errors:** `INVALID_GOAL`, `NOTHING_TO_UPDATE`.

### `GET /driver/earnings?period=today|week|month|year|all`

Totals for any period, or for a custom range with `startDate=2026-11-01&endDate=2026-11-30`:
- **Earnings:** `fares`, `commission`, `netEarnings`, and job counts.
- **`inApp`:** paid to the bank, deducted, being sent, failed, or waiting for the customer.
- **`cash`:** what was collected and the commission charged.
- **Also:** `commissionOwedNow`, `paidTo`, and a `daily` list.

### `GET /driver/earnings/history?page=1&limit=20&type=delivery|ride&method=cash|app`

One line per job, newest first:

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "paymentId": "6b0d...", "type": "delivery", "jobId": "6b0d...", "referenceId": "RID-12345",
        "from": "Zoo Road, Kano", "to": "Bompai, Kano",
        "date": "2026-12-01T10:15:00.000Z", "method": "app",
        "fare": 2000, "commission": 300, "earnings": 1700,
        "payout": {
          "status": "paid", "paidTo": "driver", "amountSent": 1700, "commissionDeducted": 0,
          "sentAt": "2026-12-01T10:20:00.000Z", "reference": "PAYOUT-...", "problem": null
        }
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 42, "pages": 3 }
  }
}
```

**`payout.status` values:**
- **In-app jobs:** `paid`, `processing`, `failed` (with a `problem` message) or `awaiting_customer_confirmation`.
- **Cash jobs:** `cash_collected`, with `commissionStatus` and `commissionStillOwed`.

`GET /payments/driver-earnings` and `GET /driver/stats` return the same numbers in their older formats.

---

## 11. Hotspots / demand map

### `GET /driver/hotspots?lat=12.0&lng=8.5&radiusKm=25`

The response also has `requests`: live delivery requests within 25 km that the rider can accept from the map. See [DRIVER_API.md §17](DRIVER_API.md#17-hotspots-demand-map) for the fields.

| Query | Required | Notes |
|---|---|---|
| `lat`, `lng` | no | Where to centre the map. Defaults to the rider's last location |
| `radiusKm` | no | 1-25, default 10 |

The area is split into ~1 km zones. For each zone:
- **`expectedOrdersPerHour`:** orders picked up there in the last 4 weeks, at this time of day (±1 hour), on the same kind of day (weekday or weekend).
- **`openRequestsNow`:** deliveries and rides waiting there right now.
- **`ridersNearby`:** riders online and free there.
- **`demandLevel`:** `low`, `medium`, `high` or `very_high`.
- **`estimatedWaitMinutes`:** a rough wait for an order there, or `null` with no recent demand.

Only counts are sent, never customer addresses. A zone with a single past order is hidden unless an order is open there now. Results refresh every minute.

```json
{
  "success": true,
  "data": {
    "generatedAt": "2026-12-01T09:00:00.000Z",
    "center": { "lat": 12.0, "lng": 8.5 },
    "radiusKm": 10,
    "cellSizeKm": 1,
    "basedOn": { "historyDays": 28, "timeWindow": "this time of day ±1 hour", "dayType": "weekdays" },
    "zones": [
      {
        "id": "1333:9419",
        "center": { "lat": 12.00229, "lng": 8.54627 },
        "bounds": { "south": 11.9978, "west": 8.5417, "north": 12.0068, "east": 8.5509 },
        "demandLevel": "high",
        "expectedOrdersPerHour": 0.4,
        "openRequestsNow": 2,
        "ridersNearby": 0,
        "estimatedWaitMinutes": 5,
        "score": 2.4,
        "distanceKm": 5,
        "inPreferredZone": false
      }
    ],
    "suggestions": [
      { "zoneId": "1333:9419", "center": { "lat": 12.00229, "lng": 8.54627 }, "distanceKm": 5, "demandLevel": "high", "estimatedWaitMinutes": 5, "reason": "2 orders waiting now, 0 riders nearby" }
    ],
    "heatmap": [{ "lat": 12.00229, "lng": 8.54627, "weight": 2.4 }]
  }
}
```

**Building the screen:**
- **Heat map layer:** use `heatmap`.
- **Zone squares:** draw `bounds` as rectangles coloured by `demandLevel`.
- **"Best places to wait now":** up to 3 cards from `suggestions`, with `reason` as the subtitle.
- **Zones are sorted best first.**

**Errors:** `LOCATION_REQUIRED` (400): no `lat`/`lng` was sent and the rider has no location yet.

---

## 12. Work schedule, zones and breaks

### `GET /driver/schedule`

```json
{
  "success": true,
  "data": {
    "timezone": "Africa/Lagos",
    "status": {
      "isOnline": true, "isAvailable": true,
      "paused": false, "pausedUntil": null, "pauseReason": null,
      "inShift": true,
      "currentShift": { "day": 1, "start": "08:00", "end": "17:00", "dayName": "Monday", "overnight": false },
      "nextShift": { "day": 3, "start": "08:00", "end": "12:00", "dayName": "Wednesday", "overnight": false, "startsAt": "2026-12-03T07:00:00.000Z" }
    },
    "schedule": [{ "day": 1, "start": "08:00", "end": "17:00", "dayName": "Monday", "overnight": false }],
    "shiftReminders": true,
    "autoOfflineAtShiftEnd": false,
    "preferredZones": [{ "name": "Sabon Gari", "lat": 12.0, "lng": 8.52, "radiusKm": 3 }],
    "onlyPreferredZones": false,
    "goals": { "daily": 10000, "weekly": 0 }
  }
}
```

### `PUT /driver/schedule`

```json
{
  "schedule": [
    { "day": 1, "start": "08:00", "end": "17:00" },
    { "day": 5, "start": "20:00", "end": "02:00" }
  ],
  "shiftReminders": true,
  "autoOfflineAtShiftEnd": false
}
```
Send any of the fields. `schedule` replaces the whole week; `[]` clears it.
- **Times:** `"HH:mm"`, 24-hour Nigeria time. An end before the start runs past midnight (the Friday 20:00-02:00 shift above ends at 2am on Saturday). At most 21 shifts.
- **`shiftReminders`:** a push notification 15 minutes before each shift if the rider is offline.
- **`autoOfflineAtShiftEnd`:** take the rider offline when a shift ends (never during a job).
- **The schedule doesn't block anyone:** riders can still go online any time.

Returns the same as `GET /driver/schedule`. **Errors:** `INVALID_SCHEDULE`, `NOTHING_TO_UPDATE`.

### `PUT /driver/zones`

```json
{
  "preferredZones": [{ "name": "Sabon Gari", "lat": 12.0, "lng": 8.52, "radiusKm": 3 }],
  "onlyPreferredZones": true
}
```
- **Zones:** up to 5, `radiusKm` 0.5-20.
- **`onlyPreferredZones: true`:** the rider is only offered jobs picked up inside their zones. It needs at least one zone (`NO_ZONES`). With `false`, zones only highlight the hotspots map.

Returns the same as `GET /driver/schedule`. **Errors:** `INVALID_ZONES`, `NO_ZONES`, `NOTHING_TO_UPDATE`.

### `POST /driver/pause`

```json
{ "minutes": 30, "reason": "Lunch" }
```
The rider stays online but gets **no new offers** until the break ends. `minutes` must be 5-480, and the rider must be online (`NOT_ONLINE`). A job in progress is unaffected, and break time doesn't count as active hours. When it ends, the rider gets a "You're back" push. Returns `status` as in `GET /driver/schedule`.

**Errors:** `INVALID_PAUSE`, `NOT_ONLINE`.

### `POST /driver/resume`

Ends the break now. Returns `status`.

---

## 13. Bonuses, challenges and rewards

Individual riders only. Admins set up programmes ([Part 3](#bonus-programmes)). There are three kinds:

| `type` | How a rider earns it | Example |
|---|---|---|
| `challenge` | Complete `target` jobs in a day, week or campaign | "Complete 5 deliveries today, earn ₦1,000". Weekend challenge: `daysOfWeek: [0, 6]` |
| `peak_pay` | `perJobBonus` for every job completed in a peak window | "+₦200 per job, Fri-Sat 17:00-21:00" |
| `referral` | A rider you referred completes `referralJobsRequired` jobs | "₦1,500 when your friend completes 10 jobs" |

**How bonuses are awarded:**
- **Automatic:** bonuses are checked every 5 minutes, and immediately when the rider opens the bonuses screen or the dashboard.
- **Notification:** each bonus sends a push (`data.type: "reward_earned"`).
- **What counts:** only completed jobs (delivered deliveries, completed rides). A bonus is never paid twice.

### `GET /driver/incentives`

```json
{
  "success": true,
  "data": {
    "eligible": true,
    "incentives": [
      {
        "id": "6b0e...", "type": "challenge", "title": "Complete 5 today", "description": "Earn ₦1,000 extra",
        "jobTypes": ["delivery", "ride"], "zone": null,
        "startsAt": "2026-12-01T00:00:00.000Z", "endsAt": null, "upcoming": false,
        "reward": 1000, "period": "daily", "daysOfWeek": null,
        "progress": {
          "completed": 3, "target": 5, "remaining": 2, "percent": 60,
          "periodStartsAt": "2026-11-30T23:00:00.000Z", "periodEndsAt": "2026-12-01T23:00:00.000Z",
          "earned": false, "rewardStatus": null
        }
      },
      {
        "id": "6b0f...", "type": "peak_pay", "title": "Evening peak",
        "perJobBonus": 200, "dailyCapPerRider": 10,
        "windows": [{ "days": [5, 6], "start": "17:00", "end": "21:00" }],
        "progress": {
          "activeNow": false,
          "nextWindow": { "startsAt": "2026-12-05T16:00:00.000Z", "start": "17:00", "end": "21:00" },
          "jobsToday": 0, "earnedToday": 0
        }
      },
      {
        "id": "6b10...", "type": "referral", "title": "Refer a rider", "reward": 1500, "referralJobsRequired": 10,
        "progress": {
          "referred": [{ "name": "Musa", "joinedAt": "2026-11-28T10:00:00.000Z", "jobsCompleted": 4, "jobsRequired": 10, "rewarded": false }]
        }
      }
    ]
  }
}
```

**Notes:**
- **Upcoming programmes:** programmes starting within 7 days are included with `upcoming: true`.
- **Company riders:** they get `eligible: false`. Show the list but explain that bonuses are for individual riders.
- **Zones:** `zone` (when set) means only jobs picked up in that area count.

### `GET /driver/rewards?page=1&limit=20&status=available|withdrawing|paid|cancelled`

```json
{
  "success": true,
  "data": {
    "balance": { "available": 1400, "withdrawing": 0, "paid": 2900, "totalEarned": 4300 },
    "withdrawable": { "rewardsAvailable": 1400, "commissionToDeduct": 400, "amount": 1000, "minimum": 500, "canWithdraw": true },
    "items": [
      { "id": "6b11...", "type": "peak_pay", "title": "Evening peak", "description": "Peak pay for a delivery completed at peak time", "amount": 200, "status": "available", "earnedAt": "2026-12-01T17:30:00.000Z" }
    ],
    "recentWithdrawals": [
      { "id": "6b12...", "amount": 2900, "commissionDeducted": 400, "amountSent": 2500, "status": "paid", "bank": { "bankName": "GTBank", "accountLast4": "7890" }, "error": null, "createdAt": "...", "completedAt": "..." }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 5, "pages": 1 }
  }
}
```

### `POST /driver/rewards/withdraw`

No body. It sends the **whole available bonus balance** to the rider's bank account. Any cash commission owed is deducted first.

```json
{
  "success": true,
  "data": { "withdrawalId": "6b12...", "rewardsWithdrawn": 2900, "commissionDeducted": 400, "amountSent": 2500, "bank": { "bankName": "GTBank", "accountLast4": "7890" }, "status": "paid" }
}
```

| Error code | HTTP | Show the rider |
|---|---|---|
| `BELOW_MINIMUM` | 400 | Need at least ₦500 (`withdrawable.minimum`) |
| `BANK_ACCOUNT_REQUIRED` | 400 | Send them to the bank-account screen |
| `INDIVIDUAL_ONLY` | 403 | Company riders are paid by their company |
| `WITHDRAWAL_IN_PROGRESS` | 409 | Another withdrawal is running; refresh |
| `WITHDRAWAL_FAILED` | 502 | The transfer failed; the bonus is still in their balance, try later |

Disable the button while the request runs. Use `withdrawable.canWithdraw` to enable it.

### `GET /driver/referral`

```json
{
  "success": true,
  "data": {
    "code": "RDRK7M2Q",
    "shareMessage": "Ride with Riderr and earn on your own schedule. Sign up as a rider with my code RDRK7M2Q.",
    "ridersReferred": 3,
    "rewardsEarned": 1500,
    "rewardedReferrals": 1,
    "currentProgramme": { "title": "Refer a rider", "reward": 1500, "jobsRequired": 10, "endsAt": null }
  }
}
```
A new rider enters the code as `referralCode` at [signup](#post-authsignup-individual-driver-no-login). **Errors:** `INDIVIDUAL_ONLY` (403).

---

## 14. Performance and ratings

### `GET /driver/performance?period=week|month|year|all`

The default is `month`; you can also send `startDate` and `endDate`.

```json
{
  "success": true,
  "data": {
    "period": { "from": "2026-11-01T00:00:00.000Z", "to": "2026-12-01T09:00:00.000Z", "name": "month" },
    "jobs": { "offered": 6, "accepted": 4, "declined": 1, "completed": 3, "cancelledByRider": 1, "failed": 0 },
    "acceptanceRate": 66.7,
    "completionRate": 75,
    "cancellationRate": 25,
    "onTimeRate": 66.7,
    "onTime": { "onTime": 2, "late": 1, "measured": 3 },
    "rating": { "average": 4, "count": 3, "distribution": { "1": 0, "2": 0, "3": 1, "4": 1, "5": 1 } },
    "overall": { "rating": 4.6, "ratingCount": 120, "totalCompleted": 342, "deliveriesCompleted": 300, "ridesCompleted": 42, "memberSince": "2026-06-01T00:00:00.000Z" },
    "standing": { "level": "needs_improvement", "tips": ["Accept more of the orders you're offered. Riders who accept more get offered first."] },
    "recentReviews": [{ "type": "delivery", "rating": 5, "comment": "Great rider", "date": "2026-11-30T12:00:00.000Z" }],
    "history": [
      { "weekStarting": "2026-10-12", "completed": 0, "acceptanceRate": null, "completionRate": null, "cancellationRate": null, "onTimeRate": null, "rating": null }
    ],
    "definitions": {
      "acceptanceRate": "Jobs you accepted out of the jobs offered to you",
      "completionRate": "Jobs you completed out of those you completed, cancelled after accepting, or failed",
      "cancellationRate": "Jobs you cancelled after accepting, out of the jobs you accepted",
      "onTimeRate": "Jobs finished within the estimated time plus 25% and 10 minutes"
    }
  }
}
```

**Notes:**
- **Percentages:** rates are 0-100 with one decimal place. `null` means there isn't enough data yet; show "-", not 0%.
- **History:** `history` covers the last 8 weeks (Monday to Sunday, oldest first), for a trend chart.
- **Standing:** `standing.level` is `top_rider`, `good` or `needs_improvement`; show `tips` under it.
- **Effect on offers:** these numbers affect who gets offered jobs first ([6](#6-how-jobs-reach-the-rider)).

---

## 15. Push notifications and socket events

**Push notifications for riders (`data.type`):**

| `data.type` | When | Open |
|---|---|---|
| (`subType: "delivery_request"`) | A job is offered: `data.deliveryId` or `data.rideId` | The job offer |
| `shift_reminder` | 15 min before a scheduled shift, if offline | Go-online screen |
| `shift_ended` | Taken offline at shift end | Schedule |
| `pause_ended` | Break is over | Home |
| `reward_earned` | A bonus was earned (`rewardId`, `amount`) | Rewards |
| `delivery_cancelled` | The customer cancelled | Home |

The rider also gets KYC updates (a guarantor confirmed, declined or failed; approved; rejected), commission notices (taken offline over the limit, payment received) and payout notices.

**Socket events:**

| Event | To | Payload |
|---|---|---|
| `delivery:new_request` | Rider | `deliveryId`, pickup, drop-off, fare, payment, item details, `distanceKm` |
| `ride:new_request` | Rider | `rideId`, pickup, drop-off, vehicle type, estimated fare and distance, `distanceKm` |
| `ride:accepted` | Customer | Rider's name, phone, plate number and vehicle |
| `ride:no_driver` | Customer | Nobody accepted within 5 minutes; the ride is cancelled |
| `ride:redispatched` | Customer | The rider cancelled; finding another (`ridersNearby`) |
| `ride:cancelled` | Customer | e.g. `reason: "payment_timeout"` |
| `delivery:redispatched` | Customer | The rider cancelled; finding another (`ridersNearby`) |
| `delivery:cancelled` | Customer | e.g. `reason: "no_rider"` after 3 rider cancellations |

---

## Rider error codes

| Code | HTTP | Where | Meaning |
|---|---|---|---|
| `INVALID_ID` | 400 | any | Malformed ID in the URL |
| `INVALID_REFERRAL_CODE` | 400 | signup | Unknown referral code |
| `KYC_REQUIRED` | 403 | go online, accept | Identity verification not finished |
| `CONSENT_REQUIRED`, `INVALID_NIN`, `NIN_NOT_FOUND`, `NIN_NAME_MISMATCH` | 400 | KYC NIN | See [3.1](#31-nin) |
| `NIN_IN_USE` | 409 | KYC NIN | NIN on another account |
| `NIN_ATTEMPTS_EXCEEDED`, `FACE_ATTEMPTS_EXCEEDED` | 429 | KYC | Out of tries; contact support |
| `NIN_REQUIRED`, `INVALID_IMAGE`, `FACE_FAILED` | 400 | KYC selfie | See [3.2](#32-selfie) |
| `KYC_PROVIDER_UNAVAILABLE` | 503 | KYC | Verification service down; try later |
| `KYC_TRY_LATER` | 429 | KYC | Too many checks on one NIN; wait 10 minutes |
| `BANK_LIST_UNAVAILABLE` | 503 | banks | Try again |
| `ACCOUNT_NAME_MISMATCH` | 400 | bank account | Account isn't in the rider's name |
| `BANK_ACCOUNT_REQUIRED` | 403/400 | go online, accept, withdraw | Add a bank account |
| `COMMISSION_LIMIT_REACHED` | 403 | go online, accept | Pay the commission owed |
| `NOT_OFFERED_YET` | 403 | accept | The job hasn't reached this rider's wave |
| `RIDE_TAKEN` | 409 | accept ride | Another rider was faster |
| `NOT_OPEN` | 400 | reject delivery | It's no longer an open request |
| `ITEM_PICKED_UP` | 400 | cancel delivery | Finish it or request help |
| `TRIP_IN_PROGRESS` | 400 | cancel ride | Finish the trip |
| `LOCATION_REQUIRED` | 400 | hotspots | Send `lat`/`lng` |
| `INVALID_GOAL` | 400 | goals | |
| `INVALID_SCHEDULE` | 400 | schedule | |
| `INVALID_ZONES`, `NO_ZONES` | 400 | zones | |
| `INVALID_PAUSE`, `NOT_ONLINE` | 400 | pause | |
| `NOTHING_TO_UPDATE` | 400 | goals, schedule, zones | Nothing was sent |
| `INDIVIDUAL_ONLY` | 403 | withdraw, referral | Company riders are paid by their company |
| `BELOW_MINIMUM` | 400 | withdraw | Under ₦500 |
| `WITHDRAWAL_IN_PROGRESS` | 409 | withdraw | Already running |
| `WITHDRAWAL_FAILED` | 502 | withdraw | Transfer failed; balance kept |
| `DRIVER_NOT_FOUND` | 404 | rider endpoints | The account has no rider profile |

---

# Part 2: Customer app changes

### Paying: the checkout page (card, bank transfer, OPay, USSD)

**There is no cash on delivery.** Every delivery, ride and errand is paid in the app before it's sent to riders.

`POST /payments/checkout`
```json
{ "deliveryId": "6b0e..." }                 // or "rideId" or "errandId" (exactly one)
{ "deliveryId": "6b0e...", "redirectUrl": "riderr://payment-done" }   // optional
```
Response:
```json
{ "success": true, "data": {
    "link": "https://checkout.flutterwave.com/v3/hosted/pay/...",
    "reference": "RIDERR-1796457020480-C12E9217",
    "amount": 2100, "currency": "NGN",
    "channels": ["card", "banktransfer", "opay", "ussd"],
    "expiresAt": "2026-12-05T10:15:00.000Z" } }
```
- **Open `link`** in a webview (Flutter: `webview_flutter` or `flutter_inappwebview`) or the browser. The customer picks card, bank transfer, OPay or USSD on that page. OPay opens the OPay app or a USSD/QR step from there.
- **`redirectUrl`** is where the page goes afterwards. Only `https://riderr.ng/...`, `riderr://...`, `exp://...` and `http://localhost...` are accepted; anything else is ignored and the default is used. In a webview, close it when the URL starts with your `redirectUrl`.
- **Then check the result** with `GET /payments/status/:reference` (poll every few seconds for up to a minute). Don't trust the redirect alone. While the payment is pending, this call asks Flutterwave directly (at most once every 10 seconds per payment), so it confirms the payment even if the webhook never arrives. `paymentMethod` then shows how they paid: `card`, `bank_transfer`, `opay` or `ussd`.
- **`data.status` values:**
  - `pending` or `processing`: keep polling.
  - `successful`: paid.
  - `failed`: Flutterwave reported the payment failed or was cancelled, or the one-off transfer account expired with nothing received. Offer "Try again" (`POST /payments/checkout` gives a new link and puts the payment back to pending). Money that arrives later is still accepted.
- **Wrong amount:** if the customer paid less than the fare, the response has `code: "AMOUNT_MISMATCH"` and a `message`. Status stays `pending` and the Riderr team is alerted; show the message.
- **`GET /payments/verify/:reference`** does the same check (the customer's own payments only). It never marks a transfer that hasn't landed as failed.
- **Calling it again** (the customer closed the page) gives a fresh link for the same payment.
- **Time limit:** an unpaid delivery is cancelled after **15 minutes** (`expiresAt`).
- **Errors:** `JOB_REQUIRED` (send one ID; the response has a `hint` and the field names it `received`), `NO_PAYMENT` / `404` (not this customer's booking), `JOB_CANCELLED`, `ALREADY_PAID`, `503 CHECKOUT_UNAVAILABLE` (try again).
- The older card and transfer endpoints (`/payments/charge-card`, `/payments/initiate-bank-transfer`) still work, but the checkout page is the one to use.

### Deliveries

| Step | Endpoint | Notes |
|---|---|---|
| Fare | `POST /deliveries/calculate-fare { pickupLat, pickupLng, dropoffLat, dropoffLng, itemType?, itemWeight? }` | Call it only once a drop-off is chosen. In a city with a rate card (Kano: minimum ₦1,500), `data.fare.pricingMethod` is `rate_card`, `data.fare.breakdown` has every component, and `data.fareBreakdown` lists the lines to show ([RATE_CARDS_API.md](RATE_CARDS_API.md)). `400 LOCATIONS_TOO_CLOSE` when the two points are under 100 m apart (`distanceMeters`, and `received` echoes the coordinates sent) |
| Book | `POST /deliveries/request` | `{ pickupAddress, pickupLat, pickupLng, dropoffAddress, dropoffLat, dropoffLng, recipientName, recipientPhone, itemType, itemDescription?, scheduledFor? }`. Leave out `paymentMethod` (or send `"checkout"`). `"cash"` is refused with `400 CASH_NOT_ACCEPTED`. Response always has `data.deliveryId`, `data.payment.reference` and `nextAction: "open_checkout"`, also when no riders are online |
| Pay | `POST /payments/checkout { deliveryId }` | Use `data.deliveryId` from the booking (or send `{ "reference": data.payment.reference }`). The delivery goes to riders as soon as it's paid |
| Codes | `GET /deliveries/:deliveryId/codes` | The pickup and delivery codes ([below](#pickup-and-delivery-codes)) |
| Track | `GET /deliveries/:deliveryId/track`, `GET /deliveries/customer/active` | |
| Confirm received | `POST /payments/complete-and-settle/:deliveryId { "verified": true, "review": "optional text" }` | This releases the rider's payout |
| Rate | `POST /deliveries/:deliveryId/rate { rating: 1-5, review? }` | |
| Cancel | `POST /deliveries/:deliveryId/cancel { reason }` | Free before a rider accepts; 10% fee after a rider is assigned; 20% after pickup. Refunds are paid by the Riderr team, and the response says when |

**Name your price (optional):** send `negotiate: true` and `offerAmount` with the booking. Riders then accept that price or send a counteroffer, the customer chooses one rider, and pays the agreed price. Full flow, endpoints and socket events for both apps: [NEGOTIATION_API.md](NEGOTIATION_API.md).

**Rider cancellations:** the customer gets "Finding you another rider" (`delivery:redispatched`), and pays nothing extra. After 3 rider cancellations the delivery is cancelled with a full refund (`delivery:cancelled`).

### Several stops (one delivery, 2 to 5 recipients)

One pickup, one rider and one payment, delivered to several places. Send **`stops` instead of** `dropoffAddress`, `dropoffLat`, `dropoffLng`, `recipientName` and `recipientPhone`, in both `POST /deliveries/calculate-fare` and `POST /deliveries/request`:
```json
{ "pickupLat": 11.989, "pickupLng": 8.478, "stops": [
    { "lat": 11.968, "lng": 8.539, "address": "Zoo Road", "recipientName": "Aisha", "recipientPhone": "0807...", "itemDescription": "Blue bag" },
    { "lat": 12.013, "lng": 8.536, "address": "Sabon Gari", "recipientName": "Bala", "recipientPhone": "0807...", "instructions": "Gate 4" } ] }
```
- `calculate-fare` only needs `lat` and `lng`. Booking also needs each `recipientName` and `recipientPhone`; `itemDescription` and `instructions` are optional.
- **Fare:** the road distance of the whole route, plus `extraStopCharge` (default ₦500, set per city on the [rate card](RATE_CARDS_API.md)) for each stop after the first.
- **`data.suggestedOrder`** (`calculate-fare`): `null`, or a shorter order: `{ order: [1, 0], distanceKm, totalFare, savesKm, savesFare }`. `order` holds positions in the `stops` you sent. Offer it to the customer; stops are never reordered for them.
- Works with `negotiate` and `scheduledFor`. A list with one stop is booked as a normal delivery.
- **Every delivery response** has `stops: [{ _id, order, address, lat, lng, name, phone, itemDescription, instructions, status: "pending" | "delivered", deliveredAt }]`. **`dropoff` and `recipientName` are always the stop the rider is heading to now** (`dropoff.stopId`). Deliveries with one drop-off have no `stops`.
- **Codes:** `GET /deliveries/:deliveryId/codes` adds `stops: [{ stopId, order, name, phone, address, code, qr, verified, locked }]`: a different code for each recipient.
- The delivery stays `picked_up` until the last stop. After each one the customer gets a `stop_delivered` notification and the `delivery:stop_delivered` socket event `{ deliveryId, stopId, nextStopId, delivered, total }`.
- **Cancelling** isn't possible once a stop is delivered: `409 STOPS_ALREADY_DELIVERED` (an admin still can).
- Errors: `400 INVALID_STOPS` and `LOCATIONS_TOO_CLOSE` (`stop` = position of the bad one), `400 TOO_MANY_STOPS` (`maxStops`).

### Pickup and delivery codes

Every delivery has **two codes**, each shown as a **QR code and 6 digits**. The rider must scan or type them, so the item can't be marked picked up or delivered without the sender and recipient.

`GET /deliveries/:deliveryId/codes` (the customer who booked it only):
```json
{ "success": true, "data": {
    "deliveryId": "6b0e...", "referenceId": "RID-123",
    "pickup":  { "code": "482913", "qr": "RIDERR|6b0e...|P|482913", "verified": false, "verifiedAt": null, "locked": false,
                 "who": "Give this to the rider when they collect the item" },
    "dropoff": { "code": "730146", "qr": "RIDERR|6b0e...|D|730146", "verified": false, "verifiedAt": null, "locked": false,
                 "who": "The recipient gives this to the rider when the item arrives" } } }
```
- **Draw the QR from `qr`** (Flutter: `qr_flutter`), and show `code` under it.
- **Pickup code:** shown to the sender (the customer, or whoever hands over the item).
- **Delivery code:** the customer shares it with the recipient (add a Share button: WhatsApp/SMS with the 6 digits).
- **Locked:** after 5 wrong tries the step locks and the customer gets a `handover_locked` notification. Riderr support can then move the delivery on.

### Scheduling a delivery

Add `scheduledFor` (ISO date and time) when booking, 30 minutes to 7 days ahead (`400 INVALID_SCHEDULE_TIME` otherwise):
```json
{ "...": "same fields as a normal booking", "scheduledFor": "2026-12-06T09:00:00+01:00" }
```
- **Pay straight away** with the checkout page, like any delivery.
- **Before the time:** it's shown to riders in a marketplace, and one of them may book it. The customer gets `scheduled_claimed` ("a rider will pick up your scheduled delivery"), or `scheduled_unclaimed` if that rider drops it.
- **30 minutes before:** it goes to the booked rider, or to nearby riders if nobody booked it (`scheduled_assigned` when a rider is on the way). From then on it's a normal delivery.
- **Cancel** works as for any delivery (free until a rider is assigned).
- `POST /deliveries/:deliveryId/retry-search` isn't used for scheduled deliveries (`SCHEDULED`).

### Errands (buy something and bring it)

The customer pays **item money + errand fee** in the app up front. The fee is worked out by Riderr from the distance (any `serviceFee` sent is ignored).

| Step | Endpoint | Notes |
|---|---|---|
| Create | `POST /errands` | `{ errandType: "PURCHASE" \| ..., description, pickupAddress, pickupLat, pickupLng, destinationAddress, destinationLat, destinationLng, spendingLimit, companyId, ... }`. `spendingLimit` is the item money. Response `payment: { reference, total, itemMoney, deliveryFee, currency, checkout }` |
| Pay | `POST /payments/checkout { errandId }` | The errand can be assigned to a rider only once paid (`PAYMENT_REQUIRED`) |
| Payment | `GET /errands/:errandId/payment` | `{ status, total, itemMoney, deliveryFee, itemMoneyStatus, payoutStatus, refund }` |
| Confirm done | `PATCH /errands/:errandId/confirm-completion` | Response `settlement: { spent, itemMoneySent, paidToRider, refundToCustomer }` |
| Cancel | `PATCH /errands/:errandId/cancel { reason }` | Before the rider starts: full refund (response `refund: { refundPending: true, amount }`) |

**Where the money goes:**
1. **When the rider starts,** only the **item money** is sent to them, so they can buy.
2. **When the customer confirms,** the rider gets the **errand fee**.
3. **Item money the rider didn't spend** is refunded to the customer (by the Riderr team, as with other refunds).

### Rides

| Step | Endpoint | Notes |
|---|---|---|
| Quote | `POST /rides/quote { pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType? }` | Road distance, time, and a fare per vehicle type |
| Book | `POST /rides { pickupLat, pickupLng, pickupAddress, dropoffLat, dropoffLng, dropoffAddress, vehicleType, customerName, customerPhone, paymentMethod: "card" \| "bank_transfer", expectedFare }` | `expectedFare` is the quoted fare. If the price moved by more than ₦50: `FARE_CHANGED`, quote again. Returns `payment.reference` |
| Pay | `POST /payments/checkout { rideId }` (card, transfer, OPay, USSD) | The ride is offered to riders once paid. Unpaid rides are cancelled after 10 minutes |
| Updates | Sockets: `ride:accepted`, `ride:no_driver`, `ride:redispatched`, `ride:cancelled` | No rider within 5 minutes: cancelled and fully refunded |
| Cancel | `POST /rides/:rideId/cancel { reason }` | Free before a rider accepts; ₦200 fee after. Can't cancel once the trip has started (`TRIP_IN_PROGRESS`) |
| Rate | `POST /rides/:rideId/rate { rating: 1-5, feedback? }` | Once, after completion |

**Refunds:** refunds are processed by the Riderr team, not instantly. Messages say the refund will be processed within 3 working days, and the customer is notified when it's done.

---

# Part 3: Admin endpoints

> The full admin reference, with every endpoint, request and response for the dashboard, is **[ADMIN_API.md](ADMIN_API.md)**. Below is a summary of the parts tied to the rider features.

All need an admin token.

### Rider verification (KYC)

| Endpoint | What it does |
|---|---|
| `GET /admin/kyc?status=pending_review&page=&limit=` | Review queue. `status`: `pending_review`, `in_progress`, `approved`, `rejected`, `not_started` or `all` |
| `GET /admin/kyc/:driverId` | Rider, vehicle, every check, guarantors, history. The NIN shows only its last 4 digits. Includes the plate-register result (`plate`, `plateNeedsAttention`, `plateVerified`) |
| `GET /admin/kyc/:driverId/selfie` | The selfie image (fetch it as a blob with the auth header) |
| `POST /admin/kyc/:driverId/checks/:check` | `check` = `nin` or `face`. `{ "status": "passed" \| "failed", "note": "why" }` for a manual-review check |
| `POST /admin/kyc/:driverId/approve` | `{ "note"? }`. Needs NIN, face and guarantors all passed |
| `POST /admin/kyc/:driverId/reject` | `{ "reason" }`. Takes the rider offline |
| `POST /admin/kyc/:driverId/reopen` | `{ "note" }`. Lets a rejected or locked-out rider try again |

### Money

| Endpoint | What it does |
|---|---|
| `GET /admin/refunds?status=pending\|refunded\|all` | Refunds to pay back, oldest first, with the customer's name and phone, the amount, the fee kept and the transaction reference |
| `POST /admin/refunds/:paymentId/complete` | `{ "reference", "note" }`. Record a refund you paid. Marks it refunded and notifies the customer. It can't be recorded twice |
| `GET /admin/commissions` | Riders who owe commission (older cash jobs, unused errand money kept), most first, with the total |
| `GET /admin/commissions/:driverId` | One rider's breakdown |
| `POST /admin/commissions/:driverId/settle` | `{ "amount", "note" }`. Record commission the rider paid you directly |
| `GET /admin/payouts?status=failed\|processing` | Payouts that need attention |
| `POST /admin/payouts/:paymentId/retry` | Send a failed payout again. For one stuck in `processing`, add `{ "confirmedNotSent": true }` only after checking Flutterwave |

### Bonus programmes

All admin endpoints are under `/api/admin`, admin token only.

#### `POST /admin/incentives`

**Daily challenge** (5 jobs a day, ₦1,000):
```json
{ "type": "challenge", "title": "Complete 5 today", "description": "Earn ₦1,000 extra", "target": 5, "period": "daily", "reward": 1000, "startsAt": "2026-12-01T00:00:00+01:00" }
```
**Weekly challenge:**
```json
{ "type": "challenge", "title": "20 this week", "target": 20, "period": "weekly", "reward": 5000 }
```
**Weekend challenge:**
```json
{ "type": "challenge", "title": "Weekend 15", "target": 15, "period": "weekly", "daysOfWeek": [0, 6], "reward": 4000 }
```
**Campaign** (needs `endsAt`):
```json
{ "type": "challenge", "title": "December 100", "target": 100, "period": "campaign", "reward": 25000, "startsAt": "2026-12-01T00:00:00+01:00", "endsAt": "2027-01-01T00:00:00+01:00" }
```
**Peak pay:**
```json
{ "type": "peak_pay", "title": "Evening peak", "perJobBonus": 200, "dailyCapPerRider": 10, "windows": [{ "days": [1,2,3,4,5], "start": "17:00", "end": "20:00" }, { "days": [6], "start": "12:00", "end": "22:00" }] }
```
**Referral:**
```json
{ "type": "referral", "title": "Refer a rider", "reward": 1500, "referralJobsRequired": 10 }
```

Options for any type:
- **`jobTypes`:** `["delivery"]`, `["ride"]` or both (the default).
- **`zone`:** `{ "name": "Kano city centre", "lat": 12.0, "lng": 8.52, "radiusKm": 5 }`, so only jobs picked up there count.
- **`endsAt`:** when the programme ends.
- **`active`:** `true` or `false`.

| Endpoint | What it does |
|---|---|
| `GET /admin/incentives?type=&active=` | All programmes with `stats` (`totalAwarded`, `ridersRewarded`, rewards by status) |
| `GET /admin/incentives/:id` | One programme with stats |
| `PATCH /admin/incentives/:id` | Change any field (not `type`); `{ "active": false }` stops it |
| `POST /admin/incentives/evaluate` | Award earned bonuses now instead of waiting up to 5 minutes |
| `GET /admin/rider-rewards?status=&driverId=&incentiveId=&page=` | Rewards with rider name and phone |
| `POST /admin/rider-rewards/:id/cancel` | `{ "reason": "..." }`. Cancels a reward not yet withdrawn (e.g. fake orders) |
| `GET /admin/rider-withdrawals?status=` | Bonus withdrawals: paid, failed, processing |

**Abuse:** watch for riders ordering their own deliveries to hit targets. Cancel those rewards before they're withdrawn, and consider `dailyCapPerRider` on peak pay.

---

# Part 4: Server settings

Set these in the hosting dashboard (Render), not only in `.env`. All are optional unless marked **required**.

| Variable | Default | What it controls |
|---|---|---|
| `KYC_ENCRYPTION_KEY` | none, **required** | Encrypts NINs and selfies. **Back it up**; losing it makes stored NINs unreadable |
| `KYC_PROVIDER` | `mock` | `prembly` in production (`mock` is blocked in production) |
| `PREMBLY_SECRET_KEY` | none | `live_sk_...` in production |
| `PREMBLY_LIVENESS_THRESHOLD` | `0.8` | Selfie liveness score needed to pass |
| `KYC_GUARANTOR_LINK_BASE_URL` | `FRONTEND_URL` | Site hosting the guarantor page |
| `FLW_SECRET_KEY`, `FLW_SECRET_HASH` | none, **required** | Flutterwave payments, payouts and webhook check |
| `FLW_IP_RETRY_ATTEMPTS` | `8` | Without a proxy: how many fresh connections to try when Flutterwave refuses a transfer because of the IP whitelist |
| `FLW_PROXY_URL` | none | Static-IP proxy for Flutterwave transfers (Flutterwave's IP whitelist). `QUOTAGUARDSTATIC_URL` / `FIXIE_URL` also work |
| `PLATFORM_FEE_PERCENTAGE` | `10` | Riderr's commission; `RIDE_PLATFORM_FEE_PERCENTAGE` for rides |
| `PLATFORM_BANK_NAME`, `PLATFORM_ACCOUNT_NUMBER`, `PLATFORM_ACCOUNT_NAME` | none | Fallback transfer account. Placeholders are refused; without a real account, customers are asked to pay by card |
| `COMMISSION_OWED_LIMIT` | `5000` | Cash commission a rider can owe before being blocked (`0` = no limit) |
| `REFUND_MODE` | manual | `auto` sends Flutterwave refunds automatically |
| `REFUND_PROCESSING_TIME` | `3 working days` | Text shown to customers |
| `MAX_DELIVERY_STOPS` | `5` | Most drop-offs in one delivery |
| `RIDE_ALLOW_CASH` | `false` | Allow cash rides |
| `RIDE_CANCELLATION_FEE` | `200` | Customer fee after a rider accepts |
| `RIDE_MAX_REDISPATCHES`, `DELIVERY_MAX_REDISPATCHES` | `3` | Rider cancellations before the job is cancelled and refunded |
| `DISPATCH_RADIUS_KM`, `DISPATCH_WAVE_SIZES`, `DISPATCH_WAVE_SECONDS` | `10`, `3,5`, `30` | Who is offered jobs and when |
| `GOOGLE_MAPS_API_KEY` / `MAPBOX_ACCESS_TOKEN` | none | Road distance for ride fares (falls back to an estimate) |
| `RIDER_REWARD_MIN_WITHDRAWAL` | `500` | Smallest bonus withdrawal |
| `EARNINGS_MIN_WITHDRAWAL` | `100` | Smallest earnings withdrawal (never below ₦100) |
| `KYC_PLATE_LOOKUPS_PER_DAY` | `5` | Paid plate-number lookups per rider per 24 h |
| `PAYMENT_CHECK_EVERY_SECONDS` | `10` | How often one pending payment may be checked with Flutterwave |
| `DEVELOPER_PORTAL_URL` | none | The merchant developer portal's address, allowed by CORS ([DEVELOPER_PORTAL_API.md](DEVELOPER_PORTAL_API.md)) |
| `MERCHANT_QUOTE_TTL_HOURS` | `24` | How long a merchant's delivery fee quote can be used |
| `MERCHANT_API_RATE_LIMIT_PER_MIN` | `120` | Merchant API requests per minute per key |
| `MERCHANT_SMS_DROPOFF_CODE` | `true` | Text the drop-off code to a merchant order's recipient. Needs `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER` |
| `MERCHANT_WEBHOOK_TIMEOUT_MS` | `10000` | How long a merchant's webhook endpoint has to answer |
| `MERCHANT_CHANGE_STREAM` | `true` | `false` turns off instant merchant updates; the 5-second check still sends them |
| `PAYMENT_TRANSFER_EXPIRY_GRACE_MINUTES` | `30` | How long after a one-off transfer account expires before an unpaid transfer is marked failed |
| `PREMBLY_PLATE_PATH` | `/api/v1/verification/api/vehicle/` | Prembly's plate endpoint, if Prembly moves it |
| `RIDER_SHIFT_REMINDER_MINUTES` | `15` | How early shift reminders go out |
| `RIDER_ACTIVE_LOCATION_MINUTES` | `30` | No location for this long = not counted as active |

More detail for backend developers:
- **[KYC_API.md](KYC_API.md):** identity providers, guarantor web page and data protection.
- **[DISPATCH.md](DISPATCH.md):** ranking, payments, refunds, commission and payout safety.
