# Riderr rider (driver) API: from sign-up to payout

**Written for:** developers building the rider side of the Riderr mobile app and of riderr.ng.

Every endpoint a rider uses, in the order they use them. A rider account has `role: "driver"`, and there are two kinds:

| | **Individual (solo) rider** | **Company rider** |
|---|---|---|
| Joins by | Signing up themselves | Being added by their company (or signing up under it and being approved) |
| Verification (NIN, selfie, vehicle) | **Required** | Not needed: the company vouches for them |
| Bank account | **Required**: paid to their own account | Not needed: paid to the company |
| Bonuses, withdrawals, referrals | Yes | No |
| Everything else in this guide | Yes | Yes |

The customer and admin sides are in [RIDERR_APP_API.md](RIDERR_APP_API.md), [WEB_APP_API.md](WEB_APP_API.md) and [ADMIN_API.md](ADMIN_API.md).

## Contents

1. [Basics](#1-basics)
2. [Sign up](#2-sign-up)
3. [Log in and stay logged in](#3-log-in-and-stay-logged-in)
4. [Onboarding checklist](#4-onboarding-checklist)
5. [Identity checks (individual riders)](#5-identity-checks-individual-riders)
6. [Documents](#6-documents)
7. [Bank account (individual riders)](#7-bank-account-individual-riders)
8. [Profile, vehicle and settings](#8-profile-vehicle-and-settings)
9. [Going online and sending location](#9-going-online-and-sending-location)
10. [How jobs reach the rider](#10-how-jobs-reach-the-rider)
11. [Delivery jobs](#11-delivery-jobs)
12. [Ride jobs](#12-ride-jobs)
13. [Errands and pay-on-delivery jobs](#13-errands-and-pay-on-delivery-jobs)
14. [Talking to the customer, and getting help](#14-talking-to-the-customer-and-getting-help)
15. [Getting paid, cash and commission](#15-getting-paid-cash-and-commission)
16. [Earnings dashboard](#16-earnings-dashboard)
17. [Hotspots (demand map)](#17-hotspots-demand-map)
18. [Schedule, zones and breaks](#18-schedule-zones-and-breaks)
19. [Bonuses, rewards and referrals](#19-bonuses-rewards-and-referrals)
20. [Performance and ratings](#20-performance-and-ratings)
21. [Notifications, support and account](#21-notifications-support-and-account)
22. [Live events and push notifications](#22-live-events-and-push-notifications)
23. [Error codes](#23-error-codes)
24. [App checklist](#24-app-checklist)

---

## 1. Basics

- **Base URL:** `https://riderr-backend.onrender.com/api`. Every path below starts after `/api`.
- **Auth:** send `Authorization: Bearer <accessToken>` on everything except sign-up and login.
- **Success:** `{ "success": true, "data": ... }`.
- **Error:** `{ "success": false, "message": "...", "code": "..." }`. Show `message` to the rider, and use `code` to decide what screen to show ([section 23](#23-error-codes)).
- **Money:** naira (NGN), plain numbers.
- **Dates:** ISO 8601 UTC. Times the rider sets (shifts) are `"HH:mm"` **Nigeria time**; days are `0` = Sunday to `6` = Saturday.
- **Bad IDs:** a malformed ID in a URL returns `400 INVALID_ID`.

---

## 2. Sign up

### Individual rider: `POST /auth/signup-individual-driver` (no login)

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
| `name` | **Full name exactly as on the NIN** (at least two words). The NIN check compares against it |
| `phone` | `08012345678` or `+2348012345678` |
| `password` | At least 8 characters |
| `vehicleType` | `bike`, `car`, `van` or `truck` |
| `plateNumber` | At least 5 characters; must not already be registered |
| `vehicleColor` | Required |
| `referralCode` | Optional. Another rider's code; not case-sensitive |

**Response `201`:**
```json
{
  "success": true,
  "data": {
    "accessToken": "eyJ...", "refreshToken": "eyJ...",
    "user": { "_id": "...", "name": "Amina Bello Yusuf", "email": "...", "phone": "...", "role": "driver" },
    "kyc": { "status": "not_started", "nextStep": "submit_nin" }
  }
}
```
**Errors:**
- **400:** a validation message, or `INVALID_REFERRAL_CODE`.
- **409:** email or phone already used, or the plate number is already registered.

A 6-digit code is emailed. Verify it with `POST /auth/verify-email { "email", "token": "123456" }`, or resend it with `POST /auth/resend-verification { "email" }`.

### Company rider

The **company adds the rider** in its portal (`POST /company-dashboard/riders`, see [WEB_APP_API.md §6.3](WEB_APP_API.md#63-riders)). It then gives the rider their email and password, and the rider just logs in.

A rider can also sign up under a company themselves, with `POST /auth/signup` and `role: "driver"`:

```json
{ "role": "driver", "companyId": "<company id>", "name": "...", "email": "...", "phone": "...", "password": "...", "vehicleType": "bike", "plateNumber": "...", "vehicleColor": "...", "licenseNumber": "..." }
```

Such a rider **can't work until the company approves them** (`COMPANY_APPROVAL_REQUIRED`).

---

## 3. Log in and stay logged in

| Endpoint | Body | Notes |
|---|---|---|
| `POST /auth/login` | `{ "email" or "phone", "password" }` | `data: { accessToken, refreshToken, user }`. `user.driverProfile` has the vehicle and status |
| `POST /auth/refresh` | `{ "refreshToken" }` | New `accessToken`. Call it when a request returns `401`, then retry once |
| `POST /auth/logout` | | |
| `GET /auth/me` | | The logged-in user |
| `POST /auth/forgot-password` then `POST /auth/reset-password` | `{ "email" }`, then the reset fields | |
| `POST /auth/change-password` | `{ "currentPassword", "newPassword" }` | |
| `PUT /notifications/push-token` | `{ "token": "ExponentPushToken[...]", "platform": "android" \| "ios" }` | **Mobile:** call after every login. Pushes go through Expo |

After login, call `GET /kyc/status` ([section 4](#4-onboarding-checklist)) to decide which screen to open.

---

## 4. Onboarding checklist

### `GET /kyc/status`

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
      "vehicle": { "status": "not_started", "required": ["vehicle_photo", "vehicle_registration"], "missing": ["vehicle_photo", "vehicle_registration"], "documents": [], "details": { "vehicleType": "bike", "plateNumber": "KAN123AB" } },
      "guarantors": { "status": "not_required", "required": 0, "confirmed": 0, "list": [] },
      "bankAccount": { "status": "not_started", "endpoint": "/api/driver/bank-account" }
    }
  }
}
```

| `nextStep` | Screen |
|---|---|
| `submit_nin` | NIN entry with a consent checkbox ([5.1](#51-nin)) |
| `submit_selfie` | Live selfie camera ([5.2](#52-selfie)) |
| `submit_vehicle` | Vehicle photo, registration papers and vehicle details ([5.3](#53-vehicle)) |
| `add_guarantors` | Only if guarantors are switched back on ([5.4](#54-guarantors-switched-off)) |
| `await_review` | "We're reviewing your application" |
| `add_bank_account` | Approved; add a bank account ([section 7](#7-bank-account-individual-riders)) |
| `contact_support` | Rejected (show `rejectionReason`) |
| `null` | Done, `canWork: true` |

**Statuses:**
- **Each check:** `not_started`, `pending`, `passed`, `failed` or `manual_review`.
- **Overall:** `not_started`, `in_progress`, `pending_review`, `approved` or `rejected`.
- **Company riders** get `{ "onboardingType": "company", "required": false, "canWork": true }`. They go straight to documents and going online.

**What the rider must finish before working:**

| Individual rider | Company rider |
|---|---|
| 1. NIN, 2. selfie, 3. vehicle documents, 4. admin approval, 5. bank account | Documents if their company asks for them, then approval if they signed up themselves |

---

## 5. Identity checks (individual riders)

Three steps, in order: **NIN → selfie → vehicle**. Then a Riderr admin reviews the application.

- **Provider:** checks run through Prembly.
- **"Try again later" codes:** `KYC_PROVIDER_UNAVAILABLE` (503), `KYC_NOT_CONFIGURED` (503) and `KYC_TRY_LATER` (429). **None of them uses up an attempt.**

### 5.1 NIN

`POST /kyc/nin`

```json
{ "nin": "12345678901", "consent": true }
```

Show a consent checkbox, for example "I agree to Riderr checking my NIN with NIMC". Returns the same as `GET /kyc/status`.

| Code | Meaning |
|---|---|
| `CONSENT_REQUIRED` | Box not ticked |
| `INVALID_NIN` | Not 11 digits |
| `NIN_NOT_FOUND` | NIMC has no record of it |
| `NIN_NAME_MISMATCH` | The NIN's name doesn't match. Fix the name with `PUT /auth/profile { "name" }`, then retry |
| `NIN_IN_USE` (409) | On another Riderr account |
| `NIN_ATTEMPTS_EXCEEDED` (429) | 3 tries used; contact support |

A partial name match returns `200` with `nin.status: "manual_review"`; an admin decides.

### 5.2 Selfie

`POST /kyc/selfie`, sent as `multipart/form-data` with one field, **`selfie`**: a JPEG, PNG or WEBP of at most 8 MB.

- **Capture:** use the front camera with live capture, not the gallery.
  - **Mobile:** `expo-camera`.
  - **Web:** `getUserMedia`, then draw to a canvas and send it as a JPEG blob.
- **Response:** the same as `GET /kyc/status`.

| Code | Meaning |
|---|---|
| `NIN_REQUIRED` | Do the NIN step first |
| `INVALID_IMAGE` | Not an image |
| `FACE_FAILED` | Not a live photo, or doesn't match the NIN photo. `message` says what to fix (light, glasses, cap) |
| `FACE_ATTEMPTS_EXCEEDED` (429) | 3 tries used |

### 5.3 Vehicle

`POST /kyc/vehicle`: `multipart/form-data`, available once the NIN and selfie steps are done.

| Field | What |
|---|---|
| `vehicle_photo` | **Required.** A clear photo of the vehicle with the **plate number visible** |
| `vehicle_registration` | **Required.** The vehicle registration papers (photo or PDF) |
| `vehicleType`, `plateNumber`, `vehicleColor`, `vehicleMake`, `vehicleModel`, `vehicleYear` | Optional: correct the vehicle details given at sign-up |

**Rules:**
- **Files:** JPEG, PNG, WEBP or PDF, at most 8 MB each.
- **Uploading in parts:** the two files can be sent together or in separate calls. Sending one again replaces it.
- **Response:** the same as `GET /kyc/status`.
  - When both files are in, `checks.vehicle.status` becomes `pending` and `nextStep` becomes `await_review`.
  - `checks.vehicle.missing` lists what's still needed.
- **Review:** a Riderr admin checks the documents against the vehicle details, then approves the whole application.
  - If the admin rejects them, the rider gets a push (`data.type: "vehicle_rejected"`) and `nextStep` goes back to `submit_vehicle`.
  - `checks.vehicle.failureReason` says what to fix.

```json
"vehicle": {
  "status": "pending",
  "required": ["vehicle_photo", "vehicle_registration"],
  "missing": [],
  "failureReason": null,
  "documents": [ { "type": "vehicle_photo", "url": "/api/documents/6b0e...", "verified": false, "uploadedAt": "...", "rejectionReason": null } ],
  "details": { "vehicleType": "bike", "plateNumber": "KAN123AB", "vehicleColor": "Red", "vehicleMake": "Bajaj", "vehicleModel": "Boxer", "vehicleYear": 2022 },
  "endpoint": "/api/kyc/vehicle"
}
```

| Code | Meaning |
|---|---|
| `NIN_REQUIRED`, `SELFIE_REQUIRED` | Do the earlier steps first |
| `NO_DOCUMENTS` | No files sent while some are still missing |
| `INVALID_FILE` | Wrong file type, too large, or unknown field |
| `INVALID_VEHICLE` | Bad vehicle type, plate or year |
| `PLATE_IN_USE` (409) | That plate is registered to another rider |

The same files can also be sent with `POST /driver/documents` ([section 6](#6-documents)); they count for this step either way.

### 5.4 Guarantors (switched off)

Guarantors are **not required right now**:
- **Status:** `GET /kyc/status` shows `checks.guarantors.status: "not_required"`, and `nextStep` never becomes `add_guarantors`.
- **Adding one:** `POST /kyc/guarantors` returns `400 GUARANTORS_NOT_REQUIRED`.
- **Turning them back on:** Riderr can switch them on later (`KYC_REQUIRED_GUARANTORS=2` on the server). The flow is then: `POST /kyc/guarantors { "guarantors": [{ "name", "phone", "relationship", "address"?, "occupation"? }] }`, which returns a one-time `link` per guarantor to share; then `POST /kyc/guarantors/:id/link` (new link) and `DELETE /kyc/guarantors/:id`. Each guarantor confirms on a web page with an SMS code and their own NIN.

---

## 6. Documents

Driver's licence, vehicle photo, insurance and so on.
- **Storage:** files are stored privately and encrypted, and survive server updates.
- **Who can open them:** only the rider, their company and Riderr admins.

### `POST /driver/documents`

Send `multipart/form-data`, with **one field per document**:

| Field | Document |
|---|---|
| `driver_license` | Driver's licence **(required for approval)** |
| `vehicle_photo` | Photo of the vehicle **(required for approval)** |
| `vehicle_registration` | Vehicle registration papers |
| `insurance` | Insurance certificate |
| `road_worthiness` | Road-worthiness certificate |
| `id_card` | ID card |
| `profile_photo` | Profile photo |

- **File types:** JPEG, PNG, WEBP or PDF, at most 8 MB each. Photos are re-encoded, which strips location data.
- **Expiry dates (optional):** add a text field `expiryDates` holding JSON, for example `{"driver_license":"2028-06-30"}`.
- **Older field names** (`licensePhoto`, `vehiclePhoto`, `insurancePhoto`, `idCardPhoto`, `vehicleRegistrationPhoto`) still work.
- **Files hosted elsewhere:** send JSON instead, e.g. `{ "vehicle_photo": "https://..." }` (`https` links only).

```json
{
  "success": true,
  "message": "Documents uploaded",
  "data": {
    "documents": [
      { "type": "driver_license", "url": "/api/documents/6b0e...", "uploadedAt": "...", "verified": false, "verifiedAt": null, "expiryDate": "2028-06-30T00:00:00.000Z", "rejectionReason": null }
    ],
    "required": ["driver_license", "vehicle_photo"],
    "missing": ["vehicle_photo"],
    "allRequiredVerified": false
  }
}
```

**Re-uploading** a document replaces it and marks it "not yet verified".

**Errors:**
- `INVALID_FILE` (wrong type, too big or unknown field; `message` lists the field names).
- `NO_DOCUMENTS`.

### `GET /driver/documents`

Returns the same `data`, so you can show each document's status: verified, waiting, or rejected with `rejectionReason`.

### `GET /documents/:id`

Opens one file. It needs the auth header, so fetch it as a blob or file and display that.

**Approval:** the rider's company verifies each document. Once the licence and vehicle photo are verified, a rider who signed up under the company is approved, and gets a push. A rejected document comes with a push saying why; upload it again.

---

## 7. Bank account (individual riders)

Individual riders are paid straight into their own account. Until they add one, they **can't go online, accept or be offered jobs** (`BANK_ACCOUNT_REQUIRED`).

| Step | Endpoint | Notes |
|---|---|---|
| Bank list | `GET /payments/banks` | `[{ "code": "058", "name": "GTBank" }, ...]`. `503 BANK_LIST_UNAVAILABLE`: retry |
| Check the account name (optional) | `GET /payments/verify-account?accountNumber=0234567890&bankCode=058` | `{ accountName, accountNumber }`: show it so the rider can confirm |
| Save | `PUT /driver/bank-account { "bankCode": "058", "accountNumber": "0234567890", "bankName": "GTBank" }` | The account name **must match the rider's NIN name** (`ACCOUNT_NAME_MISMATCH`) |
| View | `GET /driver/bank-account` | Saved account, masked |

Save response:
```json
{ "success": true, "message": "Bank account saved. 1 pending payout(s) sent.", "data": { "bankName": "GTBank", "bankCode": "058", "accountName": "AMINA BELLO YUSUF", "accountNumber": "******7890", "verified": true, "pendingPayoutsSent": 1, "pendingPayoutsAmount": 850 } }
```

Any payouts that were waiting for an account are sent straight away.

---

## 8. Profile, vehicle and settings

| Endpoint | Body | Notes |
|---|---|---|
| `GET /driver/profile` | | The rider record (vehicle, status, rating, documents), plus `stats` (deliveries, acceptance rate, online hours), `recentDeliveries` and `canGoOnline` |
| `PUT /driver/profile` | `{ vehicleMake?, vehicleModel?, vehicleYear?, vehicleColor?, plateNumber?, licenseNumber?, licenseExpiry? }` | Vehicle and licence details |
| `PUT /auth/profile` | `{ name?, phone?, ... }` | Personal details (name must stay as on the NIN for individual riders) |
| `PUT /driver/settings` | `{ notifications?, maxDistance?, minFare?, workingHours?, preferredAreas? }` | Older settings. For shifts and zones use [section 18](#18-schedule-zones-and-breaks) |
| `GET /driver/stats` | | Today, week, month and all-time totals (earnings after commission) |

---

## 9. Going online and sending location

### `POST /driver/online-status`

```json
{ "isOnline": true }
```

| `403` code | Send the rider to |
|---|---|
| `KYC_REQUIRED` | Onboarding ([section 4](#4-onboarding-checklist)) |
| `BANK_ACCOUNT_REQUIRED` | Bank account ([section 7](#7-bank-account-individual-riders)) |
| `COMMISSION_LIMIT_REACHED` | Pay commission ([section 15](#15-getting-paid-cash-and-commission)); the response has `owed` and `limit` |
| `COMPANY_APPROVAL_REQUIRED` | "Waiting for your company to approve you" |

`{ "isOnline": false }` takes the rider offline. Going online or offline also ends a break. `PATCH /rider/online-status` does the same with the same checks.

### `POST /driver/location`

```json
{ "lat": 12.0021, "lng": 8.5167, "accuracy": 12, "heading": 90, "speed": 8.5 }
```

**Send this every 1-2 minutes while online, including during jobs.** It's used for:
- **Dispatch:** who is near a pickup.
- **Customer tracking.**
- **Hotspots.**
- **Active hours:** after 30 minutes without a location, the rider no longer counts as active.

### `POST /driver/availability`

`{ "isAvailable": false }`: stays online, but unavailable for new jobs. For a timed break, use `POST /driver/pause` ([section 18](#18-schedule-zones-and-breaks)).

---

## 10. How jobs reach the rider

Jobs are offered to the best-placed riders first, in **waves**:

| Wave | Who | When |
|---|---|---|
| 1 | Top 3 riders | At once (card and transfer jobs: once the customer has paid) |
| 2 | Next 5 | After 30 s without an accept, or as soon as wave 1 all decline |
| Final | Everyone eligible nearby | 30 s later |

**How riders are ranked:**
- **Rating:** weighted by number of reviews.
- **Distance:** within 10 km of the pickup.
- **Reliability:** jobs completed versus jobs the rider cancelled or failed.

**Never offered jobs:**
- Riders who are offline, busy or on a break.
- Riders outside their preferred zones, if they limited themselves to those.
- Individual riders without approved identity checks or a bank account.
- Riders over the commission limit.
- Unapproved self-registered company riders.
- For rides, riders whose vehicle type doesn't match.

### One job at a time

A rider with an active job (delivery, ride, errand or pay-on-delivery) **stays online so the customer can track them, but can't see, be offered or accept another job** until it's finished.

- **Job lists and accepts** return `409 ACTIVE_JOB`:
  ```json
  { "success": false, "code": "ACTIVE_JOB", "message": "Finish your current delivery before taking another job.", "activeJob": { "type": "delivery", "id": "6b0e...", "referenceId": "RID-123", "status": "picked_up" } }
  ```
  Open the current job's screen using `activeJob` (`type` is `delivery`, `ride`, `errand` or `pod`), and stop polling the job lists until it's done.
- **Going online** still works. The response has `isAvailable: false` and `activeJob`.
- **`POST /driver/availability { "isAvailable": true }`** is refused with `ACTIVE_JOB`.
- **Keep sending `POST /driver/location`** during the job. It's accepted even if the rider went offline.

**New offers arrive as:**
- a push notification (`subType: "delivery_request"`);
- a socket event: `delivery:new_request` or `ride:new_request` ([section 22](#22-live-events-and-push-notifications)).

| Endpoint | Returns |
|---|---|
| `GET /deliveries/driver/nearby?lat=&lng=` | Delivery requests offered to this rider |
| `GET /rides/driver/nearby?lat=&lng=` | Ride requests offered to this rider, nearest first |

Both lists return the same `403` codes as going online when the rider can't work yet. The delivery list returns `400 NOT_AVAILABLE` when the rider is offline or busy. **Only poll these once `canWork` is true and the rider is online.**

---

## 11. Delivery jobs

| Step | Endpoint | Notes |
|---|---|---|
| Accept | `POST /deliveries/:deliveryId/accept` | `403 NOT_OFFERED_YET` (not in this rider's wave yet); `400` if someone else took it |
| Decline | `POST /deliveries/:deliveryId/reject { "reason": "Too far" }` | Open requests only (`NOT_OPEN`). Declining is not a cancellation |
| Picked up | `POST /deliveries/:deliveryId/start` | |
| Delivered | `POST /deliveries/:deliveryId/complete` | Cash jobs: the rider has collected the fare |
| Current job | `GET /deliveries/driver/active` (or `GET /driver/current-delivery`) | |
| History | `GET /deliveries/driver/my-deliveries` (or `GET /driver/deliveries`) | |
| Details | `GET /deliveries/:deliveryId` | Pickup, drop-off, recipient, item, fare, payment |

The older paths `POST /driver/deliveries/accept|start|complete|reject/:deliveryId` still work.

**When the rider gets paid:**
- **Card or transfer jobs:** the customer paid in advance. When the customer confirms receipt, the rider's share is sent to their bank automatically.
- **Cash jobs:** the rider collects the fare at drop-off.

### Rider cancels: `POST /deliveries/:deliveryId/cancel { "reason": "Bike broke down" }`

| When | Result |
|---|---|
| Before pickup | The delivery goes to **another rider** (never back to this one), and the rider is freed. `data.redispatched: true` |
| The delivery's 3rd rider cancellation | Cancelled, with a full refund to the customer. `data.redispatched: false` |
| After pickup | Refused with `ITEM_PICKED_UP`: finish the job, or ask for help ([section 14](#14-talking-to-the-customer-and-getting-help)) |

Every cancellation lowers the rider's reliability, so they're offered jobs later.

---

## 12. Ride jobs

Rides are paid in the app before they're offered.

| Step | Endpoint | Notes |
|---|---|---|
| Accept | `POST /rides/:rideId/accept` | The first rider wins; others get `409 RIDE_TAKEN`. Also `NOT_OFFERED_YET` |
| Decline | `POST /rides/:rideId/reject { "reason" }` | |
| Arrived | `POST /rides/:rideId/arrive` | Optional |
| Trip started | `POST /rides/:rideId/start` | Order: accepted → arrived → started → completed |
| Trip completed | `POST /rides/:rideId/complete` | No body (the fare is fixed at booking). Response `payout`: `{ status: "paid", amount, commissionDeducted }` |
| Current ride | `GET /rides/active` | |
| History | `GET /rides/driver/my-rides` | |

**Rider cancels:** `POST /rides/:rideId/cancel { "reason" }`.
- **Before the trip starts:** the ride goes to another rider (`redispatched: true`). After 3 rider cancellations it's cancelled and refunded.
- **After the trip starts:** refused with `TRIP_IN_PROGRESS`.

---

## 13. Errands and pay-on-delivery jobs

**Errands** (buy and deliver something for a customer). The rider's steps:

| Step | Endpoint | Body |
|---|---|---|
| Accept | `PATCH /errands/:errandId/accept` | |
| Start | `PATCH /errands/:errandId/start` | |
| At pickup | `PATCH /errands/:errandId/at-pickup` | |
| Record spending | `POST /errands/:errandId/expense` | `{ "actualSpend": 4500, "receiptUrl": "https://...", "note": "..." }` |
| Done | `PATCH /errands/:errandId/complete` | `{ "completionProof": "...", "note": "..." }` |
| List and details | `GET /errands`, `GET /errands/:errandId` | |

**Pay-on-delivery** (the customer pays for the product at the door):

| Step | Endpoint | Body |
|---|---|---|
| At the customer | `PATCH /pod/:podId/awaiting` | |
| Payment received | `POST /pod/:podId/payment` | `{ "paymentReference": "...", "note": "..." }` |
| List and details | `GET /pod`, `GET /pod/:podId` | |

---

## 14. Talking to the customer, and getting help

| Endpoint | Body | Use |
|---|---|---|
| `GET /chat/:deliveryId/messages` | | Chat with the customer about a delivery |
| `POST /chat/:deliveryId/message` | `{ "message", "messageType": "text", "location"?, "imageUrl"? }` | Send |
| `PUT /chat/:deliveryId/read` | | Mark read |
| `GET /chat/unread/count` | | Badge |
| `POST /voice-call/deliveries/:deliveryId/voice-call` (or `/voice-call/rides/:rideId/voice-call`) | | Start an in-app call. Response `agora: { channel, token, ... }`: join with the Agora SDK. The other side gets `incoming_voice_call` |
| `POST /voice-call/voice-calls/:callId/answer`, `/end` | | Answer or hang up (`call_answered`, `call_ended` events) |
| `POST /rescue/deliveries/:deliveryId/request-help` | `{ "reason", "details", "currentLat", "currentLng" }` | Breakdown or accident after pickup: another rider is sent to take over |
| `GET /rescue/deliveries/:deliveryId/rescue-status` | | Status of the help request |
| `GET /admin-chat/messages`, `POST /admin-chat/messages { "message" }` | | Chat with Riderr support |

---

## 15. Getting paid, cash and commission

**In-app jobs (card or transfer):**
- **Payout:** Riderr keeps its commission, and the rest is **sent to the bank automatically**. For rides, that happens when the trip completes; for deliveries, when the customer confirms.
- **Where it goes:** individual riders are paid to their own account; company riders' earnings go to the company.
- **Nothing to withdraw:** the money arrives on its own.
- **Failed payouts:** Riderr retries them.

**Cash jobs:**
- **The fare:** the rider keeps the whole fare.
- **Commission:** Riderr's commission becomes a debt.
- **Recovery:** the debt is taken out of the rider's **next in-app payout** automatically, or the rider can pay it in the app.
- **Limit:** above ₦5,000 owed, the rider is taken offline until they pay it down (`COMMISSION_LIMIT_REACHED`).

### `GET /driver/commission`

```json
{
  "success": true,
  "data": {
    "owed": 1200, "limit": 5000, "overLimit": false,
    "totalCharged": 3000, "totalDeducted": 1500, "totalPaidByRider": 300, "totalSettledManually": 0,
    "openJobs": [ { "paymentId": "...", "job": { "type": "delivery", "id": "..." }, "fare": 2000, "commission": 300, "recovered": 0, "status": "owed" } ],
    "message": "You owe ₦1,200 in commission from cash jobs. Pay it in the app, or it will be deducted from your next card or transfer job."
  }
}
```

### `POST /driver/commission/pay`

```json
{ "method": "card", "amount": 1200 }
```

- **Fields:** `method` is `card` or `bank_transfer`. `amount` is optional; it defaults to everything owed, minimum ₦100.
- **Card:**
  1. `POST /payments/charge-card { "reference", "cardDetails": { "number", "cvv", "expiry_month", "expiry_year", "pin"? } }`.
  2. If asked, `POST /payments/submit-otp { reference, otp }` or `POST /payments/submit-pin { reference, pin }`.
- **Bank transfer:** the response has `bankDetails` to transfer to. A `503` means "pay by card instead".
- **Confirming:** poll `GET /payments/status/:reference` every 5 s, then refresh `GET /driver/commission`.

---

## 16. Earnings dashboard

| Endpoint | What it gives |
|---|---|
| `GET /driver/dashboard` | **Today, this week, this month:** jobs, fares, commission, job earnings, bonuses, total, active hours, earnings per job and per active hour, cash vs in-app, a daily list. **Also:** goals progress, pending money (being sent, failed, waiting for the customer), bonus balance, withdrawable amount, commission owed, masked bank account |
| `PUT /driver/goals` | `{ "daily": 10000, "weekly": 50000 }` (`0` removes a goal) |
| `GET /driver/earnings?period=today\|week\|month\|year\|all` | Totals for any period (or `startDate` and `endDate`) |
| `GET /driver/earnings/history?page=&limit=&type=delivery\|ride&method=cash\|app` | One line per job: fare, commission, earnings, and the payout (status, amount sent, commission deducted, date, reference, and what to do if it failed) |

Full example responses: [RIDERR_APP_API.md §10](RIDERR_APP_API.md#10-earnings-dashboard).

---

## 17. Hotspots (demand map)

### `GET /driver/hotspots?lat=&lng=&radiusKm=10`

`lat` and `lng` default to the rider's last location; `radiusKm` runs from 1 to 25. The map is split into ~1 km zones, each with:
- **`demandLevel`:** `low`, `medium`, `high` or `very_high`.
- **`expectedOrdersPerHour`:** past orders there at this time of day.
- **`openRequestsNow`:** orders waiting right now.
- **`ridersNearby`:** free riders already there.
- **`estimatedWaitMinutes`:** a rough wait for an order there.

The response also has `suggestions` (up to 3 best places, each with a `reason`) and `heatmap` points for the map layer. **Error:** `LOCATION_REQUIRED`. Full example: [RIDERR_APP_API.md §11](RIDERR_APP_API.md#11-hotspots--demand-map).

---

## 18. Schedule, zones and breaks

| Endpoint | Body | Notes |
|---|---|---|
| `GET /driver/schedule` | | Shifts, current and next shift, break status, zones, goals |
| `PUT /driver/schedule` | `{ "schedule": [{ "day": 1, "start": "08:00", "end": "17:00" }], "shiftReminders": true, "autoOfflineAtShiftEnd": false }` | Weekly shifts (Nigeria time; an end before the start runs past midnight). There's a reminder 15 min before each shift, and optionally the rider is taken offline at the end (never during a job). The schedule never stops the rider going online |
| `PUT /driver/zones` | `{ "preferredZones": [{ "name": "Sabon Gari", "lat": 12.0, "lng": 8.52, "radiusKm": 3 }], "onlyPreferredZones": true }` | Up to 5 zones. With `onlyPreferredZones`, jobs are only offered from inside them |
| `POST /driver/pause` | `{ "minutes": 30, "reason": "Lunch" }` | 5-480 minutes. Stays online but gets no new offers; a "You're back" push comes at the end |
| `POST /driver/resume` | | End the break now |

**Errors:** `INVALID_SCHEDULE`, `INVALID_ZONES`, `NO_ZONES`, `INVALID_PAUSE`, `NOT_ONLINE`, `NOTHING_TO_UPDATE`. Full example: [RIDERR_APP_API.md §12](RIDERR_APP_API.md#12-work-schedule-zones-and-breaks).

---

## 19. Bonuses, rewards and referrals

These are for individual riders only. Riderr runs the bonus programmes:
- **Challenges:** e.g. "5 deliveries today earns ₦1,000", including weekend challenges.
- **Peak pay:** extra money per job at busy times.
- **Referrals:** a reward when an invited rider completes their first jobs.

Bonuses are added automatically within 5 minutes, with a push notification each time.

| Endpoint | What it does |
|---|---|
| `GET /driver/incentives` | Active and upcoming programmes, with this rider's progress (jobs done of the target, whether peak pay is on now, referred riders). Company riders get `eligible: false` |
| `GET /driver/rewards?status=&page=` | Bonuses earned, the balance, the withdrawable amount (after any commission owed), recent withdrawals |
| `POST /driver/rewards/withdraw` | Sends the whole bonus balance to the rider's bank. Errors: `BELOW_MINIMUM` (under ₦500), `BANK_ACCOUNT_REQUIRED`, `INDIVIDUAL_ONLY`, `WITHDRAWAL_IN_PROGRESS`, `WITHDRAWAL_FAILED` (the balance is kept) |
| `GET /driver/referral` | The rider's code (e.g. `RDRK7M2Q`), a ready-made share message, riders referred, rewards earned |

Full example responses: [RIDERR_APP_API.md §13](RIDERR_APP_API.md#13-bonuses-challenges-and-rewards).

---

## 20. Performance and ratings

### `GET /driver/performance?period=week|month|year|all`

- **Rates:** acceptance, completion, cancellation and on-time (0-100; `null` means not enough data, so show "-").
- **Ratings:** the average and the breakdown, plus recent reviews with comments.
- **Overall:** all-time totals.
- **Standing:** `top_rider`, `good` or `needs_improvement`, with tips.
- **History:** an 8-week trend.

These numbers affect who gets offered jobs first. Full example: [RIDERR_APP_API.md §14](RIDERR_APP_API.md#14-performance-and-ratings).

---

## 21. Notifications, support and account

| Endpoint | Use |
|---|---|
| `GET /notifications?page=`, `GET /notifications/unread-count` | In-app inbox and badge |
| `PUT /notifications/:id/read`, `PUT /notifications/read-all`, `DELETE /notifications/:id` | |
| `GET /users/preferences`, `PUT /users/preferences` | Notification settings |
| `POST /v1/support/tickets`, `GET /v1/support/tickets`, `GET /v1/support/tickets/:id`, `POST /v1/support/tickets/:id/messages` | Support tickets |
| `DELETE /users/account` | Delete the rider's own account |

---

## 22. Live events and push notifications

**Socket.IO:** connect after login **with the token**:

```js
const socket = io("https://riderr-backend.onrender.com", { auth: { token: accessToken }, transports: ["websocket"] });
```

| Event | Meaning |
|---|---|
| `delivery:new_request` | A delivery is offered: `deliveryId`, pickup, drop-off, fare, payment, item, `distanceKm` |
| `ride:new_request` | A ride is offered: `rideId`, pickup, drop-off, vehicle type, estimated fare and distance, `distanceKm` |
| `incoming_voice_call`, `call_answered`, `call_ended`, `call_rejected` | In-app calls |

**Push notifications:** the type to act on is in `data.type` (or `subType`):

| `data.type` | When | Open |
|---|---|---|
| (`subType: "delivery_request"`) | New job offer | The offer |
| `delivery_cancelled` | The customer cancelled | Home |
| `driver_approved` | Approved (identity checks, documents or by the company) | Home: can work now |
| `document_rejected` | A document needs uploading again (`documentType`) | Documents |
| `vehicle_rejected` | The admin rejected the vehicle documents | Vehicle step |
| `shift_reminder`, `shift_ended`, `pause_ended` | Schedule | Go online / home |
| `reward_earned` | Bonus earned (`amount`) | Rewards |

There are also pushes for:
- identity approved or rejected, and vehicle documents rejected (`vehicle_rejected`);
- being taken offline over the commission limit, and a commission payment received;
- payouts.

---

## 23. Error codes

| Code | HTTP | Where | What to do |
|---|---|---|---|
| `INVALID_ID` | 400 | any | Bad ID in the URL |
| `INVALID_REFERRAL_CODE` | 400 | sign-up | Fix or remove the code |
| `KYC_REQUIRED` | 403 | online, jobs | Finish onboarding |
| `COMPANY_APPROVAL_REQUIRED` | 403 | online, jobs | Wait for the company to approve |
| `BANK_ACCOUNT_REQUIRED` | 403/400 | online, jobs, withdraw | Add a bank account |
| `COMMISSION_LIMIT_REACHED` | 403 | online, jobs | Pay the commission owed |
| `ACTIVE_JOB` | 409 | job lists, accept, availability | Open the current job (`activeJob`) and finish it first |
| `NOT_AVAILABLE` | 400 | delivery list | Go online |
| `CONSENT_REQUIRED`, `INVALID_NIN`, `NIN_NOT_FOUND`, `NIN_NAME_MISMATCH` | 400 | NIN | See [5.1](#51-nin) |
| `NIN_IN_USE` | 409 | NIN | |
| `NIN_ATTEMPTS_EXCEEDED`, `FACE_ATTEMPTS_EXCEEDED` | 429 | identity | Contact support |
| `NIN_REQUIRED`, `INVALID_IMAGE`, `FACE_FAILED` | 400 | selfie | See [5.2](#52-selfie) |
| `SELFIE_REQUIRED`, `INVALID_VEHICLE`, `NO_DOCUMENTS` | 400 | vehicle | See [5.3](#53-vehicle) |
| `PLATE_IN_USE` | 409 | vehicle | Plate registered to another rider |
| `GUARANTORS_NOT_REQUIRED` | 400 | guarantors | Skip: guarantors are switched off |
| `KYC_PROVIDER_UNAVAILABLE`, `KYC_NOT_CONFIGURED` | 503 | identity | Try later (no attempt used) |
| `KYC_TRY_LATER` | 429 | identity | Wait 10 minutes |
| `INVALID_FILE`, `NO_DOCUMENTS` | 400 | documents | |
| `BANK_LIST_UNAVAILABLE` | 503 | banks | Retry |
| `ACCOUNT_NAME_MISMATCH` | 400 | bank account | Use an account in the rider's own name |
| `NOT_OFFERED_YET` | 403 | accept | Not in this rider's wave yet |
| `RIDE_TAKEN` | 409 | accept ride | Someone else was faster |
| `NOT_OPEN` | 400 | decline delivery | No longer open |
| `ITEM_PICKED_UP` | 400 | cancel delivery | Finish it or request help |
| `TRIP_IN_PROGRESS` | 400 | cancel ride | Finish the trip |
| `LOCATION_REQUIRED` | 400 | hotspots | Send `lat`/`lng` |
| `INVALID_GOAL`, `INVALID_SCHEDULE`, `INVALID_ZONES`, `NO_ZONES`, `INVALID_PAUSE`, `NOT_ONLINE`, `NOTHING_TO_UPDATE` | 400 | goals, schedule, zones, break | |
| `INDIVIDUAL_ONLY` | 403 | withdraw, referral | Company riders are paid by their company |
| `BELOW_MINIMUM`, `WITHDRAWAL_IN_PROGRESS`, `WITHDRAWAL_FAILED` | 400/409/502 | withdraw | |
| `DRIVER_NOT_FOUND` | 404 | rider endpoints | Account has no rider profile |

---

## 24. App checklist

- **After every login:**
  1. Register the push token (mobile).
  2. Open the socket with the token.
  3. Call `GET /kyc/status`, and route by `nextStep` and `canWork`.
- **Don't poll job lists** (`/deliveries/driver/nearby`, `/rides/driver/nearby`) until `canWork` is true and the rider is online. Before that, they correctly return `403`/`400`.
- **While online:** send `POST /driver/location` every 1-2 minutes (on the web, keep the tab open).
- **Selfie:** live camera only, not the gallery.
- **Vehicle step:** check `checks.vehicle.missing` to show which photo is still needed.
- **On `403` codes:** route to the matching screen ([section 23](#23-error-codes)) rather than showing a generic error.
- **Withdraw and pay buttons:** disable them while the request runs.
