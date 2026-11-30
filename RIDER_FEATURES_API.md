# Rider features API: hotspots, earnings dashboard, schedule, bonuses, performance

For the rider mobile app. Built for **individual (solo) riders**. Company riders can use the dashboard, hotspots, schedule and performance screens, but bonuses, withdrawals and referrals are individual-only. Company riders are paid by their company.

- **Base URL:** `https://<your-api>/api`
- **Auth:** every endpoint needs `Authorization: Bearer <accessToken>` from a rider (`role: driver`) account. Admin endpoints need an admin token.
- **Money:** amounts are in naira (NGN), as plain numbers.
- **Times:** dates are ISO 8601 (UTC). Schedule times (`"HH:mm"`) are **Nigeria time** (Africa/Lagos, UTC+1). Days are numbered `0` = Sunday to `6` = Saturday.
- **Errors:** always `{ "success": false, "message": "...", "code": "..." }`. Show `message` to the rider and branch on `code` (codes are listed under each endpoint and in [Error codes](#error-codes)).

| Screen | Endpoints |
|---|---|
| [1. Hotspots / demand map](#1-hotspots--demand-map) | `GET /driver/hotspots` |
| [2. Earnings dashboard](#2-earnings-dashboard) | `GET /driver/dashboard`, `PUT /driver/goals`, `GET /driver/earnings`, `GET /driver/earnings/history` |
| [3. Work schedule](#3-work-schedule-zones-and-breaks) | `GET/PUT /driver/schedule`, `PUT /driver/zones`, `POST /driver/pause`, `POST /driver/resume`, `POST /driver/online-status` |
| [4. Bonuses and rewards](#4-bonuses-challenges-and-rewards) | `GET /driver/incentives`, `GET /driver/rewards`, `POST /driver/rewards/withdraw`, `GET /driver/referral` |
| [5. Performance](#5-performance-and-ratings) | `GET /driver/performance` |

> **Keep sending location.** While the rider is online, keep calling `POST /driver/location` (every 1-2 minutes is enough). The backend uses it for dispatch, hotspots and **active hours**: if no location arrives for 30 minutes, the rider stops counting as active.

---

## 1. Hotspots / demand map

### `GET /driver/hotspots?lat=12.0&lng=8.5&radiusKm=10`

| Query | Required | Notes |
|---|---|---|
| `lat`, `lng` | no | Where to centre the map. Defaults to the rider's last location |
| `radiusKm` | no | 1-25, default 10 |

The area is divided into ~1 km squares ("zones"). For each zone:

- **`expectedOrdersPerHour`:** orders picked up there in the last 4 weeks, at this time of day (±1 hour), on the same kind of day (weekday or weekend).
- **`openRequestsNow`:** deliveries and rides waiting for a rider there right now.
- **`ridersNearby`:** riders online and free in that zone.
- **`demandLevel`:** `low`, `medium`, `high` or `very_high`.
- **`estimatedWaitMinutes`:** a rough wait for an order if the rider goes there, or `null` if there's no recent demand.

Only counts are returned, never customer addresses. A zone with a single past order is hidden unless an order is open there now. Results refresh every minute.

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
      {
        "zoneId": "1333:9419",
        "center": { "lat": 12.00229, "lng": 8.54627 },
        "distanceKm": 5,
        "demandLevel": "high",
        "estimatedWaitMinutes": 5,
        "reason": "2 orders waiting now, 0 riders nearby"
      }
    ],
    "heatmap": [{ "lat": 12.00229, "lng": 8.54627, "weight": 2.4 }]
  }
}
```

**Building the screen:**
- **Heat map layer:** use `heatmap` (`weight` = expected orders per hour + open orders).
- **Zone squares:** draw `bounds` as rectangles coloured by `demandLevel`.
- **"Best places to wait now":** show up to 3 cards from `suggestions`, with `reason` as the subtitle.
- **Zones are sorted best first** (`score`). `inPreferredZone` marks zones inside the rider's preferred zones.

**Errors:** `LOCATION_REQUIRED` (400): no `lat`/`lng` was sent and the rider has no location yet.

---

## 2. Earnings dashboard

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
    "pending": { "payoutsBeingSent": 0, "payoutsFailed": 0, "payoutsFailedJobs": 0, "awaitingCustomerConfirmation": 2550 },
    "bonuses": { "available": 1400, "withdrawing": 0, "paid": 2900, "totalEarned": 4300 },
    "withdrawable": { "rewardsAvailable": 1400, "commissionToDeduct": 0, "amount": 1400, "minimum": 500, "canWithdraw": true },
    "commissionOwedNow": 0,
    "bankAccount": { "bankName": "GTBank", "accountLast4": "7890" },
    "notes": {
      "jobPayouts": "In-app job earnings are sent to your bank automatically after each job (minus any cash commission you owe).",
      "withdrawable": "Bonuses build up here until you withdraw them."
    }
  }
}
```

**What the fields mean:**

| Field | Meaning |
|---|---|
| `jobEarnings` | The rider's share of fares (fare minus Riderr's commission), deliveries and rides |
| `bonuses` | Bonuses earned in the period (challenges, peak pay, referrals) |
| `totalEarnings` | `jobEarnings + bonuses` |
| `activeHours` | Hours online, not on a break, with the app sending location. Time on a job counts |
| `earningsPerActiveHour` | `totalEarnings / activeHours`. `null` under 6 minutes online |
| `cash.collected` | Fares the rider collected in cash. Riderr's commission on these is owed (`commissionOwedNow`) |
| `inApp.paidToBank` | Actually transferred to the rider's bank |
| `inApp.awaitingCustomerConfirmation` | In-app jobs not yet confirmed by the customer, so not paid out yet |
| `pending.payoutsFailed` | Payouts that failed (support retries them). Show a warning if > 0 |
| `withdrawable.amount` | Bonus money the rider can withdraw now, after any commission owed |
| `goals` | `null` when no goal is set |

**How riders get paid:** in-app job earnings go to the rider's bank automatically after each job, so there is nothing to withdraw for jobs. Only **bonuses** build up a withdrawable balance.

### `PUT /driver/goals`

```json
{ "daily": 10000, "weekly": 50000 }
```
Either field may be sent alone. `0` removes a goal. Returns `{ "goals": { "daily": 10000, "weekly": 50000 } }`.

**Errors:** `INVALID_GOAL`, `NOTHING_TO_UPDATE`.

### `GET /driver/earnings?period=today|week|month|year|all`

Totals for any period (or `startDate=2026-11-01&endDate=2026-11-30`). It returns the same structure as one dashboard block, without bonuses and hours. It's useful for a custom date range.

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
- **In-app jobs:** `paid`, `processing`, `failed` (see `problem`) or `awaiting_customer_confirmation`.
- **Cash jobs:** `cash_collected`, with `commissionStatus` and `commissionStillOwed`.

---

## 3. Work schedule, zones and breaks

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
- **Times:** `"HH:mm"` in 24-hour Nigeria time. An end before the start runs past midnight (the Friday 20:00-02:00 shift above ends at 2am on Saturday). At most 21 shifts.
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
- **`onlyPreferredZones: true`:** the rider is only offered jobs picked up inside one of their zones. It needs at least one zone (`NO_ZONES`). With `false`, zones only highlight the hotspots map.

Returns the same as `GET /driver/schedule`. **Errors:** `INVALID_ZONES`, `NO_ZONES`, `NOTHING_TO_UPDATE`.

### `POST /driver/pause`

```json
{ "minutes": 30, "reason": "Lunch" }
```
The rider stays online but gets **no new offers** until the pause ends. `minutes` must be 5-480. The rider must be online (`NOT_ONLINE`). A job already in progress is unaffected. Break time doesn't count as active hours. When it ends, the rider gets a "You're back" push and starts receiving offers again.

Returns `status`, as in `GET /driver/schedule`. **Errors:** `INVALID_PAUSE`, `NOT_ONLINE`.

### `POST /driver/resume`

Ends the pause now. Returns `status`.

### Going online or offline

This uses the existing `POST /driver/online-status` with `{ "isOnline": true }` or `false`. Going online or offline also ends any pause.

---

## 4. Bonuses, challenges and rewards

Admins set up programmes (see [Admin](#admin-setting-up-bonuses)). There are three kinds:

| `type` | How a rider earns it | Example |
|---|---|---|
| `challenge` | Complete `target` jobs in a day, week or campaign | "Complete 5 deliveries today, earn ₦1,000". Weekend challenge: `daysOfWeek: [0, 6]` |
| `peak_pay` | `perJobBonus` for every job completed in a peak window | "+₦200 per job, Fri-Sat 17:00-21:00" |
| `referral` | A rider you referred completes `referralJobsRequired` jobs | "₦1,500 when your friend completes 10 jobs" |

**How bonuses are awarded:**
- **Automatic:** bonuses are checked every 5 minutes, and immediately when the rider opens the incentives screen or the dashboard.
- **Notification:** the rider gets a push notification for each bonus (`data.type: "reward_earned"`).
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

No body. It sends the **whole available bonus balance** to the rider's verified bank account. Any cash commission the rider owes is deducted first, the same way it is for job payouts.

```json
{
  "success": true,
  "data": {
    "withdrawalId": "6b12...",
    "rewardsWithdrawn": 2900,
    "commissionDeducted": 400,
    "amountSent": 2500,
    "bank": { "bankName": "GTBank", "accountLast4": "7890" },
    "status": "paid"
  }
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

**Signing up with a code:** a new rider enters it at signup. Add `referralCode` to the existing body of `POST /auth/signup-individual-driver`:

```json
{ "name": "Musa Ibrahim Garba", "email": "...", "phone": "...", "password": "...", "vehicleType": "bike", "plateNumber": "...", "vehicleColor": "Red", "referralCode": "RDRK7M2Q" }
```
The code is optional and not case-sensitive. A wrong code returns `400 INVALID_REFERRAL_CODE`; let the person fix it or remove it.

**Errors:** `INDIVIDUAL_ONLY` (403).

---

## 5. Performance and ratings

### `GET /driver/performance?period=week|month|year|all` (default `month`, or `startDate`+`endDate`)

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
- **History:** `history` covers the last 8 weeks (Monday to Sunday, oldest first), ready for a trend chart.
- **Standing:** `standing.level` is `top_rider`, `good` or `needs_improvement`; show `tips` under it.
- **Effect on offers:** these numbers affect who is offered jobs first. Dispatch ranks riders by distance, rating and reliability.

---

## Push notifications

New `data.type` values the app should handle:

| `data.type` | When | Open |
|---|---|---|
| `shift_reminder` | 15 min before a scheduled shift, if offline | Go-online screen |
| `shift_ended` | Taken offline at shift end (`autoOfflineAtShiftEnd`) | Schedule |
| `pause_ended` | Break is over | Home |
| `reward_earned` | A bonus was earned (`rewardId`, `amount`) | Rewards |

---

## Admin: setting up bonuses

All admin endpoints are under `/api/admin`, admin token only.

### `POST /admin/incentives`

Challenge (5 jobs a day, ₦1,000):
```json
{ "type": "challenge", "title": "Complete 5 today", "description": "Earn ₦1,000 extra", "target": 5, "period": "daily", "reward": 1000, "startsAt": "2026-12-01T00:00:00+01:00" }
```
Weekly challenge:
```json
{ "type": "challenge", "title": "20 this week", "target": 20, "period": "weekly", "reward": 5000 }
```
Weekend challenge:
```json
{ "type": "challenge", "title": "Weekend 15", "target": 15, "period": "weekly", "daysOfWeek": [0, 6], "reward": 4000 }
```
Campaign (needs `endsAt`):
```json
{ "type": "challenge", "title": "December 100", "target": 100, "period": "campaign", "reward": 25000, "startsAt": "2026-12-01T00:00:00+01:00", "endsAt": "2027-01-01T00:00:00+01:00" }
```
Peak pay:
```json
{ "type": "peak_pay", "title": "Evening peak", "perJobBonus": 200, "dailyCapPerRider": 10, "windows": [{ "days": [1,2,3,4,5], "start": "17:00", "end": "20:00" }, { "days": [6], "start": "12:00", "end": "22:00" }] }
```
Referral:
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

## Error codes

| Code | HTTP | Endpoint |
|---|---|---|
| `LOCATION_REQUIRED` | 400 | hotspots |
| `INVALID_GOAL` | 400 | goals |
| `INVALID_SCHEDULE` | 400 | schedule |
| `INVALID_ZONES`, `NO_ZONES` | 400 | zones |
| `INVALID_PAUSE`, `NOT_ONLINE` | 400 | pause |
| `NOTHING_TO_UPDATE` | 400 | goals, schedule, zones |
| `INDIVIDUAL_ONLY` | 403 | rewards/withdraw, referral |
| `BELOW_MINIMUM`, `BANK_ACCOUNT_REQUIRED` | 400 | rewards/withdraw |
| `WITHDRAWAL_IN_PROGRESS` | 409 | rewards/withdraw |
| `WITHDRAWAL_FAILED` | 502 | rewards/withdraw |
| `INVALID_REFERRAL_CODE` | 400 | auth/signup-individual-driver |
| `DRIVER_NOT_FOUND` | 404 | any (account has no rider profile) |
| `INVALID_INCENTIVE`, `REASON_REQUIRED`, `NOT_CANCELLABLE` | 400 | admin |

## Settings (environment variables, all optional)

| Variable | Default | Meaning |
|---|---|---|
| `RIDER_REWARD_MIN_WITHDRAWAL` | `500` | Smallest bonus withdrawal (NGN) |
| `RIDER_SHIFT_REMINDER_MINUTES` | `15` | How early the shift reminder is sent |
| `RIDER_ACTIVE_LOCATION_MINUTES` | `30` | No location for this long = no longer counted as active |
