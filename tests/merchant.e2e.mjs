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
check(!!r.json.data.codes?.pickup?.code && !!r.json.data.codes?.dropoff?.code, "codes returned on create");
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
const pickupCode = r.json.data.codes.pickup.code;
const dropoffCode = r.json.data.codes.dropoff.code;
let d = await Delivery.findById(ldId).lean();
check(d.payment.status === "paid" && d.payment.method === "merchant_billed" && d.fare.totalFare === lq.fee.amount, "delivery is payable, fee locked", d.payment);
check(d.dispatch?.notifiedDriverIds?.some((x) => String(x) === String(rider._id)), "rider offered the job in wave 1", d.dispatch);
let pay = await Payment.findOne({ deliveryId: ldId }).lean();
check(pay?.status === "successful" && pay.paymentMethod === "merchant_billed", "merchant_billed payment created", pay);

r = await call("GET", "/deliveries/driver/nearby?lat=" + (PICKUP.lat + 0.005) + "&lng=" + (PICKUP.lng + 0.005), { token: rt });
const listed = JSON.stringify(r.json).includes(ldId);
check(r.status === 200 && listed, "rider sees it in nearby requests", r.json);
r = await call("POST", `/deliveries/${ldId}/accept`, { token: rt });
check(r.status === 200, "rider accepts", r.json);
r = await call("POST", `/deliveries/${ldId}/start`, { token: rt, body: { code: pickupCode } });
check(r.status === 200, "rider picks up with the pickup code", r.json);
r = await call("POST", `/deliveries/${ldId}/complete`, { token: rt, body: { code: dropoffCode } });
check(r.status === 200, "rider delivers with the drop-off code", r.json);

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
check(r.status === 200 && Number(appFare) === lq.fee.amount, "app fare equals merchant quote for the same trip", { status: r.status, appFare, quote: lq.fee.amount });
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
check(r.status === 200 && r.json.data.length === 3 && r.json.pagination.total === 3, "portal lists the merchant's payments", r.json);
r = await call("GET", `/admin/partners/${partner._id}/payments?status=successful`, { token: at });
check(r.status === 200 && r.json.data.length === 2, "admin sees successful online payments", r.json);
r = await call("GET", "/merchant/billing/ledger?type=settlement", { token: mt });
check(r.json.data.some((e) => e.paymentReference === ref1 && e.description === "Online payment"), "statement shows the online payment", r.json.data);
await call("POST", `/partner/v1/deliveries/${ld4}/cancel`, { key: liveKey, body: { reason: "test done" } });

console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}`);
await new Promise((res) => setTimeout(res, 1000)); // let queued change-stream syncs finish
server.close();
hook.close();
fakeFlw.close();
await mongoose.disconnect();
await repl.stop();
process.exit(failures ? 1 : 0);
