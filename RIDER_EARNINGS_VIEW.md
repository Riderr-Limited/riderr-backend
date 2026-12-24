# Riders see only what they receive

Every price the rider app is given is **the rider's share**: the customer's price minus Riderr's commission (`PLATFORM_FEE_PERCENTAGE`, 10%). This is exactly what the rider is paid. Riders never see the customer's full price, the fare breakdown, or Riderr's charges.

Example: the customer pays ₦1,700, so the rider sees **₦1,530** everywhere.

This applies automatically to every response sent to a logged-in rider (role `driver`), and to the socket events and push notifications sent to riders. Customers, companies and admins still see full prices.

## What changes for the rider app

Field names are unchanged where possible, so existing screens show the right number without an update.

| Where | Before | Now |
|---|---|---|
| Delivery `fare` (request lists, `delivery:new_request`, job details, active job, history) | `{ baseFare, distanceFare, totalFare, breakdown, currency }` | `{ totalFare, youReceive, currency }`: both amounts are the rider's share |
| `fareBreakdown` (the price lines) | Sent | Not sent |
| Ride `estimatedFare` / `actualFare` (`ride:new_request`, ride details) | Customer price, plus `baseFare`, `distanceFare`, `timeFare`, `discount` | The rider's share, plus `youReceive`; the price components are not sent |
| Errand `serviceFee` | Full fee | The rider's share. Item money (what the rider may spend) is unchanged |
| Scheduled deliveries (marketplace, `delivery:scheduled_available`) `fare` | Customer price | The rider's share |
| Payment records (`/payments/driver-payments`, `/payments/driver-payments/:id`) | `amount` = customer price, plus `platformFee` | `amount` = the rider's share; `platformFee` and `companyShare` not sent |
| Negotiated requests: `customerOffer`, `recommendedFare`, `minOffer`, `maxOffer`, offer `amount` | Customer prices | Rider amounts. **A counteroffer's `amount` is what the rider wants to receive** ([NEGOTIATION_API.md](NEGOTIATION_API.md)) |
| Push "New Delivery Request" | "Fare: 1,700" (`data.fare`) | "You receive: ₦1,530" (`data.youReceive`) |
| Ride request push `data.fare` | Customer price | `data.youReceive` |

## Earnings screens

| Endpoint | Removed | Kept |
|---|---|---|
| `GET /driver/earnings`, `GET /payments/driver-earnings` | `fares`, `commission` (totals and each day) | `netEarnings`, `inApp`, `cash`, `commissionOwedNow`, `daily[].earnings` |
| `GET /driver/earnings/history` | Each line's `fare` and `commission` | `earnings` (what the rider received) |
| `GET /driver/dashboard`, `GET /driver/stats` | `fares`, `commission` | Earnings, bonuses and per-job figures |
| `GET /driver/profile` | `stats.totalEarnings` was the full fare plus tips | `stats.totalEarnings` is now the rider's share plus tips |

## Cash jobs (the one exception)

With cash, the rider collects the full amount from the customer and then owes Riderr the commission. So for cash jobs the rider still sees:
- the amount to collect;
- the commission they owe: history lines have `collectedInCash` and `commissionOwed`; there is also `cash.collected` / `cash.commissionCharged`, `commissionOwedNow`, and `GET /driver/commission`.

Cash isn't accepted for new deliveries, and cash rides are off unless `RIDE_ALLOW_CASH=true`, so this mostly applies to older jobs.

## For backend developers

The conversion is in [services/rider/riderMoney.js](services/rider/riderMoney.js):
- `riderShare(amount, kind)`: the same split as the payout.
- `customerPriceFor(share, kind)`: converts a rider's counteroffer into the customer's price.
- `riderView(body)`: applied to every JSON response to a rider by the `riderPriceView` middleware in `app.js`.

For a new socket event or notification sent to riders, wrap the payload in `riderView(...)`. Put amounts that are already converted under the key `youReceive`: `riderView` never changes that key, so nothing is converted twice.
