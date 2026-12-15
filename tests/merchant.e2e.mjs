// tests/merchant.e2e.mjs
// End-to-end check of the Merchant API (MERCHANT_API.md) against a throwaway
// MongoDB replica set: the real app, real routes, real rider endpoints.
// Needs no database, .env or outside keys (Flutterwave, Twilio, Google).
//
//   npm test
//
// Prints one line per check ("ok" / "FAIL") and exits with 1 if any fails.
// See TESTING.md.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import http from "http";
import crypto from "crypto";
import path from "path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(ROOT, "package.json"));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);

let failures = 0;
const check = (cond, label, extra) => {
  if (cond) console.log("  ok  ", label);
  else { failures++; console.log("  FAIL", label, extra !== undefined ? JSON.stringify(extra).slice(0, 600) : ""); }
};

// A stand-in for Flutterwave's API (merchant top-ups): checkout links and verify.
const flw = { created: new Map(), paid: new Map() }; // tx_ref -> amount
const fakeFlw = http.createServer((rq, rs) => {
  let body = "";
  rq.on("data", (c) => (body += c));
  rq.on("end", () => {
    rs.setHeader("Content-Type", "application/json");
    const u = new URL(rq.url, "http://x");
    if (rq.method === "POST" && u.pathname === "/payments") {
      const b = JSON.parse(body);
      flw.created.set(b.tx_ref, b);
      return rs.end(JSON.stringify({ status: "success", data: { link: `https://checkout.flw.test/${b.tx_ref}` } }));
    }
    if (u.pathname === "/transactions/verify_by_reference") {
      const ref = u.searchParams.get("tx_ref");
      if (!flw.paid.has(ref)) { rs.statusCode = 400; return rs.end(JSON.stringify({ status: "error", message: "No transaction was found for this id" })); }
      return rs.end(JSON.stringify({ status: "success", data: { status: "successful", amount: flw.paid.get(ref), currency: "NGN", tx_ref: ref, flw_ref: `FLW-${ref}`, payment_type: "card", created_at: new Date().toISOString() } }));
    }
    rs.statusCode = 404;
    rs.end("{}");
  });
});
await new Promise((r) => fakeFlw.listen(0, "127.0.0.1", r));

const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "test-secret",
  JWT_REFRESH_SECRET: "test-refresh",
  MERCHANT_WEBHOOK_ALLOW_HTTP: "true",
  PLATFORM_FEE_PERCENTAGE: "10",
  FLW_API_BASE_URL: `http://127.0.0.1:${fakeFlw.address().port}`,
  FLW_SECRET_KEY: "FLWSECK_TEST-fake-X",
  FLW_SECRET_HASH: "test-flw-hash",
});

const mongoose = req("mongoose");
const bcrypt = req("bcryptjs");
await mongoose.connect(repl.getUri("riderr"));

const { default: app } = await imp("app.js");
const { default: User } = await imp("models/user.models.js");
const { default: Driver } = await imp("models/riders.models.js");
const { default: Delivery } = await imp("models/delivery.models.js");
const { default: Payment } = await imp("models/payments.models.js");
const { default: Partner } = await imp("models/partner.model.js");
const { default: PartnerLedgerEntry } = await imp("models/partnerLedger.model.js");
const { default: PartnerWebhookEvent } = await imp("models/partnerWebhookEvent.model.js");
const { syncOpenPartnerDeliveries, syncLiveDelivery } = await imp("services/partner/events.service.js");
const { processWebhookQueue } = await imp("services/partner/webhook.service.js");

// Build all indexes first (unique keys matter for these tests).
for (const m of mongoose.modelNames()) await mongoose.model(m).init();
await Partner.syncIndexes();

const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/api`;

// Webhook receiver
const received = [];
let receiverStatus = 200;
const hook = http.createServer((rq, rs) => {
  let body = "";
  rq.on("data", (c) => (body += c));
  rq.on("end", () => {
    received.push({ headers: rq.headers, body });
    rs.statusCode = receiverStatus;
    rs.end("ok");
  });
});
await new Promise((r) => hook.listen(0, "127.0.0.1", r));
const HOOK_URL = `http://127.0.0.1:${hook.address().port}/riderr`;

const call = async (method, url, { token, key, body, headers = {} } = {}) => {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
};

const login = async (email, password) => (await call("POST", "/auth/login", { body: { email, password } })).json?.data?.accessToken;

const PICKUP = { name: "Ikeja store", address: "1 Allen Avenue, Ikeja, Lagos", lat: 6.6018, lng: 3.3515, contactPhone: "08031112222" };
const DROPOFF = { address: "12 Admiralty Way, Lekki, Lagos", lat: 6.4474, lng: 3.4706 };

// ---------------------------------------------------------------------------
console.log("\n1. Sign up, verify, log in");
let r = await call("POST", "/merchant/signup", { body: { businessName: "Ada Fashion", contactName: "Ada Obi", email: "ada@shop.test", phone: "08012345678", password: "password123" } });
check(r.status === 201 && r.json.data.merchant.status === "pending_review", "signup creates a pending merchant", r.json);
r = await call("POST", "/merchant/signup", { body: { businessName: "Dup", contactName: "Ada Obi", email: "ada@shop.test", phone: "08012345679", password: "password123" } });
check(r.status === 409 && r.json.code === "ACCOUNT_EXISTS", "duplicate email refused", r.json);
const owner = await User.findOne({ email: "ada@shop.test" }).select("+emailVerificationToken");
check(owner.role === "merchant", "user has role merchant");
r = await call("POST", "/auth/verify-email", { body: { email: "ada@shop.test", token: owner.emailVerificationToken } });
check(r.status === 200, "email verified with the normal endpoint", r.json);
const mt = await login("ada@shop.test", "password123");
check(!!mt, "merchant logs in with /auth/login");

console.log("\n2. Portal setup");
r = await call("POST", "/merchant/pickup-locations", { token: mt, body: PICKUP });
check(r.status === 201 && r.json.data.isDefault, "first pickup location is the default", r.json);
const locationId = r.json.data.id;
r = await call("POST", "/merchant/keys/live/roll", { token: mt });
check(r.status === 403 && r.json.code === "LIVE_NOT_APPROVED", "no live key before approval", r.json);
r = await call("POST", "/merchant/keys/test/roll", { token: mt });
check(r.status === 201 && r.json.data.secretKey.startsWith("sk_test_"), "test key created", r.json);
const testKey = r.json.data.secretKey;
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: "https://localhost/x" } });
check(r.status === 400, "localhost webhook refused", r.json);
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: HOOK_URL } });
check(r.status === 200 && r.json.data.signingSecret?.startsWith("whsec_"), "test webhook set, secret shown once", r.json);
const testSecret = r.json.data.signingSecret;
r = await call("GET", "/merchant/account", { token: mt });
check(r.json.data.onboarding.nextStep === "riderr_approval", "onboarding checklist points at approval", r.json.data.onboarding);
r = await call("GET", "/merchant/account", { token: undefined });
check(r.status === 401, "portal needs a login");

console.log("\n3. Test mode: quote -> order -> simulate -> webhooks");
r = await call("GET", "/partner/v1/me", { key: "sk_test_wrongwrongwrongwrongwrong" });
check(r.status === 401 && r.json.code === "INVALID_API_KEY", "wrong key refused", r.json);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF, item: { type: "parcel", weight: 2 } } });
check(r.status === 201 && r.json.data.fee.amount > 0 && r.json.data.livemode === false, "quote uses the default pickup", r.json);
const tq = r.json.data;
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: { address: "same", lat: PICKUP.lat, lng: PICKUP.lng } } });
check(r.status === 400 && r.json.code === "LOCATIONS_TOO_CLOSE", "app pricing rules apply (too close)", r.json);
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: { quoteId: tq.quoteId, recipient: { name: "Bisi", phone: "08099998888" } } });
check(r.status === 400 && r.json.code === "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key required", r.json);
const orderBody = { quoteId: tq.quoteId, merchantOrderRef: "ORD-1001", recipient: { name: "Bisi Ade", phone: "08099998888" }, item: { description: "2 dresses", value: 25000 } };
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: orderBody, headers: { "Idempotency-Key": "ORD-1001" } });
check(r.status === 201 && r.json.data.status === "searching" && r.json.data.fee.amount === tq.fee.amount, "test order created at the quoted fee", r.json);
check(!r.json.data.codes?.pickup && /^\d{6}$/.test(r.json.data.codes?.dropoff?.code || "") && r.json.data.codes.dropoff.qr.endsWith(`|D|${r.json.data.codes.dropoff.code}`), "only the delivery code (and QR) returned on create", r.json.data.codes);
const tdId = r.json.data.id;
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: orderBody, headers: { "Idempotency-Key": "ORD-1001" } });
check(r.status === 200 && r.json.idempotentReplay && r.json.data.id === tdId, "retry returns the same delivery", r.json);
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: orderBody, headers: { "Idempotency-Key": "ORD-1001-b" } });
check(r.status === 409 && r.json.code === "QUOTE_ALREADY_USED", "quote can be used once", r.json);
check((await Delivery.countDocuments({})) === 0, "test order never touches real deliveries");
for (const s of ["assigned", "picked_up", "delivered"]) {
  r = await call("POST", `/partner/v1/test/deliveries/${tdId}/simulate`, { key: testKey, body: { status: s } });
  check(r.status === 200, `simulate ${s}`, r.json);
}
r = await call("POST", `/partner/v1/test/deliveries/${tdId}/simulate`, { key: testKey, body: { status: "picked_up" } });
check(r.status === 409, "invalid transition refused", r.json);
await processWebhookQueue();
const types = received.map((x) => JSON.parse(x.body).type);
check(JSON.stringify(types) === JSON.stringify(["delivery.assigned", "delivery.picked_up", "delivery.delivered"]), "3 webhooks, in order", types);
const sigOk = received.every((x) => {
  const [t, v1] = x.headers["riderr-signature"].split(",").map((p) => p.split("=")[1]);
  return crypto.createHmac("sha256", testSecret).update(`${t}.${x.body}`).digest("hex") === v1;
});
check(sigOk, "webhook signatures verify");
r = await call("GET", "/partner/v1/events?since=2000-01-01", { key: testKey });
check(r.json.data.length === 3 && r.json.data[0].type === "delivery.assigned" && r.json.data[0].webhook.status === "delivered", "GET /events lists them", r.json.data?.[0]);

// Failing endpoint -> retried
receiverStatus = 500;
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF } });
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: { quoteId: r.json.data.quoteId, recipient: { name: "X Y", phone: "08099998888" } }, headers: { "Idempotency-Key": "ORD-2" } });
await call("POST", `/partner/v1/test/deliveries/${r.json.data.id}/simulate`, { key: testKey, body: { status: "assigned" } });
await processWebhookQueue();
const retried = await PartnerWebhookEvent.findOne({ deliveryId: r.json.data.id, type: "delivery.assigned" }).lean();
check(retried.status === "pending" && retried.attempts === 1 && retried.nextAttemptAt > new Date(), "failed webhook scheduled for retry", retried);
receiverStatus = 200;

console.log("\n4. Admin approves; live key");
const admin = await User.create({ role: "admin", name: "Admin One", email: "admin@riderr.test", phone: "08055555555", password: await bcrypt.hash("adminpass1", 10), isVerified: true });
const at = await login("admin@riderr.test", "adminpass1");
const partner = await Partner.findOne({ ownerUserId: owner._id });
r = await call("GET", "/admin/partners?status=pending_review", { token: at });
check(r.status === 200 && r.json.data.length === 1, "admin sees the pending merchant", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/approve`, { token: at, body: { billingMode: "postpaid", creditLimit: 0, note: "CAC checked" } });
check(r.status === 200 && r.json.data.status === "active", "approved", r.json);
r = await call("POST", "/merchant/keys/live/roll", { token: mt });
check(r.status === 201 && r.json.data.secretKey.startsWith("sk_live_"), "live key created", r.json);
const liveKey = r.json.data.secretKey;
r = await call("PUT", "/merchant/webhooks/live", { token: mt, body: { url: HOOK_URL } });
const liveSecret = r.json.data.signingSecret;

console.log("\n5. Live order through the real rider flow");
// An individual rider, KYC-approved, with a verified bank account, online at the pickup.
const riderUser = await User.create({ role: "driver", name: "Musa Bello", email: "musa@rider.test", phone: "08066666666", password: await bcrypt.hash("riderpass1", 10), isVerified: true, emailVerifiedAt: new Date() });
const rider = await Driver.create({
  userId: riderUser._id, onboardingType: "individual", kyc: { status: "approved" }, vehicleType: "bike", vehicleColor: "Red", plateNumber: "LAG123AB",
  isOnline: true, isAvailable: true, isVerified: true, approvalStatus: "approved", currentStatus: "online",
  location: { type: "Point", coordinates: [PICKUP.lng + 0.005, PICKUP.lat + 0.005] },
  currentLocation: { lat: PICKUP.lat + 0.005, lng: PICKUP.lng + 0.005, updatedAt: new Date() },
  bankDetails: { accountName: "MUSA BELLO", accountNumber: "0123456789", bankName: "Test Bank", bankCode: "058", verified: true },
});
await User.updateOne({ _id: riderUser._id }, { $set: { driverId: rider._id } });
const rt = await login("musa@rider.test", "riderpass1");

r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { pickupLocationId: locationId, dropoff: DROPOFF } });
check(r.status === 201 && r.json.data.livemode === true, "live quote", r.json);
const lq = r.json.data;
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: lq.quoteId, merchantOrderRef: "ORD-9001", recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "ORD-9001" } });
check(r.status === 201 && r.json.data.status === "searching", "live order created", r.json);
const ldId = r.json.data.id;
check(!r.json.data.codes.pickup, "live order: no pickup code", r.json.data.codes);
const dropoffCode = r.json.data.codes.dropoff.code;
let d = await Delivery.findById(ldId).lean();
check(d.handover?.pickupCodeRequired === false, "delivery tells the rider app no pickup code is needed", d.handover);
check(d.payment.status === "paid" && d.payment.method === "merchant_billed" && d.fare.totalFare === lq.fee.amount, "delivery is payable, fee locked", d.payment);
check(d.dispatch?.notifiedDriverIds?.some((x) => String(x) === String(rider._id)), "rider offered the job in wave 1", d.dispatch);
let pay = await Payment.findOne({ deliveryId: ldId }).lean();
check(pay?.status === "successful" && pay.paymentMethod === "merchant_billed", "merchant_billed payment created", pay);

r = await call("GET", "/deliveries/driver/nearby?lat=" + (PICKUP.lat + 0.005) + "&lng=" + (PICKUP.lng + 0.005), { token: rt });
const listed = JSON.stringify(r.json).includes(ldId);
check(r.status === 200 && listed, "rider sees it in nearby requests", r.json);
r = await call("POST", `/deliveries/${ldId}/accept`, { token: rt });
check(r.status === 200, "rider accepts", r.json);
r = await call("POST", `/deliveries/${ldId}/start`, { token: rt });
check(r.status === 200, "rider picks up without a code", r.json);
r = await call("POST", `/deliveries/${ldId}/complete`, { token: rt, body: { code: "000000" === dropoffCode ? "111111" : "000000" } });
check(r.status === 400 && r.json.code === "CODE_INVALID", "wrong delivery code refused", r.json);
r = await call("POST", `/deliveries/${ldId}/complete`, { token: rt });
check(r.status === 400 && r.json.code === "CODE_REQUIRED", "delivery code still required at drop-off", r.json);
r = await call("POST", `/deliveries/${ldId}/complete`, { token: rt, body: { code: `RIDERR|${ldId}|D|${dropoffCode}` } });
check(r.status === 200, "rider delivers by scanning the delivery QR", r.json);

await syncOpenPartnerDeliveries(); // delivered -> completed + payout
await syncOpenPartnerDeliveries(); // completed -> ledger
d = await Delivery.findById(ldId).lean();
check(d.status === "completed" && d.partner.closed === true, "auto-completed and closed", { status: d.status, partner: d.partner });
pay = await Payment.findOne({ deliveryId: ldId }).lean();
check(pay.metadata.payoutStatus === "available" && pay.driverId && String(pay.driverId) === String(rider._id), "rider's share in their balance", pay.metadata);
const fee1 = await PartnerLedgerEntry.findOne({ deliveryId: ldId, type: "delivery_fee" }).lean();
check(fee1?.amount === lq.fee.amount, "fee added to what the merchant owes", fee1);
await processWebhookQueue();
const liveEvents = received.filter((x) => JSON.parse(x.body).livemode).map((x) => JSON.parse(x.body).type);
check(JSON.stringify(liveEvents) === JSON.stringify(["delivery.assigned", "delivery.picked_up", "delivery.delivered"]), "live webhooks assigned/picked_up/delivered", liveEvents);
const lastLive = JSON.parse(received.filter((x) => JSON.parse(x.body).livemode).at(-1).body);
check(lastLive.data.delivery.rider?.name === "Musa Bello" && lastLive.data.delivery.merchantOrderRef === "ORD-9001", "payload has rider and order ref", lastLive.data.delivery);
await syncLiveDelivery(ldId);
check((await PartnerLedgerEntry.countDocuments({ deliveryId: ldId })) === 1, "re-running sync charges once");

console.log("\n6. Merchant cancels after a rider is assigned (10%)");
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
const q2 = r.json.data;
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: q2.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "ORD-9002" } });
const ld2 = r.json.data.id;
r = await call("POST", `/deliveries/${ld2}/accept`, { token: rt });
check(r.status === 200, "rider accepts second order", r.json);
r = await call("POST", `/partner/v1/deliveries/${ld2}/cancel`, { key: liveKey, body: { reason: "Customer changed mind" } });
check(r.status === 200 && r.json.data.status === "cancelled" && r.json.data.cancellation.fee === Math.round(q2.fee.amount * 0.1), "cancelled with 10% fee", r.json);
const riderNow = await Driver.findById(rider._id).lean();
check(!riderNow.currentDeliveryId, "rider freed");
const cfee = await PartnerLedgerEntry.findOne({ deliveryId: ld2, type: "cancellation_fee" }).lean();
check(cfee?.amount === Math.round(q2.fee.amount * 0.1), "cancellation fee in ledger", cfee);
pay = await Payment.findOne({ deliveryId: ld2 }).lean();
check(pay.status === "failed" && !pay.refund?.status?.match(/pending/), "no payout and no customer refund for it", { status: pay.status, refund: pay.refund });

console.log("\n7. Billing, settlement, credit limit");
r = await call("GET", "/merchant/billing", { token: mt });
const owed = lq.fee.amount + Math.round(q2.fee.amount * 0.1);
check(r.json.data.owed === owed, "portal shows what is owed", r.json.data);
r = await call("POST", `/admin/partners/${partner._id}/settlements`, { token: at, body: { amount: lq.fee.amount, paymentReference: "TRF-123" } });
check(r.status === 201 && r.json.data.billing.owed === owed - lq.fee.amount, "settlement reduces the balance", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/credit-limit`, { token: at, body: { creditLimit: 100 } });
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: r.json.data.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "ORD-9003" } });
check(r.status === 402 && r.json.code === "CREDIT_LIMIT_REACHED", "credit limit refuses new orders", r.json);
r = await call("GET", "/merchant/billing/ledger", { token: mt });
check(r.json.data.length === 3, "statement lists fee, cancellation fee, settlement", r.json.data?.map((e) => e.type));
r = await call("GET", "/admin/partners/billing/summary", { token: at });
check(r.json.data.merchants[0]?.businessName === "Ada Fashion", "admin billing summary", r.json.data);

console.log("\n8. Suspension and scoping");
r = await call("PATCH", `/admin/partners/${partner._id}/suspend`, { token: at, body: { reason: "Unpaid balance" } });
r = await call("GET", "/partner/v1/me", { key: testKey });
check(r.status === 403 && r.json.code === "MERCHANT_SUSPENDED", "suspended merchant locked out", r.json);
await call("PATCH", `/admin/partners/${partner._id}/activate`, { token: at });
r = await call("GET", `/partner/v1/deliveries/${ldId}`, { key: testKey });
check(r.status === 404, "test key can't see live deliveries", r.json);
r = await call("GET", `/partner/v1/deliveries/${ldId}`, { key: liveKey });
check(r.status === 200 && r.json.data.status === "delivered", "live key reads it as delivered", r.json);

console.log("\n9. Customer app pricing unchanged");
const cust = await User.create({ role: "customer", name: "Kemi Cust", email: "kemi@c.test", phone: "08044444444", password: await bcrypt.hash("custpass1", 10), isVerified: true });
const ct = await login("kemi@c.test", "custpass1");
r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, dropoffLat: DROPOFF.lat, dropoffLng: DROPOFF.lng } });
const appFare = JSON.stringify(r.json).match(/"totalFare":(\d+)/)?.[1];
check(r.status === 200 && Number(appFare) > 0, "customer app still prices with its own rates", { status: r.status, appFare });
r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, dropoffLat: PICKUP.lat, dropoffLng: PICKUP.lng } });
check(r.status === 400 && r.json.code === "LOCATIONS_TOO_CLOSE", "app still rejects same-place", r.json);

console.log("\n10. Rider cancels (re-dispatch), admin cancels via the app endpoint, change stream");
await call("PATCH", `/admin/partners/${partner._id}/credit-limit`, { token: at, body: { creditLimit: 0 } });
const { watchPartnerDeliveries } = await imp("services/partner/events.service.js");
watchPartnerDeliveries();
await new Promise((res) => setTimeout(res, 1000));
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: r.json.data.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "ORD-9004" } });
const ld3 = r.json.data.id;
r = await call("POST", `/deliveries/${ld3}/accept`, { token: rt });
check(r.status === 200, "rider accepts third order", r.json);
await new Promise((res) => setTimeout(res, 1500)); // change stream only, no manual sync
let evs = await PartnerWebhookEvent.find({ deliveryId: ld3 }).sort({ sequence: 1 }).lean();
check(evs.map((e) => e.type).join() === "delivery.assigned", "change stream created the assigned event by itself", evs.map((e) => e.type));
r = await call("POST", `/deliveries/${ld3}/cancel`, { token: rt, body: { reason: "Bike broke down" } });
check(r.status === 200 && r.json.data.redispatched === true, "rider cancel re-dispatches", r.json);
await new Promise((res) => setTimeout(res, 1500));
evs = await PartnerWebhookEvent.find({ deliveryId: ld3 }).sort({ sequence: 1 }).lean();
check(evs.map((e) => e.type).join() === "delivery.assigned,delivery.rider_reassigned", "merchant told a new rider is being found", evs.map((e) => e.type));
r = await call("POST", `/deliveries/${ld3}/cancel`, { token: at, body: { reason: "Merchant asked by phone" } });
check(r.status === 200 && !r.json.data.refund?.refundPending, "admin cancel: no customer refund queued", r.json.data?.refund);
await syncOpenPartnerDeliveries();
d = await Delivery.findById(ld3).lean();
check(d.partner.closed && d.partner.cancellationFee === 0, "no fee: no rider was assigned at cancel time", d.partner);
pay = await Payment.findOne({ deliveryId: ld3 }).lean();
check(pay.status === "failed" && (pay.refund?.status || "none") === "none", "payment closed, not in the refund queue", { status: pay.status, refund: pay.refund?.status });
r = await call("GET", "/admin/refunds", { token: at });
check(r.status === 200 && !JSON.stringify(r.json).includes(String(pay._id)), "admin refund list doesn't show merchant orders");

console.log("\n11. Prepaid: top up online, orders paid from the balance");
const { checkPendingPayments } = await imp("services/partner/payment.service.js");
const { default: PartnerPayment } = await imp("models/partnerPayment.model.js");
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingMode: "weekly" } });
check(r.status === 400, "bad billingMode refused", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingMode: "prepaid" } });
check(r.status === 200 && r.json.data.mode === "prepaid", "admin switches merchant to prepaid", r.json);
const owedNow = r.json.data.owed;
r = await call("GET", "/merchant/account", { token: mt });
check(r.json.data.billingMode === "prepaid", "portal account shows billingMode", r.json.data?.billingMode);
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
const pq = r.json.data;
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: pq.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "ORD-9101" } });
check(r.status === 402 && r.json.code === "INSUFFICIENT_BALANCE" && r.json.topUpNeeded === Math.ceil(pq.fee.amount), "no balance: order refused with INSUFFICIENT_BALANCE", r.json);
check(!(await Delivery.exists({ partnerOrderRef: "ORD-9101" })), "no delivery created");
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
check(r.status === 201, "quotes still work with no balance", r.json);
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: 50 } });
check(r.status === 400, "top-up below the minimum refused", r.json);
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: 100001 } });
check(r.status === 400 && /100,000/.test(r.json.message), "top-up above ₦100,000 refused", r.json);
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: 100000 } });
check(r.status === 201 && r.json.data.amount === 100000, "top-up of exactly ₦100,000 allowed", r.json);
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: 5000, redirectUrl: "https://evil.example/steal" } });
check(r.status === 400, "redirect to another site refused", r.json);
const topUp = Math.max(0, owedNow) + 2 * pq.fee.amount;
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: topUp, redirectUrl: "http://localhost:5173/billing" } });
check(r.status === 201 && r.json.data.reference.startsWith("RMB-") && r.json.data.checkoutUrl.includes(r.json.data.reference) && r.json.data.status === "pending", "top-up opens a Flutterwave checkout", r.json);
const ref1 = r.json.data.reference;
const sent = flw.created.get(ref1);
check(sent?.amount === Math.ceil(topUp) && sent?.redirect_url === "http://localhost:5173/billing" && sent?.customer?.email === partner.contactEmail, "checkout has amount, return page and merchant email", sent);
r = await call("GET", `/merchant/billing/payments/${ref1}`, { token: mt });
check(r.status === 200 && r.json.data.payment.status === "pending", "not paid yet: still pending", r.json);
flw.paid.set(ref1, Math.ceil(topUp));
let wh = await fetch(`${BASE}/payments/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "verif-hash": "wrong" }, body: JSON.stringify({ event: "charge.completed", data: { tx_ref: ref1, status: "successful" } }) });
check(wh.status === 400 && !(await PartnerLedgerEntry.exists({ paymentReference: ref1 })), "webhook with a wrong hash credits nothing");
for (let i = 0; i < 2; i++) {
  wh = await fetch(`${BASE}/payments/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "verif-hash": "test-flw-hash" }, body: JSON.stringify({ event: "charge.completed", data: { tx_ref: ref1, status: "successful" } }) });
}
check(wh.status === 200, "Flutterwave webhook accepted");
let back = await fetch(`${BASE}/payments/mobile-callback?status=successful&tx_ref=${ref1}`, { redirect: "manual" });
let backHtml = await back.text();
check(back.status === 200 && backHtml.includes("Payment received") && !backHtml.includes("Payment Not Found"), "back from checkout: merchant sees its payment, not 'Payment Not Found'", backHtml.slice(0, 300));
process.env.DEVELOPER_PORTAL_URL = "https://developers.riderr.test";
back = await fetch(`${BASE}/payments/mobile-callback?status=successful&tx_ref=${ref1}`, { redirect: "manual" });
check(back.status === 302 && back.headers.get("location") === `https://developers.riderr.test/billing?tx_ref=${ref1}&status=successful`, "with a portal address: sent back to the portal's billing page", back.headers.get("location"));
delete process.env.DEVELOPER_PORTAL_URL;
back = await fetch(`${BASE}/payments/mobile-callback?tx_ref=RMB-NOPE`, { redirect: "manual" });
check(back.status === 404 && (await back.text()).includes("RMB-NOPE"), "unknown merchant reference: clear page with the reference");
const credits = await PartnerLedgerEntry.find({ paymentReference: ref1 }).lean();
check(credits.length === 1 && credits[0].type === "settlement" && credits[0].amount === -Math.ceil(topUp), "paid: one settlement in the ledger (webhook sent twice)", credits);
r = await call("GET", `/merchant/billing/payments/${ref1}`, { token: mt });
check(r.json.data.payment.status === "successful" && r.json.data.payment.checkoutUrl === null && r.json.data.billing.balance === Math.ceil(topUp) - owedNow, "payment successful, balance updated", r.json.data);
const balBefore = r.json.data.billing.available;
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: r.json.data.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "ORD-9102" } });
check(r.status === 201, "with balance: live order accepted", r.json);
const ld4 = r.json.data.id;
r = await call("GET", "/merchant/billing", { token: mt });
check(r.json.data.available === balBefore - pq.fee.amount && r.json.data.inProgress.orders >= 1, "order's fee is reserved from what's available", r.json.data);
// A payment whose webhook never arrives: the background check credits it.
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: 1000 } });
const ref2 = r.json.data.reference;
flw.paid.set(ref2, 1000);
let chk = await checkPendingPayments();
check(chk.confirmed === 1 && (await PartnerPayment.findOne({ reference: ref2 })).status === "successful", "missed webhook: background check confirms it", chk);
chk = await checkPendingPayments();
check(chk.checked === 0 && (await PartnerLedgerEntry.countDocuments({ paymentReference: ref2 })) === 1, "checked once, credited once", chk);
// Paid less than asked: not credited.
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { amount: 2000 } });
const ref3 = r.json.data.reference;
flw.paid.set(ref3, 1500);
r = await call("GET", `/merchant/billing/payments/${ref3}`, { token: mt });
check(r.json.data.payment.status === "pending" && !(await PartnerLedgerEntry.exists({ paymentReference: ref3 })), "amount short: not credited", r.json.data.payment);
r = await call("GET", "/merchant/billing/payments", { token: mt });
check(r.status === 200 && r.json.data.length === 4 && r.json.pagination.total === 4, "portal lists the merchant's payments", r.json);
r = await call("GET", `/admin/partners/${partner._id}/payments?status=successful`, { token: at });
check(r.status === 200 && r.json.data.length === 2, "admin sees successful online payments", r.json);
r = await call("GET", "/merchant/billing/ledger?type=settlement", { token: mt });
check(r.json.data.some((e) => e.paymentReference === ref1 && e.description === "Online payment"), "statement shows the online payment", r.json.data);
await call("POST", `/partner/v1/deliveries/${ld4}/cancel`, { key: liveKey, body: { reason: "test done" } });

console.log("\n12. Merchant pricing (straight-line km, admin rates) and merchant commission");
const hav = (a, b) => { const R = 6371, rad = (d) => (d * Math.PI) / 180; const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
const straight = hav(PICKUP, DROPOFF);
const expectFee = (rt, km, kg = 1, sur = 0) => Math.ceil(Math.max(rt.minimumFare, rt.baseFare + Math.round(km * rt.pricePerKm * 100) / 100 + Math.max(0, kg - rt.freeWeightKg) * rt.pricePerKg + sur) / rt.roundTo) * rt.roundTo;
r = await call("GET", "/admin/partners/pricing", { token: at });
check(r.status === 200 && r.json.data.method === "haversine" && r.json.data.baseFare === 200 && r.json.data.pricePerKm === 50 && r.json.data.minimumFare === 300, "admin sees the default merchant rates", r.json);
let rates = r.json.data;
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF } });
let km = Math.round(straight * 100) / 100;
check(r.status === 201 && r.json.data.pricingMethod === "haversine" && Math.abs(r.json.data.distanceKm - Math.round(km * 10) / 10) < 0.11 && r.json.data.fee.amount === expectFee(rates, km), "quote priced by straight-line km with the rates", { got: r.json.data, km, expected: expectFee(rates, km) });
r = await call("PATCH", "/admin/partners/pricing", { token: at, body: { pricePerKm: "abc" } });
check(r.status === 400, "bad rate refused", r.json);
r = await call("PATCH", "/admin/partners/pricing", { token: at, body: { pricePerKmm: 60 } });
check(r.status === 400 && /Unknown pricing field/.test(r.json.message), "unknown rate name refused", r.json);
r = await call("PATCH", "/admin/partners/pricing", { token: at, body: { itemSurcharges: { rocket: 5 } } });
check(r.status === 400, "unknown item type refused", r.json);
r = await call("PATCH", "/admin/partners/pricing", { token: at, body: { baseFare: 500, pricePerKm: 100, minimumFare: 1000, distanceMultiplier: 1.2, itemSurcharges: { fragile: 300 } } });
check(r.status === 200 && r.json.data.baseFare === 500 && r.json.data.distanceMultiplier === 1.2 && r.json.data.itemSurcharges.fragile === 300 && r.json.data.itemSurcharges.electronic === 150 && r.json.data.updatedBy, "admin changes rates", r.json);
rates = r.json.data;
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF, item: { type: "fragile", weight: 3 } } });
km = Math.round(straight * 1.2 * 100) / 100;
check(r.status === 201 && r.json.data.fee.amount === expectFee(rates, km, 3, 300) && r.json.data.fee.breakdown.itemSurcharge === 300, "new rates apply at once", { got: r.json.data.fee, expected: expectFee(rates, km, 3, 300) });
r = await call("GET", "/admin/partners/pricing/preview?km=10", { token: at });
check(r.status === 200 && r.json.data.chargedKm === 12 && r.json.data.fee.totalFare === 1720, "admin price preview", r.json);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: { address: "Next door", lat: PICKUP.lat + 0.0001, lng: PICKUP.lng } } });
check(r.status === 400 && r.json.code === "LOCATIONS_TOO_CLOSE", "too close still refused", r.json);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: { address: "Abuja", lat: 9.0765, lng: 7.3986 } } });
check(r.status === 400 && r.json.code === "DISTANCE_TOO_LONG", "too far refused", r.json);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF, item: { type: "rocket" } } });
check(r.status === 400, "unknown item type refused in quotes", r.json);
r = await call("GET", "/merchant/pricing", { token: mt });
check(r.status === 200 && r.json.data.baseFare === 500 && r.json.data.updatedBy === undefined, "merchant can read the rates", r.json);
// Commission
r = await call("GET", "/merchant/commission", { token: mt });
check(r.status === 200 && r.json.data.type === "none", "no commission by default", r.json);
r = await call("PUT", "/merchant/commission", { token: mt, body: { type: "percent", value: 150 } });
check(r.status === 400, "percentage over 100 refused", r.json);
r = await call("PUT", "/merchant/commission", { token: mt, body: { type: "bonus", value: 5 } });
check(r.status === 400, "unknown commission type refused", r.json);
r = await call("PUT", "/merchant/commission", { token: mt, body: { type: "percent", value: 10 } });
check(r.status === 200 && r.json.data.type === "percent" && r.json.data.value === 10, "merchant sets 10% commission", r.json);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF } });
let cq = r.json.data;
check(cq.merchantCommission.type === "percent" && cq.merchantCommission.amount === Math.round(cq.fee.amount * 0.1) && cq.shopperTotal === cq.fee.amount + cq.merchantCommission.amount, "quote adds the commission for the shopper", cq);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF, commission: { type: "fixed", value: 250 } } });
cq = r.json.data;
check(cq.merchantCommission.amount === 250 && cq.shopperTotal === cq.fee.amount + 250, "per-quote fixed commission", cq);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF, commission: { type: "none" } } });
check(r.json.data.merchantCommission.amount === 0 && r.json.data.shopperTotal === r.json.data.fee.amount, "per-quote: no commission", r.json.data);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { dropoff: DROPOFF, commission: { type: "fixed", value: -5 } } });
check(r.status === 400, "negative commission refused", r.json);
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: { quoteId: cq.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "COM-1" } });
check(r.status === 201 && r.json.data.merchantCommission === 250 && r.json.data.fee.amount === cq.fee.amount, "delivery keeps Riderr's fee and shows the merchant's commission", r.json.data);
await call("PATCH", "/admin/partners/pricing", { token: at, body: { baseFare: 200, pricePerKm: 50, minimumFare: 300, distanceMultiplier: 1, itemSurcharges: { fragile: 100 } } });

console.log("\n13. Postpaid: charges recorded, invoice per period, overdue stops orders");
const { runInvoicing } = await imp("services/partner/invoice.service.js");
const { default: PartnerInvoice } = await imp("models/partnerInvoice.model.js");
r = await call("GET", "/merchant/billing", { token: mt });
if (r.json.data.owed !== 0) await call("POST", `/admin/partners/${partner._id}/adjustments`, { token: at, body: { amount: -r.json.data.owed, note: "test: start postpaid from zero" } });
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingPeriod: "yearly" } });
check(r.status === 400, "bad billing period refused", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { paymentTermsDays: 100 } });
check(r.status === 400, "payment terms over 90 days refused", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingMode: "postpaid", billingPeriod: "weekly", paymentTermsDays: 3, creditLimit: 0 } });
check(r.status === 200 && r.json.data.billingMode === "postpaid" && r.json.data.billingPeriod === "weekly" && r.json.data.paymentTermsDays === 3 && r.json.data.owed === 0 && r.json.data.postpaid?.invoicesDue === 0, "admin switches merchant to weekly postpaid, 3-day terms", r.json);
const since = (await Partner.findById(partner._id).lean()).billing.postpaidSince;
check(!!since, "postpaid start recorded");
const at1 = new Date(since.getTime() + 60000);
await PartnerLedgerEntry.collection.insertMany([
  { partnerId: partner._id, type: "delivery_fee", amount: 1000, currency: "NGN", description: "Delivery A", invoiceId: null, createdAt: at1, updatedAt: at1 },
  { partnerId: partner._id, type: "delivery_fee", amount: 1500, currency: "NGN", description: "Delivery B", invoiceId: null, createdAt: at1, updatedAt: at1 },
  { partnerId: partner._id, type: "cancellation_fee", amount: 100, currency: "NGN", description: "Cancelled C", invoiceId: null, createdAt: at1, updatedAt: at1 },
]);
r = await call("GET", "/merchant/billing", { token: mt });
check(r.json.data.postpaid.currentPeriod.charges === 2600 && r.json.data.postpaid.currentPeriod.deliveries === 2 && r.json.data.postpaid.period === "weekly" && r.json.data.owed === 2600, "charges recorded for the current period", r.json.data.postpaid);
r = await call("GET", "/merchant/account", { token: mt });
check(r.json.data.billingMode === "postpaid" && r.json.data.billingPeriod === "weekly", "account shows postpaid weekly", r.json.data);
const later = new Date(Date.now() + 8 * 86400000);
let inv = await runInvoicing(later);
check(inv.issued === 1, "period ended: invoice issued", inv);
r = await call("GET", "/merchant/billing/invoices", { token: mt });
const inv1 = r.json.data[0];
check(r.status === 200 && r.json.data.length === 1 && inv1.total === 2600 && inv1.amountDue === 2600 && inv1.totals.deliveries === 2 && inv1.totals.cancellationFees === 100 && inv1.status === "open" && /^INV-/.test(inv1.number), "merchant sees the invoice", r.json);
check(Math.round((new Date(inv1.dueDate) - new Date(inv1.issuedAt)) / 86400000) === 3, "due 3 days after it's issued", inv1);
r = await call("GET", `/merchant/billing/invoices/${inv1.id}`, { token: mt });
check(r.status === 200 && r.json.data.charges.length === 3 && r.json.data.partnerId === undefined, "invoice detail lists its charges", r.json);
check((await PartnerLedgerEntry.countDocuments({ partnerId: partner._id, invoiceId: new mongoose.Types.ObjectId(inv1.id) })) === 3, "charges point to the invoice");
inv = await runInvoicing(later);
check(inv.issued === 0 && inv.overdueNotified === 0, "the same period isn't invoiced twice", inv);
check(!!(await PartnerInvoice.findById(inv1.id).lean()).overdueNotifiedAt, "past its due date the merchant was told (once)");
r = await call("GET", "/merchant/billing", { token: mt });
check(r.json.data.postpaid.invoicesDue === 2600 && r.json.data.postpaid.currentPeriod.charges === 0 && r.json.data.postpaid.overdue === 0, "billing: invoice due, new period empty", r.json.data.postpaid);
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: r.json.data.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "POST-1" } });
check(r.status === 201, "invoice not yet due: orders continue", r.json);
await call("POST", `/partner/v1/deliveries/${r.json.data.id}/cancel`, { key: liveKey, body: { reason: "test" } });
await PartnerInvoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(inv1.id) }, { $set: { dueDate: new Date(Date.now() - 60000) } });
r = await call("GET", `/merchant/billing/invoices?status=overdue`, { token: mt });
check(r.json.data.length === 1 && r.json.data[0].status === "overdue", "invoice shows overdue", r.json);
r = await call("POST", "/partner/v1/quotes", { key: liveKey, body: { dropoff: DROPOFF } });
const oq = r.json.data;
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: oq.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "POST-2" } });
check(r.status === 402 && r.json.code === "INVOICE_OVERDUE" && r.json.invoiceNumber === inv1.number && r.json.amountDue === 2600, "overdue invoice stops new live orders", r.json);
inv = await runInvoicing(new Date());
check(inv.overdueNotified === 0, "overdue reminder isn't repeated", inv);
// Pay it online from the portal.
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { invoiceId: inv1.id } });
check(r.status === 201 && r.json.data.amount === 2600, "pay the invoice: checkout for what's due", r.json);
const invRef = r.json.data.reference;
flw.paid.set(invRef, 2600);
await fetch(`${BASE}/payments/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "verif-hash": "test-flw-hash" }, body: JSON.stringify({ event: "charge.completed", data: { tx_ref: invRef, status: "successful" } }) });
r = await call("GET", `/merchant/billing/invoices/${inv1.id}`, { token: mt });
check(r.json.data.status === "paid" && r.json.data.amountPaid === 2600 && r.json.data.paidAt, "paid online: invoice marked paid", r.json.data);
r = await call("POST", "/partner/v1/deliveries", { key: liveKey, body: { quoteId: oq.quoteId, recipient: { name: "Chidi Okafor", phone: "08077777777" } }, headers: { "Idempotency-Key": "POST-2" } });
check(r.status === 201, "invoice paid: orders allowed again", r.json);
await call("POST", `/partner/v1/deliveries/${r.json.data.id}/cancel`, { key: liveKey, body: { reason: "test" } });
r = await call("POST", "/merchant/billing/payments", { token: mt, body: { invoiceId: inv1.id } });
check(r.status === 409 && r.json.code === "INVOICE_PAID", "can't pay a paid invoice", r.json);
// Admin issues an invoice now; a bank transfer pays part of it.
r = await call("POST", `/admin/partners/${partner._id}/invoices`, { token: at });
check(r.status === 409 && r.json.code === "NOTHING_TO_INVOICE", "nothing new to invoice", r.json);
await call("POST", `/admin/partners/${partner._id}/adjustments`, { token: at, body: { amount: 800, note: "Failed delivery D, agreed charge" } });
r = await call("POST", `/admin/partners/${partner._id}/invoices`, { token: at });
check(r.status === 201 && r.json.data.total === 800 && r.json.data.charges.length === 1, "admin issues an invoice now", r.json);
const inv2 = r.json.data.id;
r = await call("POST", `/admin/partners/${partner._id}/settlements`, { token: at, body: { amount: 300, paymentReference: "TRF-9" } });
r = await call("GET", `/admin/partners/invoices/${inv2}`, { token: at });
check(r.status === 200 && r.json.data.amountPaid === 300 && r.json.data.amountDue === 500 && r.json.data.status === "open", "bank transfer recorded: invoice partly paid", r.json);
r = await call("GET", "/admin/partners/invoices?status=open", { token: at });
check(r.status === 200 && r.json.data.length === 1 && r.json.data[0].businessName === "Ada Fashion", "admin lists open invoices with the business name", r.json);
r = await call("GET", `/admin/partners/${partner._id}/invoices`, { token: at });
check(r.status === 200 && r.json.data.length === 2, "admin lists the merchant's invoices", r.json);
r = await call("GET", "/merchant/billing/invoices?status=late", { token: mt });
check(r.status === 400, "bad invoice status filter", r.json);
r = await call("GET", "/merchant/billing/invoices/000000000000000000000000", { token: mt });
check(r.status === 404 && r.json.code === "INVOICE_NOT_FOUND", "unknown invoice", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingMode: "prepaid" } });
r = await call("POST", `/admin/partners/${partner._id}/invoices`, { token: at });
check(r.status === 409 && r.json.code === "NOT_POSTPAID", "prepaid merchants aren't invoiced", r.json);

console.log("\n14. Merchants choose prepaid or postpaid themselves; admins can override and lock");
r = await call("POST", "/merchant/signup", { body: { businessName: "Bello Stores", contactName: "Bello Sani", email: "bello@shop.test", phone: "08012340000", password: "password123", billingMode: "weekly" } });
check(r.status === 400, "sign-up: bad billingMode refused", r.json);
r = await call("POST", "/merchant/signup", { body: { businessName: "Bello Stores", contactName: "Bello Sani", email: "bello@shop.test", phone: "08012340000", password: "password123", billingMode: "postpaid", billingPeriod: "weekly" } });
check(r.status === 201, "sign-up choosing postpaid", r.json);
const bello = await Partner.findOne({ contactEmail: "bello@shop.test" }).lean();
check(bello.billing.mode === "postpaid" && bello.billing.period === "weekly" && !!bello.billing.postpaidSince && bello.status === "pending_review", "postpaid from sign-up, before approval", bello.billing);
r = await call("PATCH", `/admin/partners/${bello._id}/approve`, { token: at, body: { note: "ok" } });
check(r.status === 200 && r.json.data.billingMode === "postpaid" && r.json.data.billingPeriod === "weekly", "approval keeps the merchant's own choice", r.json.data);

r = await call("GET", "/merchant/billing/settings", { token: mt });
check(r.status === 200 && r.json.data.billingMode === "prepaid" && r.json.data.billingLocked === false, "merchant reads its billing settings", r.json);
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: {} });
check(r.status === 400, "empty change refused", r.json);
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { creditLimit: 1000000 } });
check(r.status === 400 && /only be changed by Riderr/.test(r.json.message), "merchant can't set its own credit limit", r.json);
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { billingMode: "free" } });
check(r.status === 400, "bad mode refused", r.json);
const switchedAt = new Date();
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { billingMode: "postpaid", billingPeriod: "monthly" } });
check(r.status === 200 && r.json.data.billingMode === "postpaid" && r.json.data.billingPeriod === "monthly" && r.json.data.postpaid && /postpaid/.test(r.json.message), "merchant switches itself to postpaid, no approval", r.json);
check((await Partner.findById(partner._id).lean()).billing.postpaidSince >= switchedAt, "invoicing starts from the switch");
r = await call("GET", "/merchant/billing", { token: mt });
const owedBeforeSwitch = r.json.data.owed;
check(owedBeforeSwitch > 0, "merchant still owes from before", r.json.data);
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { billingMode: "prepaid" } });
check(r.status === 409 && r.json.code === "BALANCE_OUTSTANDING" && r.json.owed === owedBeforeSwitch, "can't go back to prepaid while owing", r.json);
await call("POST", `/admin/partners/${partner._id}/settlements`, { token: at, body: { amount: owedBeforeSwitch, paymentReference: "TRF-10" } });
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { billingMode: "prepaid" } });
check(r.status === 200 && r.json.data.billingMode === "prepaid" && r.json.data.available !== null, "paid up: back to prepaid", r.json);

r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingLocked: "yes" } });
check(r.status === 400, "admin: billingLocked must be a boolean", r.json);
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingMode: "postpaid", billingLocked: true } });
check(r.status === 200 && r.json.data.billingMode === "postpaid" && r.json.data.billingLocked === true, "admin sets postpaid and locks it", r.json);
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { billingPeriod: "weekly" } });
check(r.status === 403 && r.json.code === "BILLING_LOCKED", "locked: merchant can't change it", r.json);
r = await call("GET", "/merchant/account", { token: mt });
check(r.json.data.billingLocked === true && r.json.data.billingMode === "postpaid", "account shows the lock", r.json.data);
r = await call("PATCH", `/admin/partners/${partner._id}/billing`, { token: at, body: { billingMode: "prepaid", billingLocked: false } });
check(r.status === 200 && r.json.data.billingMode === "prepaid" && r.json.data.billingLocked === false, "admin sets prepaid and unlocks", r.json);
r = await call("PUT", "/merchant/billing/settings", { token: mt, body: { billingPeriod: "weekly" } });
check(r.status === 200 && r.json.data.billingPeriod === "weekly", "unlocked: merchant can change it again", r.json);

console.log("\n15. Rate cards: Kano motorcycle minimum ₦1,500 (customer app and merchants)");
const { computeFare, findRateCard, DEFAULT_CARDS } = await imp("services/pricing/fareEngine.js");
const KANO = DEFAULT_CARDS[0];
// The formula, with the spec's initial Kano values.
let f = computeFare(KANO, { km: 1 });
check(f.calculatedFare === 1050 && f.totalFare === 1500 && f.minimumApplied && f.minimumAdjustment === 450, "short trip (₦1,050 calculated) charged the ₦1,500 minimum", f);
f = computeFare(KANO, { km: 7 });
check(f.baseFare === 800 && f.distanceFare === 600 && f.pickupDifficultyCharge === 50 && f.trafficAllowance === 100 && f.serviceCharge === 100 && f.subtotal === 1650 && f.totalFare === 1650 && !f.minimumApplied && f.minimumAdjustment === 0, "Kabuga to Zoo Road, 7 km: ₦1,650", f);
f = computeFare(KANO, { km: 12 });
check(f.totalFare === 2400 && f.chargeableKm === 9, "longer trip, 12 km: ₦2,400 (dynamic per km)", f);
f = computeFare(KANO, { km: 10.3 });
check(f.calculatedFare === 2145 && f.totalFare === 2150 && f.roundingAdjustment === 5, "rounded up to the next ₦50", f);
f = computeFare(KANO, { km: 3 });
check(f.distanceFare === 0 && f.totalFare === 1500, "first 3 km included in the base fare", f);
f = computeFare({ ...KANO, demandMultiplier: 1.5 }, { km: 7 });
check(f.calculatedFare === 2475 && f.totalFare === 2500, "demand x1.5 applied to the whole subtotal", f);
f = computeFare({ ...KANO, demandMultiplier: 0.5 }, { km: 7 });
check(f.calculatedFare === 825 && f.totalFare === 1500 && f.minimumApplied, "minimum applied after the multiplier: never below ₦1,500", f);
f = computeFare({ ...KANO, heavyTrafficAllowance: 300 }, { km: 7, traffic: "heavy" });
check(f.trafficLevel === "heavy" && f.trafficAllowance === 300 && f.totalFare === 1850, "heavy traffic uses the heavy-traffic allowance", f);
f = computeFare(KANO, { km: 7, traffic: "heavy" });
check(f.trafficAllowance === 100, "heavy traffic without a heavy allowance set: normal allowance", f);
let allAbove = true;
for (let km = 0; km <= 60; km += 0.37) for (const m of [0.5, 0.8, 1, 1.3, 2]) if (computeFare({ ...KANO, demandMultiplier: m }, { km }).totalFare < 1500) allAbove = false;
check(allAbove, "no Kano motorcycle fare below ₦1,500 (0-60 km, multipliers 0.5-2)");

const KABUGA = { lat: 11.989, lng: 8.478 };
const ZOO_ROAD = { address: "Zoo Road, Kano", lat: 11.968, lng: 8.539 };
check((await findRateCard(KABUGA, "bike"))?.city === "kano" && (await findRateCard(KABUGA, "motorcycle"))?.city === "kano", "a Kabuga pickup by motorcycle uses the Kano card");
check((await findRateCard(KABUGA, "car")) === null && (await findRateCard(PICKUP, "bike")) === null, "other vehicle types and cities keep their old pricing");

// Admin API.
r = await call("GET", "/admin/pricing/rate-cards", { token: at });
const kanoCard = r.json.data.rateCards.find((c) => c.city === "kano" && c.vehicleType === "bike");
check(r.status === 200 && kanoCard && kanoCard.minimumFare === 1500 && kanoCard.baseFare === 800 && kanoCard.includedKm === 3 && kanoCard.pricePerKm === 150 && kanoCard.roundTo === 50 && kanoCard.demandMultiplier === 1, "admin sees the Kano motorcycle card with the initial values", r.json);
r = await call("GET", "/admin/pricing/rate-cards", { token: mt });
check(r.status === 403 || r.status === 401, "merchants can't read rate cards admin", r.status);
r = await call("GET", `/admin/pricing/rate-cards/${kanoCard.id}/preview?km=7`, { token: at });
check(r.status === 200 && r.json.data.totalFare === 1650 && r.json.data.subtotal === 1650, "admin preview: 7 km = ₦1,650", r.json);
r = await call("GET", `/admin/pricing/rate-cards/${kanoCard.id}/preview?km=1`, { token: at });
check(r.json.data.totalFare === 1500 && r.json.data.minimumAdjustment === 450, "admin preview: short trip = ₦1,500", r.json);
r = await call("PATCH", `/admin/pricing/rate-cards/${kanoCard.id}`, { token: at, body: { minimumFare: -1 } });
check(r.status === 400, "negative minimum refused", r.json);
r = await call("PATCH", `/admin/pricing/rate-cards/${kanoCard.id}`, { token: at, body: { surge: 2 } });
check(r.status === 400 && /Unknown/.test(r.json.message), "unknown field refused", r.json);
r = await call("PATCH", `/admin/pricing/rate-cards/${kanoCard.id}`, { token: at, body: { city: "lagos" } });
check(r.status === 400, "a card's city can't be changed", r.json);
r = await call("PATCH", `/admin/pricing/rate-cards/${kanoCard.id}`, { token: at, body: { demandMultiplier: 1.2, heavyTrafficAllowance: 250 } });
check(r.status === 200 && r.json.data.demandMultiplier === 1.2 && r.json.data.heavyTrafficAllowance === 250, "admin changes the demand multiplier and heavy-traffic allowance", r.json);
r = await call("GET", `/admin/pricing/rate-cards/${kanoCard.id}/preview?km=7&traffic=heavy`, { token: at });
check(r.json.data.subtotal === 1800 && r.json.data.calculatedFare === 2160 && r.json.data.totalFare === 2200, "preview with heavy traffic and x1.2 demand", r.json);
r = await call("PATCH", `/admin/pricing/rate-cards/${kanoCard.id}`, { token: at, body: { demandMultiplier: 1, heavyTrafficAllowance: null } });
check(r.status === 200 && r.json.data.demandMultiplier === 1 && r.json.data.heavyTrafficAllowance === null, "back to the initial values", r.json);
r = await call("POST", "/admin/pricing/rate-cards", { token: at, body: { city: "kano", vehicleType: "motorcycle", area: { lat: 12, lng: 8.5, radiusKm: 30 }, baseFare: 1, pricePerKm: 1, minimumFare: 1 } });
check(r.status === 409 && r.json.code === "RATE_CARD_EXISTS", "one card per city and vehicle type", r.json);
r = await call("POST", "/admin/pricing/rate-cards", { token: at, body: { city: "kano", vehicleType: "car", area: { lat: 12.0022, lng: 8.592, radiusKm: 40 }, baseFare: 1500, includedKm: 3, pricePerKm: 250, serviceCharge: 100, minimumFare: 2500, roundTo: 50 } });
check(r.status === 201 && r.json.data.vehicleType === "car" && r.json.data.minimumFare === 2500, "admin adds a Kano car card", r.json);
const carCard = r.json.data.id;
check((await findRateCard(KABUGA, "car"))?.minimumFare === 2500, "the car card applies to Kano car deliveries");
r = await call("PATCH", `/admin/pricing/rate-cards/${carCard}`, { token: at, body: { active: false } });
check(r.status === 200 && r.json.data.active === false && (await findRateCard(KABUGA, "car")) === null, "deactivated card no longer applies", r.json);
r = await call("POST", "/admin/pricing/rate-cards", { token: at, body: { city: "abuja", vehicleType: "bike" } });
check(r.status === 400, "new card needs area and rates", r.json);
r = await call("GET", "/admin/pricing/rate-cards/000000000000000000000000", { token: at });
check(r.status === 404 && r.json.code === "RATE_CARD_NOT_FOUND", "unknown card", r.json);

// Customer app in Kano: road distance, priced with the card.
r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: KABUGA.lat, pickupLng: KABUGA.lng, dropoffLat: ZOO_ROAD.lat, dropoffLng: ZOO_ROAD.lng } });
let bd = r.json?.data?.fare?.breakdown;
check(r.status === 200 && r.json.data.fare.pricingMethod === "rate_card" && bd?.city === "kano" && bd.totalFare === r.json.data.fare.totalFare && bd.totalFare === computeFare(KANO, { km: bd.distanceKm, traffic: bd.trafficLevel }).totalFare && bd.totalFare >= 1500, "customer app, Kabuga to Zoo Road: priced with the Kano card", r.json?.data?.fare);
check(r.json.data.fareBreakdown.some((l) => l.label === "Service Charge" && l.amount === 100) && r.json.data.fareBreakdown.some((l) => l.label === "Pickup Charge"), "app fare lines show each component", r.json.data.fareBreakdown);
r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: KABUGA.lat, pickupLng: KABUGA.lng, dropoffLat: KABUGA.lat + 0.004, dropoffLng: KABUGA.lng } });
check(r.status === 200 && r.json.data.fare.totalFare === 1500 && r.json.data.fare.breakdown.minimumApplied && r.json.data.fareBreakdown.some((l) => l.label === "Minimum Fare Adjustment"), "customer app, short Kano trip: ₦1,500 minimum", r.json?.data?.fare);
r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, dropoffLat: DROPOFF.lat, dropoffLng: DROPOFF.lng } });
check(r.status === 200 && r.json.data.fare.pricingMethod === "standard" && String(r.json.data.fare.totalFare) === appFare, "outside Kano: the old app pricing, unchanged", r.json?.data?.fare);

// Merchants in Kano: straight-line km, priced with the card; commission still on top.
r = await call("POST", "/merchant/pickup-locations", { token: mt, body: { name: "Kabuga store", address: "Kabuga, Kano", lat: KABUGA.lat, lng: KABUGA.lng, contactPhone: "08031112222" } });
const kanoLoc = r.json.data.id;
check(r.status === 201 && !!kanoLoc, "merchant adds a Kano pickup location", r.json);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { pickupLocationId: kanoLoc, dropoff: ZOO_ROAD, item: { type: "fragile", weight: 5 }, commission: { type: "fixed", value: 200 } } });
const mq = r.json.data;
const mExpected = computeFare(KANO, { km: mq?.distanceKm ?? 0 });
check(r.status === 201 && mq.pricingMethod === "rate_card" && mq.fee.breakdown.rateCard?.city === "kano" && mq.fee.amount >= 1500 && Math.abs(mq.fee.amount - mExpected.totalFare) <= 50 && mq.fee.breakdown.serviceCharge === 100 && mq.fee.breakdown.weightFare === 0 && mq.fee.breakdown.itemSurcharge === 0, "merchant quote in Kano: priced with the Kano card", { got: mq?.fee, km: mq?.distanceKm, expected: mExpected.totalFare });
check(mq.merchantCommission.amount === 200 && mq.shopperTotal === mq.fee.amount + 200, "merchant commission still added on top", mq);
r = await call("POST", "/partner/v1/quotes", { key: testKey, body: { pickupLocationId: kanoLoc, dropoff: { address: "Near Kabuga", lat: KABUGA.lat + 0.003, lng: KABUGA.lng } } });
check(r.status === 201 && r.json.data.fee.amount === 1500 && r.json.data.fee.breakdown.minimumAdjustment > 0, "merchant short Kano trip: ₦1,500 minimum", r.json?.data?.fee);
r = await call("POST", "/partner/v1/deliveries", { key: testKey, body: { quoteId: mq.quoteId, recipient: { name: "Aisha Musa", phone: "08077777777" } }, headers: { "Idempotency-Key": "KANO-1" } });
check(r.status === 201 && r.json.data.fee.amount === mq.fee.amount, "order keeps the quoted Kano fee", r.json);
const { default: TestDelivery } = await imp("models/partnerTestDelivery.model.js");
const kd = await TestDelivery.findById(r.json.data.id).lean();
check(kd?.fare?.breakdown?.city === "kano" && kd.fare.breakdown.totalFare === mq.fee.amount && typeof kd.fare.breakdown.calculatedFare === "number" && typeof kd.fare.breakdown.minimumAdjustment === "number", "the delivery records the calculated fare, minimum adjustment and final fare", kd?.fare);
r = await call("GET", "/merchant/pricing", { token: mt });
check(r.status === 200 && r.json.data.rateCards?.some((c) => c.city === "kano" && c.minimumFare === 1500), "merchants see the Kano rates in the portal", r.json);

console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}`);
await new Promise((res) => setTimeout(res, 1000)); // let queued change-stream syncs finish
server.close();
hook.close();
fakeFlw.close();
await mongoose.disconnect();
await repl.stop();
process.exit(failures ? 1 : 0);
