# Testing

**Written for:** Riderr backend developers who want to check that the Merchant API works, before or after changing it.

There are two ways:
- **[Automated](#1-automated-npm-test):** one command, about a minute, nothing to set up.
- **[By hand](#2-by-hand-step-by-step):** run the server and go through the merchant flow yourself with `curl`, as a merchant's developer would.

What the feature does is explained in [MERCHANT_API.md](MERCHANT_API.md) (for merchants), [DEVELOPER_PORTAL_API.md](DEVELOPER_PORTAL_API.md) (the portal) and [ADMIN_API.md §15](ADMIN_API.md#15-merchants) (admins).

---

## 1. Automated: `npm test`

```bash
npm install
npm test
```

`npm test` runs [tests/merchant.e2e.mjs](tests/merchant.e2e.mjs). It starts the real app against a throwaway MongoDB that lives only while the test runs, and drives it through HTTP like a merchant, a rider, a customer and an admin would.

- **Nothing to set up:** it needs no database, no `.env` and no outside keys (Flutterwave, Twilio, Google). It never reads `.env`, so it can't touch real data or send real SMS or payouts.
- **First run:** it downloads a MongoDB binary (about 70 MB, once) into `node_modules/.cache/`, which git ignores. It needs internet that one time.
- **Output:** one line per check, `ok` or `FAIL`, then `ALL PASSED` (exit code 0) or `N FAILED` (exit code 1). A `FAIL` line shows the response or record it got, to help you see why.
- **On deploy:** the GitHub Actions workflow runs `npm test` before deploying `main`, so a failing test stops the deploy.

### What it checks

| Section | What happens |
|---|---|
| 1. Sign up | Merchant signup, duplicate email refused, email verification and login with the normal `/auth` endpoints |
| 2. Portal | Pickup location (first one is the default), no live key before approval, test key, webhook URL rules (localhost refused), signing secret shown once, onboarding checklist |
| 3. Test mode | Wrong key refused; quote; app pricing rules; `Idempotency-Key` required and replays the same delivery; quote used once; test orders never create real deliveries; simulate `assigned`, `picked_up`, `delivered`; invalid steps refused; webhooks arrive in order with valid signatures; `GET /events`; a failing endpoint is retried later |
| 4. Approval | Admin sees the pending merchant, approves it, live key created |
| 5. Live order | A real individual rider (KYC-approved, bank account, online) is offered the order in dispatch wave 1, sees it in nearby requests, accepts, picks up with the pickup code, delivers with the drop-off code. The order is then auto-completed, the rider's share lands in their balance, the fee goes to the merchant's ledger once, and the live webhooks carry the rider and order reference |
| 6. Merchant cancel | After a rider accepts, cancelling charges 10%, frees the rider, adds the fee to the ledger, and creates no payout and no customer refund |
| 7. Billing | Amount owed, admin settlement, credit limit refusing new orders, statement, admin billing summary |
| 8. Access | Suspended merchant locked out, test key can't see live deliveries |
| 9. App pricing | The customer app's fare for the same trip equals the merchant quote; same-place trips still refused |
| 10. Other paths | Change stream creates events on its own; rider cancel re-dispatches and sends `delivery.rider_reassigned`; admin cancel via the app endpoint queues no refund and charges no fee before assignment; merchant orders never appear in the refund list |

### Adding a check

Add a line in the right section of `tests/merchant.e2e.mjs`:

```js
check(condition, "what should be true", valueToShowIfItFails);
```

The `call(method, url, { token, key, body, headers })` helper calls the API. Pass `token` for a user login (merchant, admin, rider, customer), or `key` for a merchant API key.

### If it doesn't run

- **`DownloadError ... fastdl.mongodb.org`:** the MongoDB download failed (no internet, firewall or proxy). Retry, or download once on another network. Behind a proxy, set `HTTPS_PROXY`.
- **It hangs at the start on Windows:** an antivirus may be scanning the new `mongod.exe`. Wait, or allow `node_modules/.cache`.

---

## 2. By hand, step by step

### Before you start

- **Use a development or staging database, never production.** Live mode creates real deliveries that real riders can see.
- **The database must be a replica set** (MongoDB Atlas is one), because orders use transactions.
- **In `.env`:** set `MONGODB_URL` and `JWT_SECRET`, and set `NODE_ENV=development` so signup returns the email code in the response.
- **Start the server:** `npm run dev`. The examples use `http://localhost:5000`.
- **Webhooks:** you need a public HTTPS URL to receive them. Open [webhook.site](https://webhook.site) and copy your unique URL.

The commands are for bash (macOS, Linux, Git Bash on Windows). After each step, copy the value it gives you into the next command. Values to replace look like `<THIS>`.

```bash
BASE=http://localhost:5000/api
```

### Step 1. Create a merchant and log in

```bash
curl -s -X POST $BASE/merchant/signup -H "Content-Type: application/json" -d '{
  "businessName": "Test Shop", "contactName": "Test Owner",
  "email": "shop1@example.com", "phone": "08011110001", "password": "password123"
}'
```

Copy `data.debug.verificationCode` (it appears only with `NODE_ENV=development`; otherwise check the email).

```bash
curl -s -X POST $BASE/auth/verify-email -H "Content-Type: application/json" \
  -d '{ "email": "shop1@example.com", "token": "<CODE>" }'

curl -s -X POST $BASE/auth/login -H "Content-Type: application/json" \
  -d '{ "email": "shop1@example.com", "password": "password123" }'
```

```bash
TOKEN=<data.accessToken from login>
```

### Step 2. Pickup location and test key

```bash
curl -s -X POST $BASE/merchant/pickup-locations -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{
  "name": "Ikeja store", "address": "1 Allen Avenue, Ikeja, Lagos",
  "lat": 6.6018, "lng": 3.3515, "contactPhone": "08031112222"
}'

curl -s -X POST $BASE/merchant/keys/test/roll -H "Authorization: Bearer $TOKEN"
```

```bash
KEY=<data.secretKey, starts with sk_test_>
```

### Step 3. Webhook

```bash
curl -s -X PUT $BASE/merchant/webhooks/test -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "url": "<YOUR webhook.site URL>" }'

curl -s -X POST $BASE/merchant/webhooks/test/test -H "Authorization: Bearer $TOKEN"
```

The second call should return `"delivered": true`, and a `ping` should appear on webhook.site.

### Step 4. Quote, order, and move it along (test mode)

```bash
curl -s -X POST $BASE/partner/v1/quotes -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{
  "dropoff": { "address": "12 Admiralty Way, Lekki, Lagos", "lat": 6.4474, "lng": 3.4706 }
}'
```

```bash
QUOTE=<data.quoteId>
```

```bash
curl -s -X POST $BASE/partner/v1/deliveries -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: TEST-ORDER-1" -d "{
  \"quoteId\": \"$QUOTE\", \"merchantOrderRef\": \"TEST-ORDER-1\",
  \"recipient\": { \"name\": \"Test Buyer\", \"phone\": \"08022220002\" }
}"
```

```bash
DELIVERY=<data.id>
```

Check that `data.fee.amount` equals the quote's fee and that `data.codes` has both codes. Running the same command again returns the same delivery with `"idempotentReplay": true`.

Now play the rider:

```bash
for s in assigned picked_up delivered; do
  curl -s -X POST $BASE/partner/v1/test/deliveries/$DELIVERY/simulate -H "Authorization: Bearer $KEY" \
    -H "Content-Type: application/json" -d "{ \"status\": \"$s\" }"
  sleep 6
done
```

Within a few seconds of each step, webhook.site shows `delivery.assigned`, then `delivery.picked_up`, then `delivery.delivered`. Each one has a `Riderr-Signature` header. You can also list them:

```bash
curl -s "$BASE/partner/v1/events?since=2000-01-01" -H "Authorization: Bearer $KEY"
```

To try cancelling, make a second quote and order, then:

```bash
curl -s -X POST $BASE/partner/v1/deliveries/<ID>/cancel -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{ "reason": "Testing" }'
```

### Step 5. Approve the merchant (admin)

```bash
npm run create-admin     # asks for name, email, phone, password
```

```bash
curl -s -X POST $BASE/auth/login -H "Content-Type: application/json" -d '{ "email": "<ADMIN EMAIL>", "password": "<ADMIN PASSWORD>" }'
ADMIN=<data.accessToken>

curl -s "$BASE/admin/partners?status=pending_review" -H "Authorization: Bearer $ADMIN"
PARTNER=<data[0].id>

curl -s -X PATCH $BASE/admin/partners/$PARTNER/approve -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{ "creditLimit": 0, "note": "Test approval" }'

curl -s -X POST $BASE/merchant/keys/live/roll -H "Authorization: Bearer $TOKEN"
LIVE=<data.secretKey, starts with sk_live_>
```

### Step 6. A live order with a rider

You need a rider who can take jobs: online, within 25 km of the pickup, and either a company rider or an individual rider who is KYC-approved with a bank account. Use the rider app on your dev server, or an existing test rider.

1. Quote and order as in step 4, but with `$LIVE` instead of `$KEY`. Note the `codes.pickup.code` and `codes.dropoff.code` from the order response.
2. In the rider app (or with the rider's token), accept the job. Then pick up with the **pickup code** and deliver with the **drop-off code**. The rider endpoints are:
   - `GET /deliveries/driver/nearby?lat=&lng=`
   - `POST /deliveries/:id/accept`
   - `POST /deliveries/:id/start { "code" }`
   - `POST /deliveries/:id/complete { "code" }`
3. Within about 5 seconds, check the result:

```bash
curl -s $BASE/partner/v1/deliveries/<ID> -H "Authorization: Bearer $LIVE"   # status: delivered
curl -s $BASE/merchant/billing -H "Authorization: Bearer $TOKEN"            # owed: the fee
curl -s $BASE/admin/partners/$PARTNER/ledger -H "Authorization: Bearer $ADMIN"
```

The rider sees the earnings in their app: in their balance for individual riders, paid to the company for company riders.

Record the merchant's payment:

```bash
curl -s -X POST $BASE/admin/partners/$PARTNER/settlements -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{ "amount": <FEE>, "paymentReference": "TEST-TRANSFER" }'
```

### What needs real keys

| Feature | Without keys |
|---|---|
| Road distance (Google, Mapbox, OSRM) | Estimated from the straight line. Quotes still work |
| Address lookup when `dropoff.lat`/`lng` are missing | `422 ADDRESS_NOT_FOUND`: always send coordinates when testing |
| Drop-off code SMS (Twilio, `TWILIO_PHONE_NUMBER`) | Not sent. In development the server log shows the text instead |
| Payouts to a company's bank (Flutterwave) | The payout is marked failed (listed in `GET /admin/payouts?status=failed`); the delivery and ledger are unaffected |
| Individual riders' earnings | No keys needed (they go into the rider's in-app balance) |
