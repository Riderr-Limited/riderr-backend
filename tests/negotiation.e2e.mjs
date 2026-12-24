// tests/negotiation.e2e.mjs
// End-to-end check of negotiated delivery prices (customer app): the customer
// names a price, riders accept or counter, the customer picks a rider, pays the
// agreed price, and the rider is assigned. Throwaway MongoDB replica set, the
// real app and routes, and a stand-in for Flutterwave. See TESTING.md.
//
//   node tests/negotiation.e2e.mjs
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import http from "http";
import path from "path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(ROOT, "package.json"));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);

let failures = 0;
const check = (cond, label, extra) => {
  if (cond) console.log("  ok  ", label);
  else { failures++; console.log("  FAIL", label, extra !== undefined ? JSON.stringify(extra).slice(0, 700) : ""); }
};

// Flutterwave stand-in: checkout links and verify by reference.
const flw = { paid: new Map() };
const fakeFlw = http.createServer((rq, rs) => {
  let body = "";
  rq.on("data", (c) => (body += c));
  rq.on("end", () => {
    rs.setHeader("Content-Type", "application/json");
    const u = new URL(rq.url, "http://x");
    if (rq.method === "POST" && u.pathname === "/payments") {
      const b = JSON.parse(body);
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
const { expireUnpaidDeliveries } = await imp("jobs/autoExpireDeliveries.js");
const { processDispatchQueue } = await imp("services/dispatch/dispatch.service.js");
const { expireNegotiations, assignPaidNegotiations } = await imp("services/delivery/negotiation.service.js");
const { computeFare, DEFAULT_CARDS } = await imp("services/pricing/fareEngine.js");
const { riderShare, customerPriceFor } = await imp("services/rider/riderMoney.js");
const { default: Notification } = await imp("models/notification.model.js");
for (const m of mongoose.modelNames()) await mongoose.model(m).init();

const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/api`;

const call = async (method, url, { token, body } = {}) => {
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
};
const login = async (email, password) => (await call("POST", "/auth/login", { body: { email, password } })).json?.data?.accessToken;
const payWebhook = (ref) => fetch(`${BASE}/payments/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "verif-hash": "test-flw-hash" }, body: JSON.stringify({ event: "charge.completed", data: { tx_ref: ref, status: "successful" } }) });

// Kano: Kabuga to Zoo Road.
const KABUGA = { lat: 11.989, lng: 8.478 };
const ZOO_ROAD = { lat: 11.968, lng: 8.539 };
const booking = (extra = {}) => ({
  pickupLat: KABUGA.lat, pickupLng: KABUGA.lng, pickupAddress: "Kabuga, Kano", pickupName: "Kabuga", pickupPhone: "08031112222",
  dropoffLat: ZOO_ROAD.lat, dropoffLng: ZOO_ROAD.lng, dropoffAddress: "Zoo Road, Kano",
  recipientName: "Aisha Musa", recipientPhone: "08077777777", itemType: "parcel", itemWeight: 1, paymentMethod: "checkout", ...extra,
});

const hash = await bcrypt.hash("password1", 10);
const makeCustomer = async (n) => {
  await User.create({ role: "customer", name: `Customer ${n}`, email: `c${n}@c.test`, phone: `0804000000${n}`, password: hash, isVerified: true });
  return login(`c${n}@c.test`, "password1");
};
const makeRider = async (n, { rating = 4.5, offsetKm = 0.5 } = {}) => {
  const u = await User.create({ role: "driver", name: `Rider ${n}`, email: `r${n}@r.test`, phone: `0806000000${n}`, password: hash, isVerified: true, emailVerifiedAt: new Date() });
  const lat = KABUGA.lat + offsetKm / 111;
  const d = await Driver.create({
    userId: u._id, onboardingType: "individual", kyc: { status: "approved" }, vehicleType: "bike", vehicleColor: "Red", plateNumber: `KAN${n}00AB`,
    isOnline: true, isAvailable: true, isVerified: true, approvalStatus: "approved", currentStatus: "online",
    location: { type: "Point", coordinates: [KABUGA.lng, lat] }, currentLocation: { lat, lng: KABUGA.lng, updatedAt: new Date() },
    rating: { average: rating, totalRatings: 20 },
    bankDetails: { accountName: `RIDER ${n}`, accountNumber: `012345678${n}`, bankName: "Test Bank", bankCode: "058", verified: true },
  });
  await User.updateOne({ _id: u._id }, { $set: { driverId: d._id } });
  return { user: u, driver: d, token: await login(`r${n}@r.test`, "password1") };
};

const ct = await makeCustomer(1);
const ct2 = await makeCustomer(2);
const A = await makeRider(1, { rating: 4.9, offsetKm: 1 });
const B = await makeRider(2, { rating: 4.2, offsetKm: 0.3 });
const C = await makeRider(3, { rating: 4.6, offsetKm: 2 });

// ---------------------------------------------------------------------------
console.log("\n1. Recommended fare and offer limits");
let r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: KABUGA.lat, pickupLng: KABUGA.lng, dropoffLat: ZOO_ROAD.lat, dropoffLng: ZOO_ROAD.lng } });
const lim = r.json?.data?.negotiation;
const rec = r.json?.data?.fare?.totalFare;
const expectedMin = Math.max(1500, Math.ceil(rec * 0.7));
check(r.status === 200 && lim && lim.recommendedFare === rec && lim.cityMinimum === 1500 && lim.minOffer === expectedMin && lim.maxOffer === Math.floor(rec * 2), "calculate-fare returns the recommended fare and the offer limits", lim);
check(rec === computeFare(DEFAULT_CARDS[0], { km: r.json.data.fare.breakdown.distanceKm, traffic: r.json.data.fare.breakdown.trafficLevel }).totalFare, "recommended fare comes from the Kano fare engine", { rec });

console.log("\n2. The customer books with their own price");
r = await call("POST", "/deliveries/request", { token: ct, body: booking({ negotiate: true, offerAmount: 1000 }) });
check(r.status === 400 && r.json.code === "OFFER_TOO_LOW" && r.json.minOffer === lim.minOffer, "offer below the minimum refused", r.json);
r = await call("POST", "/deliveries/request", { token: ct, body: booking({ negotiate: true, offerAmount: lim.maxOffer + 1 }) });
check(r.status === 400 && r.json.code === "OFFER_TOO_HIGH", "offer above the maximum refused", r.json);
r = await call("POST", "/deliveries/request", { token: ct, body: booking({ negotiate: true, offerAmount: lim.minOffer, scheduledFor: new Date(Date.now() + 86400000).toISOString() }) });
check(r.status === 400 && r.json.code === "NEGOTIATION_NOT_SCHEDULED", "no negotiation for scheduled deliveries", r.json);
const myOffer = lim.minOffer;
r = await call("POST", "/deliveries/request", { token: ct, body: booking({ negotiate: true, offerAmount: myOffer }) });
const dId = r.json?.data?.deliveryId;
check(r.status === 201 && r.json.data.nextAction === "wait_for_offers" && r.json.data.requiresPayment === false && r.json.data.negotiation.customerOffer === myOffer && r.json.data.negotiation.status === "open" && r.json.data.ridersNotified === 3, "negotiated booking sent to riders before payment", r.json);
let d = await Delivery.findById(dId).lean();
check(d.fare.totalFare === myOffer && d.negotiation.recommendedFare === rec && d.paymentExpiresAt === null && d.payment.status === "pending_payment", "delivery shows the customer's price; no payment window yet", { fare: d.fare.totalFare, n: d.negotiation, exp: d.paymentExpiresAt });
check((await Payment.countDocuments({ deliveryId: dId })) === 0, "no payment created until a price is agreed");
await expireUnpaidDeliveries();
check((await Delivery.findById(dId).lean()).status === "created", "the unpaid-delivery job leaves it alone while riders offer");

console.log("\n3. Riders accept or counter");
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
const listed = (r.json?.data?.deliveries || r.json?.data || []).find?.((x) => String(x._id) === String(dId));
const mine = riderShare(myOffer);
check(r.status === 200 && listed?.negotiable === true && listed.negotiation?.customerOffer === mine && listed.negotiation.minOffer === riderShare(lim.minOffer) && listed.negotiation.maxOffer === riderShare(lim.maxOffer), "riders see what they'd receive at the customer's price (not the price itself)", listed || r.json);
check(listed?.fare?.totalFare === mine && listed.fare.youReceive === mine && !listed.fare.breakdown && !("platformFee" in (listed.fare || {})), "rider's fare is their share only: no breakdown or Riderr charges", listed?.fare);
const riderNote = await Notification.findOne({ userId: A.user._id, subType: "delivery_request" }).sort({ createdAt: -1 }).lean();
check(riderNote && riderNote.message.includes(`You receive: ₦${mine.toLocaleString()}`) && !riderNote.message.includes(myOffer.toLocaleString()), "new-request push shows what the rider receives", riderNote?.message);
r = await call("GET", "/notifications", { token: A.token });
check(!JSON.stringify(r.json || {}).includes(`"youReceive":${riderShare(mine)}`), "rider share isn't reduced twice when reading notifications");
r = await call("POST", `/deliveries/${dId}/accept`, { token: A.token });
check(r.status === 409 && r.json.code === "NEGOTIATED_USE_OFFERS", "instant accept refused: riders make offers", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: A.token, body: { action: "accept" } });
check(r.status === 201 && r.json.data.offer.type === "accept" && r.json.data.offer.amount === mine && r.json.data.offer.status === "pending", "rider A accepts (shown as what they receive)", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: B.token, body: { action: "counter", amount: riderShare(lim.maxOffer) + 1 } });
check(r.status === 400 && r.json.code === "OFFER_TOO_HIGH" && r.json.maxOffer === riderShare(lim.maxOffer) && !r.json.message.includes(lim.maxOffer.toLocaleString()), "counter above the maximum refused (limit given as rider share)", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: B.token, body: { action: "counter", amount: 100 } });
check(r.status === 400 && r.json.code === "OFFER_TOO_LOW", "counter below the minimum refused", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: B.token, body: { action: "counter", amount: mine } });
check(r.status === 400 && r.json.code === "VALIDATION_FAILED", "a counter equal to the customer's price must use accept", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: B.token, body: { action: "counter", amount: mine + 360 } });
check(r.status === 201 && r.json.data.offer.type === "counter" && r.json.data.offer.amount === mine + 360, "rider B counters with what they want to receive", r.json);
const bShare = mine + 275;
const bPrice = customerPriceFor(bShare);
r = await call("POST", `/deliveries/${dId}/offers`, { token: B.token, body: { action: "counter", amount: bShare } });
check(r.status === 201 && r.json.data.offer.amount === bShare && riderShare(bPrice) === bShare, "rider B lowers their counter (replaces the first)", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: C.token, body: { action: "counter", amount: mine + 180 } });
const cOffer = r.json?.data?.offer;
check(r.status === 201, "rider C counters", r.json);
r = await call("DELETE", `/deliveries/${dId}/offers/mine`, { token: C.token });
check(r.status === 200 && r.json.data.withdrawn, "rider C withdraws", r.json);
r = await call("DELETE", `/deliveries/${dId}/offers/mine`, { token: C.token });
check(r.status === 404 && r.json.code === "OFFER_NOT_FOUND", "nothing left to withdraw", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: ct, body: { action: "accept" } });
check(r.status === 403, "customers can't make rider offers", r.status);
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
check(!JSON.stringify(r.json).includes(`"amount":${bShare}`) && !JSON.stringify(r.json).includes(`"amount":${bPrice}`), "riders never see other riders' prices");
r = await call("GET", `/deliveries/${dId}`, { token: A.token });
check(!JSON.stringify(r.json || {}).includes(`"amount":${bPrice}`) && !JSON.stringify(r.json || {}).includes(`"amount":${bShare}`), "delivery details don't include the offers either");
check(r.json?.data && !JSON.stringify(r.json).includes(`"totalFare":${myOffer}`) && !JSON.stringify(r.json).includes("platformFee"), "delivery details show the rider share, not the customer's price", r.json?.data?.fare || r.json?.data?.delivery?.fare);

console.log("\n4. The customer compares offers");
r = await call("GET", `/deliveries/${dId}/offers`, { token: ct });
const offers = r.json?.data?.offers || [];
check(r.status === 200 && offers.length === 2 && offers[0].amount === myOffer && offers[0].rider?.name === "Rider 1" && offers[1].amount === bPrice && offers[1].rider?.name === "Rider 2", "customer sees full prices: two live offers, cheapest first (withdrawn one hidden)", r.json);
check(offers[0].rider.rating === 4.9 && offers[0].rider.vehicle.plateNumber === "KAN100AB" && offers[0].rider.distanceToPickupKm > 0 && offers[0].rider.etaMinutes >= 1 && offers[1].differenceFromYourOffer === bPrice - myOffer, "each offer shows rating, vehicle, distance and arrival time", offers);
r = await call("GET", `/deliveries/${dId}/offers`, { token: ct2 });
check(r.status === 404, "another customer can't see them", r.json);
r = await call("PATCH", `/deliveries/${dId}/negotiation`, { token: ct, body: { offerAmount: 50 } });
check(r.status === 400 && r.json.code === "OFFER_TOO_LOW", "customer can't lower below the minimum", r.json);
r = await call("PATCH", `/deliveries/${dId}/negotiation`, { token: ct, body: { offerAmount: myOffer + 100 } });
check(r.status === 200 && r.json.data.customerOffer === myOffer + 100 && (await Delivery.findById(dId).lean()).fare.totalFare === myOffer + 100, "customer raises their price", r.json);
r = await call("POST", `/deliveries/${dId}/offers/${cOffer.id}/select`, { token: ct });
check(r.status === 409 && r.json.code === "OFFER_UNAVAILABLE", "a withdrawn offer can't be chosen", r.json);

console.log("\n5. The customer chooses rider B and pays the agreed price");
const bOffer = offers[1];
r = await call("POST", `/deliveries/${dId}/offers/${bOffer.id}/select`, { token: ct });
const sel = r.json?.data;
check(r.status === 200 && sel.agreedFare === bPrice && sel.nextAction === "open_checkout" && sel.payment.amount === bPrice && sel.negotiation.status === "awaiting_payment", "rider chosen: customer pays the agreed price", r.json);
const chosenNote = await Notification.findOne({ userId: B.user._id, subType: "offer_selected" }).lean();
check(chosenNote?.message.includes(`₦${bShare.toLocaleString()}`) && !chosenNote.message.includes(bPrice.toLocaleString()), "chosen rider is told what they'll receive", chosenNote?.message);
d = await Delivery.findById(dId).select("+negotiation.offers").lean();
const st = Object.fromEntries(d.negotiation.offers.map((o) => [String(o.driverId), o.status]));
check(d.fare.totalFare === bPrice && d.status === "created" && !d.driverId && d.paymentExpiresAt > new Date() && st[String(B.driver._id)] === "selected" && st[String(A.driver._id)] === "declined" && st[String(C.driver._id)] === "withdrawn", "price agreed, rider held, others declined", { fare: d.fare.totalFare, st });
const pay = await Payment.findOne({ deliveryId: dId }).lean();
check(pay?.amount === bPrice && pay.status === "pending" && pay.companyAmount === bShare, "payment for the agreed price; the rider's payout is exactly their counter", pay);
r = await call("POST", `/deliveries/${dId}/offers/${offers[0].id}/select`, { token: ct });
check(r.status === 409 && r.json.code === "NEGOTIATION_CLOSED", "can't choose a second rider", r.json);
r = await call("POST", `/deliveries/${dId}/offers`, { token: A.token, body: { action: "counter", amount: mine + 50 } });
check(r.status === 409 && r.json.code === "NEGOTIATION_CLOSED", "no more offers once a rider is chosen", r.json);
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
check(!JSON.stringify(r.json).includes(String(dId)), "it leaves the other riders' lists");
r = await call("POST", "/payments/checkout", { token: ct, body: { deliveryId: dId } });
check(r.status === 200 && r.json.data.amount === bPrice, "checkout charges the agreed price", r.json);
flw.paid.set(pay.paystackReference, bPrice);
await payWebhook(pay.paystackReference);
d = await Delivery.findById(dId).lean();
check(d.payment.status === "paid" && d.status === "assigned" && String(d.driverId) === String(B.driver._id) && d.negotiation.status === "agreed" && d.fare.totalFare === bPrice, "paid: rider B assigned at the agreed price", { status: d.status, driver: d.driverId, n: d.negotiation?.status });
const bDriver = await Driver.findById(B.driver._id).lean();
check(String(bDriver.currentDeliveryId) === String(dId) && bDriver.isAvailable === false, "rider B is on the job");
check(String((await Payment.findById(pay._id).lean()).driverId) === String(B.driver._id), "the payment is linked to rider B (for their payout)");
check((await assignPaidNegotiations()) === 0, "assignment happens once");
r = await call("GET", "/deliveries/driver/active", { token: B.token });
check(r.status === 200 && JSON.stringify(r.json).includes(String(dId)), "rider B sees it as their active job", r.json);
check(!JSON.stringify(r.json).includes(`"totalFare":${bPrice}`) && !JSON.stringify(r.json).includes("platformFee"), "active job shows the rider share only", r.json);
r = await call("GET", `/deliveries/${dId}`, { token: ct });
check(r.json?.data && JSON.stringify(r.json).includes(`"totalFare":${bPrice}`), "the customer still sees the full price", r.json?.data?.fare);

console.log("\n6. Nobody chosen in time");
r = await call("POST", "/deliveries/request", { token: ct2, body: booking({ negotiate: true }) });
const d2 = r.json?.data?.deliveryId;
check(r.status === 201 && r.json.data.negotiation.customerOffer === rec, "without offerAmount the customer offers the recommended fare", r.json?.data?.negotiation);
await Delivery.updateOne({ _id: d2 }, { $set: { "negotiation.expiresAt": new Date(Date.now() - 1000) } });
// Before the expiry job runs (or while an older server holds the job lease), riders no longer see it.
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
const stale = (r.json?.data?.deliveries || r.json?.data || []).find?.((x) => String(x._id) === String(d2));
check(r.status === 200 && !stale, "an expired request leaves riders' lists even before the expiry job runs", stale);
let ex = await expireNegotiations();
d = await Delivery.findById(d2).lean();
check(ex.cancelled === 1 && d.status === "cancelled" && d.negotiation.status === "expired", "request cancelled when nobody is chosen in time", ex);

console.log("\n7. Rider chosen but never paid");
r = await call("POST", "/deliveries/request", { token: ct2, body: booking({ negotiate: true }) });
const d3 = r.json?.data?.deliveryId;
r = await call("POST", `/deliveries/${d3}/offers`, { token: C.token, body: { action: "accept" } });
const c3 = r.json?.data?.offer;
r = await call("GET", `/deliveries/${d3}/offers`, { token: ct2 });
r = await call("POST", `/deliveries/${d3}/offers/${r.json.data.offers[0].id}/select`, { token: ct2 });
check(r.status === 200 && r.json.data.agreedFare === rec, "rider C chosen at the customer's price", r.json);
await Delivery.updateOne({ _id: d3 }, { $set: { paymentExpiresAt: new Date(Date.now() - 1000) } });
await expireUnpaidDeliveries();
ex = await expireNegotiations();
d = await Delivery.findById(d3).lean();
check(d.status === "cancelled" && d.negotiation.status === "expired" && ex.released === 1, "unpaid in time: cancelled and rider C released", { status: d.status, ex });
check((await Driver.findById(C.driver._id).lean()).isAvailable !== false, "rider C is free for other jobs");

console.log("\n8. Offers expire");
r = await call("POST", "/deliveries/request", { token: ct2, body: booking({ negotiate: true }) });
const d4 = r.json?.data?.deliveryId;
await call("POST", `/deliveries/${d4}/offers`, { token: C.token, body: { action: "accept" } });
await Delivery.updateOne({ _id: d4 }, { $set: { "negotiation.offers.0.expiresAt": new Date(Date.now() - 1000) } });
r = await call("GET", `/deliveries/${d4}/offers`, { token: ct2 });
check(r.status === 200 && r.json.data.offers.length === 0, "expired offers are no longer listed", r.json);
const rawOffer = (await Delivery.findById(d4).select("+negotiation.offers").lean()).negotiation.offers[0];
r = await call("POST", `/deliveries/${d4}/offers/${rawOffer._id}/select`, { token: ct2 });
check(r.status === 409 && r.json.code === "OFFER_EXPIRED", "an expired offer can't be chosen", r.json);

console.log("\n9. Fixed-price booking unchanged");
r = await call("POST", "/deliveries/request", { token: ct2, body: booking() });
check(r.status === 201 && r.json.data.nextAction === "open_checkout" && r.json.data.payment?.amount === rec && r.json.data.requiresPayment === true, "without negotiate: pay first, as before", r.json?.data);
const d5 = r.json?.data?.deliveryId;
r = await call("POST", `/deliveries/${d5}/offers`, { token: A.token, body: { action: "accept" } });
check(r.status === 400 && r.json.code === "NOT_NEGOTIATED", "fixed-price requests take no offers", r.json);
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
const p5 = await Payment.findOne({ deliveryId: d5 }).lean();
flw.paid.set(p5.paystackReference, p5.amount);
await payWebhook(p5.paystackReference);
await processDispatchQueue();
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
let fixed = (r.json?.data?.deliveries || r.json?.data || []).find?.((x) => String(x._id) === String(d5));
check(fixed && fixed.fare?.totalFare === riderShare(rec) && !fixed.fareBreakdown && !fixed.fare.breakdown, "fixed-price request: rider sees only their share", fixed?.fare);

console.log("\n10. Rider earnings show only what they receive");
await Payment.updateOne({ _id: pay._id }, { $set: { "metadata.payoutStatus": "available" } });
r = await call("GET", "/driver/earnings/history", { token: B.token });
const line = (r.json?.data?.items || []).find((x) => String(x.jobId) === String(dId));
check(r.status === 200 && line && line.earnings === bShare && !("fare" in line) && !("commission" in line), "earnings history: what the rider received, no fare or commission", line || r.json);
r = await call("GET", "/driver/earnings", { token: B.token });
check(r.status === 200 && !("fares" in (r.json?.data || {})) && !("commission" in (r.json?.data || {})) && !JSON.stringify(r.json).includes(`"fares"`), "earnings summary has no fares or commission totals", r.json?.data);
r = await call("GET", "/driver/dashboard", { token: B.token });
check(r.status === 200 && !JSON.stringify(r.json).includes(`"fares"`) && !JSON.stringify(r.json).includes("platformFee"), "dashboard has no fares or commission", r.status);
r = await call("GET", `/payments/driver-payments`, { token: B.token });
check(r.status !== 200 || (!JSON.stringify(r.json).includes("platformFee") && !JSON.stringify(r.json).includes(`"amount":${bPrice}`)), "rider payment list shows no Riderr fee or customer price", r.json);

console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}`);
server.close();
fakeFlw.close();
await mongoose.disconnect();
await repl.stop();
process.exit(failures ? 1 : 0);
