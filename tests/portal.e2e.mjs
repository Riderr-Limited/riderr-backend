// tests/portal.e2e.mjs
// End-to-end check of the developer portal (DEVELOPER_PORTAL_API.md) and the
// admin merchant screens (ADMIN_API.md §15), alongside merchant.e2e.mjs, against a throwaway
// MongoDB replica set: the real app, real routes, real rider endpoints.
// Needs no database, .env or outside keys (Flutterwave, Twilio, Google).
//
//   npm run test:portal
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

const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "test-secret",
  JWT_REFRESH_SECRET: "test-refresh",
  MERCHANT_WEBHOOK_ALLOW_HTTP: "true",
  PLATFORM_FEE_PERCENTAGE: "10",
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

process.env.DEVELOPER_PORTAL_URL = "https://developers.riderr.ng";
const sim = (key, id, status) => call("POST", `/partner/v1/test/deliveries/${id}/simulate`, { key, body: { status } });

console.log("\nA. Sign-up edge cases");
let r = await call("POST", "/merchant/signup", { body: { businessName: "Shop", contactName: "Bo Ba", email: "bad", phone: "08012345670", password: "password123" } });
check(r.status === 400 && r.json.code === "VALIDATION_FAILED", "bad email refused", r.json);
r = await call("POST", "/merchant/signup", { body: { businessName: "Shop", contactName: "Bo Ba", email: "bo@shop.test", phone: "08012345670", password: "short" } });
check(r.status === 400, "short password refused", r.json);
r = await call("POST", "/merchant/signup", { body: { businessName: "Shop", contactName: "Bo Ba", email: "bo@shop.test", phone: "08012345670", password: "password123", website: "shop.com" } });
check(r.status === 400, "website without https refused", r.json);
r = await call("POST", "/merchant/signup", { body: { businessName: "Bo Shop", contactName: "Bo Ba", email: "Bo@Shop.test", phone: "08012345670", password: "password123", website: "https://bo.shop", businessAddress: "2 Road, Lagos", cacNumber: "RC1" } });
check(r.status === 201 && !r.json.data.accessToken, "signup ok, no tokens until verified", r.json);
check(r.json.data.user.email === "bo@shop.test", "email stored lowercase");

console.log("\nB. Unverified merchant");
let mt = await login("bo@shop.test", "password123");
check(!!mt, "unverified merchant can still log in");
r = await call("GET", "/merchant/account", { token: mt });
check(r.status === 200 && r.json.data.emailVerified === false && r.json.data.onboarding.nextStep === "verify_email", "account shows verify_email as next step", r.json?.data?.onboarding);
r = await call("POST", "/merchant/keys/test/roll", { token: mt });
check(r.status === 403 && r.json.code === "EMAIL_NOT_VERIFIED", "keys blocked until email verified", r.json);
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: HOOK_URL } });
check(r.status === 403 && r.json.code === "EMAIL_NOT_VERIFIED", "webhooks blocked until email verified", r.json);
const bo = await User.findOne({ email: "bo@shop.test" }).select("+emailVerificationToken");
r = await call("POST", "/auth/verify-email", { body: { email: "bo@shop.test", token: bo.emailVerificationToken } });
check(r.status === 200, "verify email", r.json);
mt = await login("bo@shop.test", "password123");

console.log("\nC. Account + locations");
r = await call("PUT", "/merchant/account", { token: mt, body: { businessName: "Bo Shop Ltd", contactPhone: "08012345671" } });
check(r.status === 200 && r.json.data.businessName === "Bo Shop Ltd", "account update", r.json);
r = await call("PUT", "/merchant/account", { token: mt, body: { website: "not a url" } });
check(r.status === 400, "bad website refused on update", r.json);
r = await call("POST", "/merchant/pickup-locations", { token: mt, body: { name: "A", address: "1 Allen Avenue, Ikeja, Lagos", lat: 6.6018, lng: 3.3515, contactPhone: "08031112222" } });
const locA = r.json.data.id;
check(r.status === 201 && r.json.data.isDefault, "first location is default");
r = await call("POST", "/merchant/pickup-locations", { token: mt, body: { name: "B", address: "Yaba, Lagos", lat: 6.5095, lng: 3.3711, contactPhone: "08031112223", isDefault: true } });
const locB = r.json.data.id;
r = await call("GET", "/merchant/pickup-locations", { token: mt });
check(r.json.data.filter((l) => l.isDefault).length === 1 && r.json.data.find((l) => l.isDefault).id === locB, "only one default; new one wins", r.json.data);
r = await call("PUT", `/merchant/pickup-locations/${locA}`, { token: mt, body: { instructions: "Back door" } });
check(r.status === 200 && r.json.data.instructions === "Back door", "edit location", r.json);
r = await call("POST", "/merchant/pickup-locations", { token: mt, body: { name: "C", address: "x", lat: 999, lng: 3, contactPhone: "08031112223" } });
check(r.status === 400, "bad coordinates refused", r.json);
r = await call("DELETE", `/merchant/pickup-locations/${locB}`, { token: mt });
r = await call("GET", "/merchant/pickup-locations", { token: mt });
check(r.json.data.length === 1 && r.json.data[0].id === locA && r.json.data[0].isDefault, "deleting the default makes another default", r.json.data);
r = await call("PUT", `/merchant/pickup-locations/000000000000000000000000`, { token: mt, body: { name: "x" } });
check(r.status === 404 && r.json.code === "PICKUP_LOCATION_NOT_FOUND", "unknown location 404", r.json);

console.log("\nD. Keys");
r = await call("POST", "/merchant/keys/test/roll", { token: mt });
const k1 = r.json.data.secretKey;
r = await call("GET", "/merchant/keys", { token: mt });
check(r.json.data.test && !JSON.stringify(r.json.data).includes(k1) && r.json.data.test.last4 === k1.slice(-4), "key list is masked", r.json.data);
r = await call("GET", "/partner/v1/me", { key: k1 });
check(r.status === 200 && r.json.data.livemode === false, "test key works on Merchant API", r.json);
r = await call("POST", "/merchant/keys/test/roll", { token: mt });
const k2 = r.json.data.secretKey;
r = await call("GET", "/partner/v1/me", { key: k1 });
check(r.status === 401 && r.json.code === "INVALID_API_KEY" && /replaced/.test(r.json.message), "old key rejected with 'replaced' after roll", r.json);
r = await call("GET", "/partner/v1/me", { key: k2 });
check(r.status === 200, "new key works");
r = await call("POST", "/merchant/keys/bogus/roll", { token: mt });
check(r.status === 400 && r.json.code === "INVALID_MODE", "bad mode refused", r.json);
r = await call("GET", "/partner/v1/me", { key: k2, headers: { Origin: "https://evil.example" } });
check(r.status !== 200, "Merchant API refuses browser calls from unknown sites", r.status);

console.log("\nE. Portal quote + deliveries");
r = await call("POST", "/merchant/quotes", { token: mt, body: { dropoff: DROPOFF } });
check(r.status === 201 && r.json.data.livemode === false && r.json.data.fee.amount > 0, "portal fee calculator (test quote)", r.json);
const portalFee = r.json.data.fee.amount;
r = await call("POST", "/partner/v1/quotes", { key: k2, body: { dropoff: DROPOFF } });
check(r.json.data.fee.amount === portalFee, "portal calculator = API quote fee");
let q = r.json.data;
r = await call("POST", "/partner/v1/deliveries", { key: k2, body: { quoteId: q.quoteId, merchantOrderRef: "BO-1", recipient: { name: "Ola K", phone: "08077777777" } }, headers: { "Idempotency-Key": "BO-1" } });
const d1 = r.json.data.id;
r = await call("GET", "/merchant/deliveries?mode=test", { token: mt });
check(r.status === 200 && r.json.data.some((d) => d.id === d1) && r.json.pagination, "portal lists test deliveries", r.json);
r = await call("GET", "/merchant/deliveries?mode=live", { token: mt });
check(r.status === 200 && r.json.data.length === 0, "test deliveries not in live list");
r = await call("GET", "/merchant/deliveries?mode=test&merchantOrderRef=BO-1", { token: mt });
check(r.json.data.length === 1, "search by order ref");
r = await call("GET", `/merchant/deliveries/${d1}?mode=test`, { token: mt });
check(r.status === 200 && r.json.data.status === "searching", "portal delivery detail", r.json);
r = await call("GET", `/merchant/deliveries/${d1}?mode=live`, { token: mt });
check(r.status === 404, "test delivery hidden in live mode", r.json);
r = await call("GET", `/merchant/deliveries/${d1}/codes?mode=test`, { token: mt });
check(r.status === 200 && !r.json.data.pickup && r.json.data.dropoff?.code && r.json.data.dropoff?.qr, "portal shows the delivery code and QR (no pickup code)", r.json);
await sim(k2, d1, "assigned");
r = await call("POST", `/merchant/deliveries/${d1}/cancel?mode=test`, { token: mt, body: { reason: "test" } });
check(r.status === 200 && r.json.data.status === "cancelled" && r.json.data.cancellation.fee === Math.round(portalFee * 0.1 * 100) / 100, "portal cancel after assigned costs 10%", r.json?.data?.cancellation);
r = await call("POST", `/merchant/deliveries/${d1}/cancel?mode=test`, { token: mt, body: { reason: "again" } });
check(r.status === 409, "can't cancel twice", r.json);
r = await call("GET", "/merchant/billing?mode=test", { token: mt });
check(r.status === 200 && r.json.data.owed === 0, "billing stays 0 in test mode", r.json);
r = await call("GET", "/merchant/billing/ledger", { token: mt });
check(r.status === 200 && Array.isArray(r.json.data) && r.json.data.length === 0, "ledger empty (test not charged)", r.json);

console.log("\nF. Webhook tools");
r = await call("POST", "/merchant/webhooks/test/test", { token: mt });
check(r.status === 400 && r.json.code === "WEBHOOK_NOT_SET", "test ping needs a URL", r.json);
delete process.env.MERCHANT_WEBHOOK_ALLOW_HTTP;
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: "http://example.com/x" } });
check(r.status === 400, "http:// refused (production rule)", r.json);
process.env.MERCHANT_WEBHOOK_ALLOW_HTTP = "true";
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: HOOK_URL } });
const s1 = r.json.data.signingSecret;
check(r.status === 200 && s1?.startsWith("whsec_"), "webhook set, secret once", r.json);
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: HOOK_URL } });
check(r.status === 200 && !r.json.data.signingSecret, "secret not shown again on update");
received.length = 0;
r = await call("POST", "/merchant/webhooks/test/test", { token: mt });
check(r.status === 200 && r.json.data.delivered === true, "test ping delivered", r.json);
const ping = received.find((x) => x.body.includes('"ping"'));
check(!!ping, "receiver got ping");
const crypto2 = await import("crypto");
const sig = ping && (ping.headers["riderr-signature"] || "");
const parts = Object.fromEntries(sig.split(",").map((x) => x.split("=")));
const expect = crypto2.createHmac("sha256", s1).update(`${parts.t}.${ping?.body}`).digest("hex");
check(parts.v1 === expect && Math.abs(Date.now() / 1000 - Number(parts.t)) < 60, "ping signed with the secret exactly as MERCHANT_API.md says", { sig });
r = await call("POST", "/merchant/webhooks/test/secret", { token: mt });
check(r.status < 300 && r.json.data.signingSecret && r.json.data.signingSecret !== s1, "secret rolled", { status: r.status, body: r.json });
receiverStatus = 500;
q = (await call("POST", "/partner/v1/quotes", { key: k2, body: { dropoff: DROPOFF } })).json.data;
const d2 = (await call("POST", "/partner/v1/deliveries", { key: k2, body: { quoteId: q.quoteId, recipient: { name: "Ola K", phone: "08077777777" } }, headers: { "Idempotency-Key": "BO-2" } })).json.data.id;
await sim(k2, d2, "assigned");
await processWebhookQueue();
r = await call("GET", "/merchant/webhooks/events?mode=test", { token: mt });
const ev = r.json.data.find((e) => e.deliveryId === d2);
check(ev && ev.status === "pending" && ev.lastResponseStatus === 500 && ev.attempts === 1, "failed webhook is retried later, shown in log", ev);
receiverStatus = 200;
r = await call("POST", `/merchant/webhooks/events/${ev.id}/resend`, { token: mt });
check(r.status === 200, "resend queued", r.json);
await processWebhookQueue();
r = await call("GET", `/merchant/webhooks/events?mode=test&deliveryId=${d2}`, { token: mt });
check(r.json.data[0]?.status === "delivered", "resent event delivered", r.json.data[0]);
r = await call("POST", `/merchant/webhooks/events/evt_doesnotexist/resend`, { token: mt });
check(r.status === 404 || r.status === 400, "unknown event refused", r.json);
r = await call("PUT", "/merchant/webhooks/test", { token: mt, body: { url: null } });
check(r.status === 200, "webhook removed");
await sim(k2, d2, "picked_up");
await processWebhookQueue();
r = await call("GET", `/merchant/webhooks/events?mode=test&deliveryId=${d2}`, { token: mt });
check(r.json.data.some((e) => e.type === "delivery.picked_up" && e.status === "no_endpoint"), "no URL -> no_endpoint", r.json.data);

console.log("\nG. Admin merchant screens");
const admin = await User.create({ name: "Admin", email: "admin@riderr.test", phone: "08000000077", password: await bcrypt.hash("password123", 10), role: "admin", isVerified: true });
const at = await login("admin@riderr.test", "password123");
const partner = await Partner.findOne({ contactEmail: "bo@shop.test" });
const pid = String(partner._id);
r = await call("GET", "/admin/partners?status=pending_review&search=bo", { token: at });
check(r.status === 200 && r.json.data.some((p) => p.id === pid) && r.json.pagination, "admin list + search", r.json);
r = await call("GET", `/admin/partners/${pid}`, { token: at });
check(r.status === 200 && r.json.data.owner?.email === "bo@shop.test" && r.json.data.billing, "admin detail with owner + billing", r.json);
r = await call("GET", "/admin/partners", { token: mt });
check(r.status === 403, "merchant can't use admin endpoints");
r = await call("PATCH", `/admin/partners/${pid}/reject`, { token: at, body: {} });
check(r.status === 400, "reject needs a reason", r.json);
r = await call("PATCH", `/admin/partners/${pid}/approve`, { token: at, body: { creditLimit: 5000, note: "ok" } });
check(r.status === 200 && r.json.data.status === "active", "approve", r.json);
r = await call("PATCH", `/admin/partners/${pid}/approve`, { token: at, body: {} });
check(r.status === 409 && r.json.code === "ALREADY_ACTIVE", "approve twice -> 409", r.json);
r = await call("POST", "/merchant/keys/live/roll", { token: mt });
const lk = r.json.data?.secretKey;
check(r.status === 201 && lk?.startsWith("sk_live_"), "live key after approval", r.json);
r = await call("GET", "/partner/v1/me", { key: lk });
check(r.status === 200 && r.json.data.livemode === true, "live key works");
r = await call("POST", `/partner/v1/test/deliveries/${d2}/simulate`, { key: lk, body: { status: "delivered" } });
check(r.status === 403 || r.status === 404, "simulate refused with live key", r.json);
r = await call("PATCH", `/admin/partners/${pid}/credit-limit`, { token: at, body: { creditLimit: -5 } });
check(r.status === 400, "negative credit limit refused", r.json);
r = await call("POST", `/admin/partners/${pid}/settlements`, { token: at, body: { amount: 0 } });
check(r.status === 400, "settlement must be > 0", r.json);
r = await call("POST", `/admin/partners/${pid}/adjustments`, { token: at, body: { amount: 300, note: "manual" } });
check(r.status === 201 || r.status === 200, "adjustment added", r.json);
r = await call("POST", `/admin/partners/${pid}/settlements`, { token: at, body: { amount: 300, paymentReference: "TRF-1" } });
check((r.status === 201 || r.status === 200) && r.json.data.billing.owed === 0, "settlement clears balance", r.json);
r = await call("GET", `/admin/partners/${pid}/ledger`, { token: at });
check(r.status === 200 && r.json.data.entries.length === 2, "admin ledger", r.json);
r = await call("GET", "/merchant/billing/ledger?type=settlement", { token: mt });
check(r.status === 200 && r.json.data.length === 1 && r.json.data[0].paymentReference === "TRF-1", "merchant sees settlement in ledger", r.json);
r = await call("GET", "/admin/partners/billing/summary", { token: at });
check(r.status === 200 && typeof r.json.data.totalOwed === "number", "billing summary", r.json);
r = await call("GET", `/admin/partners/${pid}/webhook-events?mode=test`, { token: at });
check(r.status === 200 && r.json.data.length > 0, "admin webhook log", r.json);
r = await call("PATCH", `/admin/partners/${pid}/suspend`, { token: at, body: { reason: "testing" } });
check(r.status === 200 && r.json.data.status === "suspended", "suspend", r.json);
r = await call("GET", "/partner/v1/me", { key: k2 });
check(r.status === 403 && r.json.code === "MERCHANT_SUSPENDED", "suspended: test key stops", r.json);
r = await call("GET", "/partner/v1/me", { key: lk });
check(r.status === 403, "suspended: live key stops", r.json);
r = await call("GET", "/merchant/account", { token: mt });
check(r.status === 200 && r.json.data.status === "suspended" && r.json.data.suspendedReason === "testing", "portal still opens and shows reason", r.json.data);
r = await call("PATCH", `/admin/partners/${pid}/activate`, { token: at, body: {} });
check(r.status === 200 && r.json.data.status === "active", "reactivate", r.json);
r = await call("GET", "/partner/v1/me", { key: lk });
check(r.status === 200, "keys work again after reactivation");

console.log("\nH. CORS for the deployed portal");
const pre = async (origin) => (await fetch(BASE + "/merchant/account", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization,content-type" } }));
let c = await pre("https://developers.riderr.ng");
check(c.headers.get("access-control-allow-origin") === "https://developers.riderr.ng", "portal origin from DEVELOPER_PORTAL_URL allowed", c.status);
c = await pre("http://localhost:5173");
check(c.headers.get("access-control-allow-origin") === "http://localhost:5173", "local Vite portal allowed");
c = await pre("https://evil.example");
check(!c.headers.get("access-control-allow-origin"), "unknown site not allowed");

console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
await mongoose.disconnect().catch(() => {});
server.close(); hook.close(); await repl.stop();
process.exit(failures ? 1 : 0);
