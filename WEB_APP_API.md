# Riderr website API guide (riderr.ng)

**Written for:** developers of the riderr.ng website ([riderrr_frontend](https://github.com/Riderr-Limited/riderrr_frontend), Next.js).

The website serves three kinds of account, and all three use the same backend as the mobile app:

| Account | Website area | `role` |
|---|---|---|
| **Customers:** book and pay for deliveries and rides | `/app` | `customer` |
| **Riders:** individual (solo) riders and company riders | `/app/rider` | `driver` |
| **Companies:** delivery companies managing their riders and jobs | `/dashboard` | `company_admin` |

Full request and response examples for customers and riders are in [RIDERR_APP_API.md](RIDERR_APP_API.md). This guide covers what's different on the web, the **company portal**, and the **fixes the website needs now**.

**Contents**
1. [Setup](#1-setup)
2. [Fix these calls in the website now](#2-fix-these-calls-in-the-website-now)
3. [Accounts: sign up, verify, log in](#3-accounts-sign-up-verify-log-in)
4. [Customer area (/app)](#4-customer-area-app)
5. [Rider area (/app/rider)](#5-rider-area-apprider)
6. [Company portal (/dashboard)](#6-company-portal-dashboard)
7. [Live updates (Socket.IO)](#7-live-updates-socketio)
8. [Notifications, profile, support](#8-notifications-profile-support)
9. [Error codes](#9-error-codes)

---

## 1. Setup

- **Base URL:** `NEXT_PUBLIC_API_URL=https://riderr-backend.onrender.com/api`.
  - Every call must go to this base URL. A relative path such as `axios.post("/api/...")` goes to the **website's own server**, which has no API (see [section 2](#2-fix-these-calls-in-the-website-now)).
  - Use one shared axios instance with this `baseURL`.
- **CORS:** `https://riderr.ng`, `https://www.riderr.ng` and `http://localhost:3000` are allowed. Tell the backend team before using another domain.
- **Auth:** send `Authorization: Bearer <accessToken>`.
  - When a request returns `401`, call `POST /auth/refresh { "refreshToken" }`, store the new `accessToken`, and retry once.
  - If the refresh also fails, send the user to login.
- **Responses:**
  - Success: `{ "success": true, "data": ... }`.
  - Error: `{ "success": false, "message": "...", "code": "..." }`. Show `message`, and branch on `code` ([section 9](#9-error-codes)).
- **Money:** amounts are in naira (NGN).
- **Times:** dates are ISO UTC. Times that people set (rider shifts, bonus windows) are Nigeria time.
- **IDs:** a malformed ID in a URL returns `400 INVALID_ID`.
- **Payments:** customers pay on Flutterwave's checkout page ([4.3](#43-paying)); the website never handles card numbers. There is no cash on delivery.

---

## 2. Fix these calls in the website now

I compared every API call in the website with the backend. Ninety matched; these didn't:

| Where in the website | What it calls now | What happens | Call this instead |
|---|---|---|---|
| `components/auth/OrgRegistration.tsx` | `axios.post("/api/org/register")` | Goes to riderr.ng itself, so **company registration fails (404)** | `POST {API}/auth/signup` with `role: "company_admin"` and the company fields ([3.2](#32-company-registration)) |
| `components/riders/AddRiderModal.tsx` | `axios.post("/api/riders")` | Same: **"Add rider" fails (404)** | `POST {API}/company-dashboard/riders` ([6.3](#63-riders)) |
| `contexts/AuthContext.tsx` | `/auth/signup/company/:companyId` | Doesn't exist | `POST /company-dashboard/riders` (company adds a rider) |
| `contexts/AuthContext.tsx` | `/auth/verify-email/:token` | Doesn't exist | `POST /auth/verify-email { "email", "token" }` |
| `lib/app/services.ts` `deliveries.cancel` | sends `{ cancelledBy, reason }` | `cancelledBy` is ignored; the backend works out who cancelled from the login | `{ "reason": "..." }` |
| `lib/app/services.ts` `retrySearch` | `POST /deliveries/:id/retry-search` | **Now added** to the backend ([4.2](#42-deliveries)) | Keep it |

Also:
- **Driver requests:** `GET /driver/requests` works, but it's the older list. `GET /deliveries/driver/nearby?lat=&lng=` returns only the jobs offered to this rider ([5.3](#53-jobs)).
- **Live updates:** connect with the login token ([section 7](#7-live-updates-socketio)).

---

## 3. Accounts: sign up, verify, log in

### 3.1 Customer sign-up

`POST /auth/signup`

```json
{ "name": "Fatima Sani", "email": "fatima@example.com", "phone": "08012345678", "password": "atleast6", "role": "customer" }
```
- **`phone`:** `08012345678` or `+2348012345678`.
- **Response:** `201` with `accessToken`, `refreshToken` and `user`, and a 6-digit code is sent to the email.
- **Allowed roles:** `customer`, `company_admin` and `driver`. Any other value is rejected (`422` or `403 ROLE_NOT_ALLOWED`); admin accounts can't be created here.

### 3.2 Company registration

`POST /auth/signup`

```json
{
  "role": "company_admin",
  "name": "Musa Abdullahi",
  "email": "admin@kanoexpress.ng",
  "phone": "08030000999",
  "password": "atleast6",
  "companyName": "Kano Express Logistics",
  "address": "1 Bompai Road",
  "city": "Kano",
  "state": "Kano",
  "lga": "Nassarawa",
  "businessLicense": "RC123456",
  "taxId": "optional",
  "companyPhone": "08030000999",
  "bankName": "optional", "accountName": "optional", "accountNumber": "optional"
}
```
- **The person:** `name`, `email`, `phone` and `password` belong to the company admin.
- **Required company fields:** `companyName`, `city`, `state`, `businessLicense` (the CAC/RC number), plus `address` and `lga`.
- **Errors:**
  - `COMPANY_DETAILS_REQUIRED`: a required field is missing.
  - `COMPANY_EXISTS`: the name, email or business licence is already registered.
- **Approval:** a Riderr admin approves the company before it can take jobs. Set up the bank account afterwards ([6.2](#62-bank-account-for-payouts)).

### 3.3 Rider sign-up

There are two kinds of rider:
- **Individual rider:** `POST /auth/signup-individual-driver`. Full rules are in [RIDERR_APP_API.md §1](RIDERR_APP_API.md#1-sign-up-and-log-in).
  ```json
  { "name": "Amina Bello Yusuf", "email": "...", "phone": "...", "password": "atleast8", "vehicleType": "bike", "plateNumber": "KAN123AB", "vehicleColor": "Red", "referralCode": "optional" }
  ```
  `name` must match the NIN exactly. Identity checks and a bank account come next ([5.1](#51-onboarding-identity-and-bank)).
- **Rider joining a company:** the **company adds them** in the portal ([6.3](#63-riders)). If a rider signs themselves up with `role: "driver"` and a `companyId`, they can't work until that company approves them (`COMPANY_APPROVAL_REQUIRED`).

### 3.4 Verify, log in, tokens

| Endpoint | Body | Notes |
|---|---|---|
| `POST /auth/verify-email` | `{ "email", "token": "123456" }` | The 6-digit code from the email |
| `POST /auth/resend-verification` | `{ "email" }` | |
| `POST /auth/login` | `{ "email" (or "phone"), "password" }` | Returns `data: { accessToken, refreshToken, user }`. Send the user to `/app`, `/app/rider` or `/dashboard` by `user.role`. Riders also get `user.driverProfile` |
| `POST /auth/refresh` | `{ "refreshToken" }` | New `accessToken` |
| `POST /auth/logout` | | |
| `GET /auth/me` | | The current user |
| `POST /auth/forgot-password` | `{ "email" }` | Then `POST /auth/reset-password` |
| `PUT /auth/profile` | `{ "name", "phone", ... }` | |
| `POST /auth/change-password` | `{ "currentPassword", "newPassword" }` | |

---

## 4. Customer area (/app)

### 4.1 Before booking

| Endpoint | Body / query | Use |
|---|---|---|
| `POST /deliveries/calculate-fare` | `{ pickupLat, pickupLng, dropoffLat, dropoffLng, itemType?, itemWeight? }` | Delivery price |
| `GET /deliveries/nearby-drivers?lat=&lng=` | | "Riders near you" on the map |
| `POST /rides/quote` | `{ pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType? }` | Ride price per vehicle type (road distance and time) |

### 4.2 Deliveries

| Step | Endpoint | Notes |
|---|---|---|
| Book | `POST /deliveries/request` | `{ pickupAddress, pickupLat, pickupLng, dropoffAddress, dropoffLat, dropoffLng, recipientName, recipientPhone, itemType, itemDescription?, scheduledFor? }`. **No cash:** leave out `paymentMethod` (or send `"checkout"`); `"cash"` returns `400 CASH_NOT_ACCEPTED`. Then pay with the checkout page ([4.3](#43-paying)). Unpaid bookings are cancelled after 15 minutes |
| Schedule for later | Same call with `scheduledFor` (ISO date-time, 30 min to 7 days ahead) | `400 INVALID_SCHEDULE_TIME` otherwise. Pay now; riders can book it in advance, and it goes out 30 minutes before the time ([details](RIDERR_APP_API.md#scheduling-a-delivery)) |
| Codes | `GET /deliveries/:id/codes` | The pickup and delivery codes as QR text + 6 digits. Draw each `qr` as a QR code (e.g. the `qrcode` npm package) with the digits under it, and add "Share delivery code with the recipient" ([details](RIDERR_APP_API.md#pickup-and-delivery-codes)) |
| My deliveries | `GET /deliveries/my`, `GET /deliveries/customer/active` | |
| Details and tracking | `GET /deliveries/:id`, `GET /deliveries/:id/track` | Only the customer, the rider, the company and admins can see it |
| Search again | `POST /deliveries/:id/retry-search` | **New.** Sends a delivery still waiting for a rider out again, best riders first. `429 RETRY_TOO_SOON` within a minute of the last search (`retryAfterSeconds`); `NOT_SEARCHING` once a rider has it; `PAYMENT_REQUIRED` if unpaid; `SCHEDULED` for a scheduled delivery. Returns `{ ridersNearby, notified }` |
| Confirm received | `POST /payments/complete-and-settle/:id { "verified": true, "review": "optional text" }` | Releases the rider's payout. If the payout fails, it's still a success, with `settlement.success: false` ("will be completed shortly") |
| Rate | `POST /deliveries/:id/rate { rating: 1-5, review? }` | |
| Cancel | `POST /deliveries/:id/cancel { "reason" }` | Free before a rider is assigned; 10% fee after; 20% after pickup |

**When the rider cancels:** the delivery goes to another rider automatically, and the customer pays nothing extra. The page gets `delivery:redispatched` ([section 7](#7-live-updates-socketio)); show "Finding you another rider".

### 4.3 Paying

**Use the Flutterwave checkout page for everything** (deliveries, rides, errands). Card numbers never touch the website or Riderr's servers, and the customer can pay by **card, bank transfer, OPay or USSD**.

1. `POST /payments/checkout` with exactly one of `{ "deliveryId" }`, `{ "rideId" }` or `{ "errandId" }`, plus `"redirectUrl": "https://riderr.ng/app/payment-done"`. For a delivery, use `data.deliveryId` from `POST /deliveries/request` (or send `{ "reference": data.payment.reference }`).
2. Response: `{ link, reference, amount, currency, channels, expiresAt }`. **Redirect the browser to `link`** (`window.location.href = link`).
3. Flutterwave sends the customer back to `redirectUrl` with `?status=...&tx_ref=...`. On that page, poll `GET /payments/status/:reference` every 3-5 seconds until it's paid (up to a minute), then open the booking. Don't trust `status` in the URL on its own. The status call asks Flutterwave directly while the payment is pending, so it works even if the webhook is late. `failed` means "offer Try again" (a new checkout link). `code: "AMOUNT_MISMATCH"` means they paid less than the fare: show `message`.

- `redirectUrl` must be on `riderr.ng` (or `localhost` for development); anything else is ignored.
- Calling it again (the customer came back without paying) gives a fresh link for the same payment.
- Errors: `JOB_REQUIRED`, `NO_PAYMENT`/`404`, `JOB_CANCELLED`, `ALREADY_PAID`, `503 CHECKOUT_UNAVAILABLE`.
- **Fare quote:** call `POST /deliveries/calculate-fare` only after a drop-off is chosen. `400 LOCATIONS_TOO_CLOSE` means pickup and drop-off are under 100 m apart.
- Full response example: [RIDERR_APP_API.md](RIDERR_APP_API.md#paying-the-checkout-page-card-bank-transfer-opay-ussd).
- The older endpoints (`/payments/charge-card`, `/payments/initiate-bank-transfer`) still work for a rider's commission payment, but customers should use the checkout page.

### 4.4 Rides

| Step | Endpoint | Notes |
|---|---|---|
| Book | `POST /rides` | `{ pickupLat, pickupLng, pickupAddress, dropoffLat, dropoffLng, dropoffAddress, vehicleType, customerName, customerPhone, paymentMethod: "card" \| "bank_transfer", expectedFare }`. `expectedFare` is the quoted fare. `FARE_CHANGED` means quote again. Then pay with `POST /payments/checkout { rideId }` ([4.3](#43-paying)) |
| Active ride | `GET /rides/active` | |
| History | `GET /rides/my-rides` | |
| Cancel | `POST /rides/:rideId/cancel { "reason" }` | Free before a rider accepts; ₦200 after. Not once the trip has started (`TRIP_IN_PROGRESS`) |
| Rate | `POST /rides/:rideId/rate { rating, feedback? }` | Once, after completion |

**Live events:** `ride:accepted` (rider's name, phone and vehicle), `ride:no_driver` (nobody within 5 minutes: cancelled and refunded), `ride:redispatched` and `ride:cancelled`.

**Refunds** are paid by the Riderr team; tell customers it takes up to 3 working days.

### 4.5 Errands and pay-on-delivery

**Errands** are paid in the app up front: **item money** (`spendingLimit`, what the rider may spend) **+ the errand fee**, which Riderr works out from the distance.

| Step | Endpoint | Notes |
|---|---|---|
| Create | `POST /errands` | `errandType`, `description`, `pickupAddress`, **`pickupLat`, `pickupLng`** (required), destination and its lat/lng, `spendingLimit`, `companyId`. Response `payment: { reference, total, itemMoney, deliveryFee }` |
| Pay | `POST /payments/checkout { errandId }` | It can only be given to a rider once paid |
| Money | `GET /errands/:id/payment` | `{ status, total, itemMoney, deliveryFee, itemMoneyStatus, payoutStatus, refund }` |
| Confirm done | `PATCH /errands/:id/confirm-completion` | `settlement: { spent, paidToRider, refundToCustomer }` |
| Cancel | `PATCH /errands/:id/cancel` | Before the rider starts: full refund |
| Others | `GET /errands`, `GET /errands/:id`, `POST /errands/:id/dispute` | |

The rider gets the item money when they start, and the fee after the customer confirms. Unused item money is refunded to the customer.

**Pay-on-delivery** (customer): `POST /pod` (product, fees, pickup and drop-off, recipient), `GET /pod`, `GET /pod/:id`, `POST /pod/:id/reject`, `PATCH /pod/:id/cancel`.

---

## 5. Rider area (/app/rider)

> Every rider endpoint, in order, is in **[DRIVER_API.md](DRIVER_API.md)**. Below is only what's different in a browser.

Riders use exactly the endpoints in [RIDERR_APP_API.md Part 1](RIDERR_APP_API.md#part-1-rider-app). Below is what's different in a browser.

### 5.1 Onboarding: identity and bank

- **Next step:** call `GET /kyc/status` and show the screen for `nextStep`: `submit_nin`, `submit_selfie`, `submit_vehicle`, `await_review`, `add_bank_account`, `contact_support`, or `null` when done. (`add_guarantors` only appears if guarantors are switched back on.)
- **NIN:** `POST /kyc/nin { "nin", "consent": true }`, with a consent checkbox.
- **Selfie:** `POST /kyc/selfie`, `multipart/form-data`, with a field named **`selfie`**.
  - Take it with the webcam (`navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } })`). Draw a frame to a `<canvas>`, then `canvas.toBlob(cb, "image/jpeg", 0.9)`.
  - Don't offer a file picker: the check needs a live photo.
  - The site must be on HTTPS for the camera to work.
- **Vehicle:** `POST /kyc/vehicle`, `multipart/form-data` with `vehicle_photo` (plate visible) and `vehicle_registration`, plus optional vehicle details ([DRIVER_API.md §5.3](DRIVER_API.md#53-vehicle)). An `<input type="file" accept="image/*,application/pdf">` is fine here. Guarantors are switched off.
- **Bank account:**
  1. Load the bank list with `GET /payments/banks`.
  2. Look up the account name with `GET /payments/verify-account?accountNumber=&bankCode=`.
  3. Save it with `PUT /driver/bank-account { "bankCode", "accountNumber", "bankName" }`. The name must match the rider's NIN (`ACCOUNT_NAME_MISMATCH` otherwise).
- **"Try again later" errors:**
  - `KYC_PROVIDER_UNAVAILABLE` (503), `KYC_TRY_LATER` (429) and `KYC_NOT_CONFIGURED` (503) mean "try again later".
  - None of them uses up an attempt.

### 5.2 Going online and location

- **Go online:** `POST /driver/online-status { "isOnline": true }`.
  - `403` codes: `KYC_REQUIRED`, `BANK_ACCOUNT_REQUIRED`, `COMMISSION_LIMIT_REACHED` and `COMPANY_APPROVAL_REQUIRED`. Each tells you which screen to send the rider to.
- **Send location while online:**
  - Use `navigator.geolocation.watchPosition`, and send `POST /driver/location { lat, lng, accuracy, heading, speed }` at most every 30-60 seconds.
  - Browsers slow down or stop this in background tabs, so show a banner such as "Keep this tab open while you're online".
  - If no location arrives for 30 minutes, the rider stops counting as active.
- **Break:** `POST /driver/pause { "minutes": 30 }` and `POST /driver/resume` ([§12](RIDERR_APP_API.md#12-work-schedule-zones-and-breaks)).

### 5.3 Jobs

| Endpoint | Use |
|---|---|
| `GET /deliveries/driver/nearby?lat=&lng=`, `GET /rides/driver/nearby?lat=&lng=` | Jobs offered to this rider (best riders get them first) |
| `POST /deliveries/:id/accept`, `/reject { reason }`, `/start { code }`, `/complete { code }` | Delivery steps (`NOT_OFFERED_YET`, `NOT_OPEN`). `start` needs the sender's pickup code and `complete` the recipient's code: 6 digits, or the QR text if you add a scanner (e.g. `html5-qrcode`). `CODE_REQUIRED`, `CODE_INVALID`, `423 CODE_LOCKED` |
| `GET /deliveries/marketplace?lat=&lng=`, `POST /deliveries/:id/claim`, `/unclaim`, `GET /driver/scheduled` | Scheduled deliveries riders can book in advance ([details](DRIVER_API.md#scheduled-deliveries-marketplace)) |
| `POST /deliveries/:id/cancel { reason }` | Before pickup it goes to another rider (`ITEM_PICKED_UP` after pickup) |
| `POST /rides/:id/accept`, `/reject`, `/arrive`, `/start`, `/complete` | Ride steps (`RIDE_TAKEN`) |
| `GET /driver/active-jobs` | All current jobs, and whether the rider can take more |

The website currently uses `/driver/deliveries/start/:id` and `/driver/deliveries/complete/:id`. Those still work, and so do `/deliveries/:id/start` and `/complete`.

**Up to 3 jobs at once:** a rider can carry up to 3 deliveries or errands with pickups within 3 km; rides can't be combined. Full: `409 JOB_LIMIT_REACHED`; too far: `409 JOB_TOO_FAR`; mixing with a ride: `409 ACTIVE_JOB`. Keep sending location ([details](DRIVER_API.md#several-jobs-at-once-up-to-3)).

**New jobs arrive live** as `delivery:new_request` and `ride:new_request` ([section 7](#7-live-updates-socketio)). Play a sound and show the job: browsers don't receive the app's push notifications.

### 5.4 Money, bonuses, performance

| Screen | Endpoints |
|---|---|
| Earnings dashboard | `GET /driver/dashboard`, `PUT /driver/goals`, `GET /driver/earnings/history` |
| Withdraw earnings (individual riders) | `GET /driver/earnings/balance`, `POST /driver/earnings/withdraw`, `GET /driver/earnings/withdrawals`. Earnings stay in the balance until the rider withdraws them ([details](RIDERR_APP_API.md#withdrawing-earnings-individual-riders)) |
| Commission owed | `GET /driver/commission`, `POST /driver/commission/pay` |
| Bonuses | `GET /driver/incentives`, `GET /driver/rewards`, `POST /driver/rewards/withdraw`, `GET /driver/referral` |
| Demand map | `GET /driver/hotspots?lat=&lng=` (draw `heatmap` and the zone `bounds` with Google Maps or Leaflet) |
| Schedule and zones | `GET/PUT /driver/schedule`, `PUT /driver/zones` |
| Performance | `GET /driver/performance?period=month` |

Responses and field meanings: [RIDERR_APP_API.md §9-14](RIDERR_APP_API.md#9-getting-paid-cash-and-commission).

---

## 6. Company portal (/dashboard)

Everything here needs a `company_admin` token. A company only ever sees its own riders, deliveries and money.

### 6.1 Overview and profile

| Endpoint | Body / query | Returns |
|---|---|---|
| `GET /company-dashboard/overview` | | Headline numbers for the dashboard home |
| `GET /company/statistics`, `GET /company/stats`, `GET /company/delivery-stats` | | Totals: deliveries, active, completed, cancelled, earnings |
| `GET /company/profile` | | Company details |
| `PUT /company/profile` | Company fields (name, contact phone, address...) | Updated profile |
| `PUT /company/settings` | Settings object | |
| `POST /company/documents` | `multipart/form-data` (business documents) | Upload |
| `POST /company/request-verification` | | Ask Riderr to verify the company |
| `GET /company/notifications` | | Company notifications |

### 6.2 Bank account (for payouts)

Riders' in-app earnings are paid to the company's bank account.

| Step | Endpoint | Notes |
|---|---|---|
| Bank list | `GET /payments/banks` | `[{ code, name }]` |
| Look up account | `GET /payments/verify-account?accountNumber=0123456789&bankCode=058` | `{ accountName, accountNumber }`. Show the name so the company can confirm it |
| Save | `POST /payments/company/setup-bank-account { "accountNumber", "accountName", "bankCode" }` | Saved as unverified |
| View | `GET /payments/company/bank-account` | `{ isSetup, bankAccount: { accountNumber (masked), accountName, bankCode, bankName, verified }, setupStatus }` |
| Change | `PUT /payments/company/bank-account` | Same body as save |
| Remove | `DELETE /payments/company/bank-account` | |

A Riderr admin approves the bank account. Until it's set up, payouts for the company's riders wait (`company_add_bank_account`), and they're sent once it's added.

### 6.3 Riders

| Endpoint | Body / query | Notes |
|---|---|---|
| `GET /company-dashboard/riders?status=&search=&page=` | | The company's riders |
| `POST /company-dashboard/riders` | `{ name, email, phone, password, vehicleType, plateNumber, vehicleColor, vehicleMake?, vehicleModel? }` | **Add a rider** (use this in `AddRiderModal`). Returns `201 { user, driver: { _id, vehicleType, plateNumber, approvalStatus } }`. Give the rider their email and password to log in |
| `PATCH /company-dashboard/riders/:driverId/approve` | | Approve a rider. Riders who signed themselves up under the company can only work after this |
| `PATCH /company-dashboard/riders/:driverId/suspend` | | Stop a rider working |
| `PATCH /company-dashboard/riders/:driverId/activate` | | Let them work again |
| `GET /company-dashboard/riders/:driverId/deliveries` | | One rider's jobs |
| `GET /company/drivers`, `GET /company/driver-requests` | | Older rider lists (riders asking to join) |
| `POST /company/drivers/:driverId/approve-document` | | Approve a rider's uploaded document |

Company riders don't go through identity checks (the company vouches for them) and don't need their own bank account.

### 6.4 Delivery requests and managed deliveries

| Step | Endpoint | Notes |
|---|---|---|
| Open requests | `GET /company/delivery-requests?status=created&page=` | Paid deliveries with no company yet |
| Take one | `POST /company/delivery-requests/:deliveryId/accept` | The company takes the job; then assign a rider |
| Assign a rider | `POST /company/delivery-requests/:deliveryId/assign-driver { "driverId" }` | The rider must belong to the company, be online and be free (`409 RIDER_BUSY` if they're on any job) |
| Company's deliveries | `GET /company/managed-deliveries`, `GET /company/deliveries`, `GET /company-dashboard/deliveries` | |
| Update status | `PATCH /company/managed-deliveries/:deliveryId/status { "status", "reason"? }` | `assigned` → `picked_up` or `cancelled`; `picked_up` → `delivered` or `cancelled` |

**What the status update does:**
- **Cancelling a paid delivery** now queues a **full refund** to the customer: the company cancelled, so there's no fee. Before, the refund was silently lost.
- **Marking an older cash delivery `delivered`** records Riderr's commission and frees the rider. New deliveries are all paid in the app.
- **Assigning a rider** who is full, on a ride, or whose jobs are too far from this pickup returns `409 RIDER_BUSY` with `reason` (`JOB_LIMIT_REACHED`, `JOB_TOO_FAR`, `ACTIVE_JOB`). Pick another rider.

### 6.5 Earnings and payments

| Endpoint | Query | Returns |
|---|---|---|
| `GET /company/earnings` | | Earnings summary |
| `GET /company/transactions` | | Transaction list |
| `GET /payments/company-payments` | `status`, `startDate`, `endDate`, `settlementStatus`, `page`, `limit` | `{ payments, summary: { totalEarnings, totalFees, totalTransactions, pendingSettlements, settledAmount, pendingAmount }, recentSettlements, company }` |
| `GET /payments/company-settlements/:paymentId` | | One payment: amount, Riderr's commission, the company's share and payout status |
| `GET /payments/company-settlements/:paymentId/receipt` | | Receipt for a settlement |

The company's share of a job is `companyAmount` (fare minus Riderr's commission). It's transferred automatically when the job completes, minus any cash commission that rider owes.

### 6.6 Manual records, errands, pay-on-delivery

- **Manual records** (jobs done outside the app, for the company's own books):
  - `GET /company-dashboard/manual-records`, `GET .../summary`, `GET .../drivers`.
  - `POST /company-dashboard/manual-records { driverId, serviceType, description, pickupAddress, dropoffAddress, customerName, customerPhone, deliveryFee, amountPaid, paymentMethod, status, deliveryDate, notes }`.
  - `GET`, `PATCH` and `DELETE /company-dashboard/manual-records/:recordId`.
- **Errands:** `GET /errands`, `GET /errands/:id`, `POST /errands/:id/assign { driverId }`, `PATCH /errands/:id/cancel`.
- **Pay-on-delivery:** `GET /pod`, `GET /pod/:id`, `PATCH /pod/:id/confirm`, `PATCH /pod/:id/ready`, `POST /pod/:id/assign { driverId }`, `PATCH /pod/:id/settle`, `PATCH /pod/:id/cancel`.

---

## 7. Live updates (Socket.IO)

Connect once after login, **with the login token**:

```js
import { io } from "socket.io-client";
const socket = io("https://riderr-backend.onrender.com", { auth: { token: accessToken }, transports: ["websocket"] });
```

The server puts the connection in that user's private channel and sends their events there. **Always send `auth: { token }`.**
- Connecting with only a `userId` still works for older apps.
- It will be switched off (`SOCKET_REQUIRE_TOKEN=true`), because anyone could listen to another user's updates that way.
- Reconnect with the new token after a refresh.

| Event | Who gets it | Show |
|---|---|---|
| `delivery:new_request` | Rider | New delivery offer (pickup, drop-off, fare, distance) |
| `ride:new_request` | Rider | New ride offer |
| `ride:accepted` | Customer | Rider's name, phone, plate and vehicle |
| `ride:no_driver` | Customer | No rider found; cancelled and refunded |
| `ride:redispatched`, `delivery:redispatched` | Customer | "Your rider cancelled. Finding you another one" |
| `ride:cancelled`, `delivery:cancelled` | Customer | Cancelled (`reason`) |

The support and admin chat use their own namespaces: `/admin-chat` with `auth: { token }`.

---

## 8. Notifications, profile, support

| Endpoint | Use |
|---|---|
| `GET /notifications?page=`, `GET /notifications/unread-count` | Bell icon. Poll the count every 30-60 s; browsers don't get the app's push notifications |
| `PUT /notifications/:id/read`, `PUT /notifications/read-all`, `DELETE /notifications/:id`, `DELETE /notifications/clear-read` | |
| `GET/PUT /users/preferences` | Notification settings |
| `DELETE /users/account` | Delete own account |
| `POST /v1/support/tickets`, `GET /v1/support/tickets`, `GET /v1/support/tickets/:id`, `POST /v1/support/tickets/:id/messages` | Support tickets |
| `GET/POST /admin-chat/messages` | Chat with Riderr support |
| `POST /rescue/deliveries/:id/request-help { reason, details, currentLat, currentLng }` | Rider needs help after pickup |

Notifications carry `type` (category) and `data.type` (the specific event, e.g. `reward_earned`, `delivery_status_update`, `driver_approved`). Use `data.type` to decide where clicking takes the user.

---

## 9. Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_ID` | 400 | Malformed ID in the URL |
| `ROLE_NOT_ALLOWED` | 403 | Sign-up with a role that can't be created publicly |
| `COMPANY_DETAILS_REQUIRED`, `COMPANY_EXISTS` | 400 | Company registration |
| `INVALID_REFERRAL_CODE` | 400 | Rider sign-up |
| `KYC_REQUIRED`, `BANK_ACCOUNT_REQUIRED`, `COMMISSION_LIMIT_REACHED`, `COMPANY_APPROVAL_REQUIRED` | 403 | Rider can't work yet; the message says why |
| `KYC_PROVIDER_UNAVAILABLE`, `KYC_NOT_CONFIGURED` | 503 | Identity checks unavailable; try later (no attempt used) |
| `KYC_TRY_LATER` | 429 | Too many checks on one NIN; wait 10 minutes |
| `NIN_*`, `FACE_*`, `CONSENT_REQUIRED`, `INVALID_IMAGE` | 400/409/429 | Identity check results ([RIDERR_APP_API.md §3](RIDERR_APP_API.md#3-identity-verification-kyc)) |
| `ACCOUNT_NAME_MISMATCH` | 400 | Bank account not in the rider's name |
| `BANK_LIST_UNAVAILABLE`, `TRANSFER_UNAVAILABLE` | 503 | Try again, or pay by card |
| `AMOUNT_MISMATCH` | 400 | Payment received doesn't match the amount due |
| `FARE_CHANGED` | 400 | Quote the ride again |
| `RETRY_TOO_SOON`, `NOT_SEARCHING`, `PAYMENT_REQUIRED` | 429/400 | "Search again" |
| `ACTIVE_JOB` | 409 | Rides can't be combined with other jobs |
| `JOB_LIMIT_REACHED`, `JOB_TOO_FAR` | 409 | The rider is carrying 3 jobs / the pickup is too far from their jobs |
| `RIDER_BUSY` | 409 | (company, admin) That rider can't take this job; `reason` says why |
| `CASH_NOT_ACCEPTED` | 400 | Cash isn't accepted: pay with the checkout page |
| `JOB_REQUIRED`, `NO_PAYMENT`, `JOB_CANCELLED`, `ALREADY_PAID` | 400/404 | Checkout |
| `CHECKOUT_UNAVAILABLE` | 503 | Try again shortly |
| `INVALID_SCHEDULE_TIME`, `SCHEDULED` | 400 | Scheduling |
| `CODE_REQUIRED`, `CODE_INVALID` / `CODE_LOCKED` | 400 / 423 | Pickup and delivery codes |
| `PAYMENT_REQUIRED`, `OVER_BUDGET` | 400 | Errand not paid yet / spend more than the item money |
| `RIDER_BUSY` | 409 | Company: that rider is on another job; pick someone else |
| `NOT_OFFERED_YET`, `RIDE_TAKEN`, `NOT_OPEN`, `ITEM_PICKED_UP`, `TRIP_IN_PROGRESS` | 403/409/400 | Rider job actions |
| `INDIVIDUAL_ONLY`, `BELOW_MINIMUM`, `WITHDRAWAL_*` | various | Bonus withdrawals |
