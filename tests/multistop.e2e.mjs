// tests/multistop.e2e.mjs
// End-to-end check of deliveries with several drop-offs: pricing, booking, one
// payment, one rider, a code per stop, changing the next stop, cancelling, and
// closing the job. Throwaway MongoDB replica set, the real app and routes, and
// a stand-in for Flutterwave. See TESTING.md.
//
//   node tests/multistop.e2e.mjs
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
const { processDispatchQueue } = await imp("services/dispatch/dispatch.service.js");
const { computeFare, DEFAULT_CARDS } = await imp("services/pricing/fareEngine.js");
const { riderShare } = await imp("services/rider/riderMoney.js");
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
await User.create({ role: "admin", name: "Admin", email: "admin@a.test", phone: "08099999999", password: hash, isVerified: true });
const admin = await login("admin@a.test", "password1");
const A = await makeRider(1, { rating: 4.9 });
const B = await makeRider(2, { rating: 4.2 });

const stop = (lat, lng, address, recipientName, recipientPhone, extra = {}) => ({ lat, lng, address, recipientName, recipientPhone, ...extra });
const ZOO = stop(11.968, 8.539, "Zoo Road, Kano", "Aisha", "08070000001", { itemDescription: "Blue bag" });
const SABON = stop(12.013, 8.536, "Sabon Gari, Kano", "Bala", "08070000002");
const NASSARAWA = stop(11.985, 8.555, "Nassarawa GRA, Kano", "Chidi", "08070000003", { instructions: "Gate 4" });
const from = { pickupLat: KABUGA.lat, pickupLng: KABUGA.lng };
const multi = (stops, extra = {}) => {
  const { dropoffLat, dropoffLng, dropoffAddress, recipientName, recipientPhone, ...rest } = booking(extra);
  return { ...rest, stops };
};
const fare = (stops, extra = {}) => call("POST", "/deliveries/calculate-fare", { token: ct, body: { ...from, stops, ...extra } });
const book = async (stops, extra = {}, token = ct) => call("POST", "/deliveries/request", { token, body: multi(stops, extra) });
/** Pay for a booking and have rider A accept it. */
const payAndAccept = async (id, rider = A) => {
  const p = await Payment.findOne({ deliveryId: id }).lean();
  flw.paid.set(p.paystackReference, p.amount);
  await payWebhook(p.paystackReference);
  await processDispatchQueue();
  return call("POST", `/deliveries/${id}/accept`, { token: rider.token });
};
const codesOf = async (id, token = ct) => (await call("GET", `/deliveries/${id}/codes`, { token })).json?.data;

console.log("\n1. Fare for several stops");
let r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { ...from, dropoffLat: ZOO.lat, dropoffLng: ZOO.lng } });
const single = r.json?.data;
check(r.status === 200 && !("stops" in single) && !("extraStops" in single.fare.breakdown), "one drop-off: priced as before, no stops in the reply", single?.fare);
r = await fare([ZOO]);
check(r.json?.data?.fare?.totalFare === single.fare.totalFare, "a list with one stop costs the same as a normal delivery", r.json);
r = await fare([ZOO, NASSARAWA, SABON]);
const q = r.json?.data;
const b = q?.fare?.breakdown;
check(r.status === 200 && b.extraStops === 2 && b.extraStopsCharge === 1000 && q.distance.km > single.distance.km && q.stops.length === 3, "three stops: full road distance plus the charge for two extra stops", b);
check(q.fare.totalFare === computeFare(DEFAULT_CARDS[0], { km: b.distanceKm, traffic: b.trafficLevel, extraStops: 2 }).totalFare, "fare comes from the city's rate card");
check(q.fareBreakdown.some((l) => l.label === "Extra Stops" && l.amount === 1000), "the breakdown lists the extra stops", q.fareBreakdown);
check(q.fare.totalFare < 3 * single.fare.totalFare, "cheaper than three separate deliveries", { three: q.fare.totalFare, one: single.fare.totalFare });
check(q.suggestedOrder === null, "a sensible order gets no suggestion", q.suggestedOrder);
r = await fare([SABON, ZOO, stop(12.0135, 8.5365, "Sabon Gari 2", "", "")]);
const sug = r.json?.data?.suggestedOrder;
check(sug && sug.order.length === 3 && sug.distanceKm < r.json.data.distance.km && sug.totalFare <= r.json.data.fare.totalFare && sug.savesKm > 0, "a zig-zag gets a shorter order suggested", sug);
r = await call("POST", "/deliveries/calculate-fare", { token: ct, body: { pickupLat: 6.52, pickupLng: 3.37, stops: [stop(6.55, 3.39), stop(6.6, 3.35)] } });
check(r.status === 200 && r.json.data.fare.pricingMethod === "standard" && r.json.data.fareBreakdown.some((l) => l.label === "Extra Stops" && l.amount === 500), "outside a rate card area the extra stop is charged too", r.json?.data?.fare);

console.log("\n2. Bad stops are refused");
r = await fare([]);
check(r.status === 400 && r.json.code === "INVALID_STOPS", "empty list", r.json);
r = await fare("x");
check(r.status === 400 && r.json.code === "INVALID_STOPS", "not a list", r.json);
r = await fare([ZOO, { address: "No coordinates" }]);
check(r.status === 400 && r.json.code === "INVALID_STOPS" && r.json.stop === 1, "a stop without a location, and which one", r.json);
r = await fare(Array(6).fill(ZOO));
check(r.status === 400 && r.json.code === "TOO_MANY_STOPS" && r.json.maxStops === 5, "more than five", r.json);
r = await fare([ZOO, { ...SABON, ...KABUGA }]);
check(r.status === 400 && r.json.code === "LOCATIONS_TOO_CLOSE" && r.json.stop === 1, "a stop at the pickup", r.json);
r = await book([ZOO, { ...SABON, recipientPhone: "" }]);
check(r.status === 400 && r.json.stop === 1 && /phone/.test(r.json.message), "booking needs every recipient's phone", r.json);
check((await Delivery.countDocuments()) === 0, "nothing was booked");

console.log("\n3. Booking, one payment, one rider");
r = await book([ZOO, SABON, NASSARAWA], { expectedFare: undefined });
const id = r.json?.data?.deliveryId;
check(r.status === 201 && r.json.data.delivery.stops.length === 3 && r.json.data.nextAction === "open_checkout", "booked", r.json);
check(!/"code":"\d{6}"/.test(JSON.stringify(r.json)), "the reply doesn't contain the codes");
let d = await Delivery.findById(id).lean();
check(d.stops.every((s) => s.status === "pending" && !("code" in s)) && d.dropoff.address === ZOO.address && String(d.dropoff.stopId) === String(d.stops[0]._id) && d.recipientName === "Aisha", "the drop-off is the first stop; codes are hidden", d);
check((await Payment.countDocuments({ deliveryId: id })) === 1 && (await Payment.findOne({ deliveryId: id }).lean()).amount === d.fare.totalFare, "one payment for the whole job");
const p = await Payment.findOne({ deliveryId: id }).lean();
flw.paid.set(p.paystackReference, p.amount);
await payWebhook(p.paystackReference);
await processDispatchQueue();
r = await call("GET", `/deliveries/driver/nearby?lat=${KABUGA.lat}&lng=${KABUGA.lng}`, { token: A.token });
const listed = r.json?.data?.deliveries?.find((x) => String(x._id) === id);
check(listed?.stops?.length === 3 && listed.stops[1].address === SABON.address && !JSON.stringify(listed.stops).includes("0807"), "riders see every stop before accepting, without the recipients' phones", listed);
check(listed?.fare?.totalFare === riderShare(d.fare.totalFare), "and what they receive for all of it", listed?.fare);
r = await call("POST", `/deliveries/${id}/accept`, { token: A.token });
check(r.status === 200, "rider accepts", r.json);

console.log("\n4. A code for each recipient");
const codes = await codesOf(id);
check(codes.stops.length === 3 && new Set(codes.stops.map((s) => s.code)).size === 3 && codes.pickup.code && codes.stops[1].name === "Bala", "the customer gets one pickup code and three different delivery codes", codes);
check(codes.dropoff.code === codes.stops[0].code, "older apps see the current stop's code");
check((await call("GET", `/deliveries/${id}/codes`, { token: A.token })).status === 403, "the rider can't read them");
check(!JSON.stringify((await call("GET", `/deliveries/${id}`, { token: A.token })).json).includes(codes.stops[2].code), "nor find them in the delivery");

const start = (token, code) => call("POST", `/driver/deliveries/start/${id}`, { token, body: { code } });
const complete = (token, code, base = "driver") => call("POST", base === "driver" ? `/driver/deliveries/complete/${id}` : `/deliveries/${id}/complete`, { token, body: code ? { code } : {} });
r = await start(A.token, codes.pickup.code);
check(r.status === 200, "picked up with the pickup code", r.json);

console.log("\n5. Stop by stop");
r = await complete(A.token);
check(r.status === 400 && r.json.code === "CODE_REQUIRED", "each stop needs its code", r.json);
r = await complete(A.token, codes.stops[1].code);
check(r.status === 409 && r.json.code === "CODE_FOR_OTHER_STOP" && /stop 2/.test(r.json.message), "another recipient's code is recognised, not counted as wrong", r.json);
const wrong = ["000000", "111111", "222222", "333333"].find((c) => !codes.stops.some((s) => s.code === c));
r = await complete(A.token, wrong);
check(r.status === 400 && r.json.code === "CODE_INVALID" && r.json.attemptsLeft === 4, "a wrong code is counted against this stop only", r.json);
r = await complete(A.token, codes.stops[0].qr);
check(r.status === 200 && r.json.data.allDelivered === false && r.json.data.stopsRemaining === 2 && r.json.data.delivery.status === "picked_up" && r.json.data.delivery.dropoff.address === SABON.address, "first stop delivered by QR: the job goes on to the second", r.json);
check(r.json.data.delivery.fare.totalFare === riderShare(d.fare.totalFare), "the rider still only sees their share", r.json.data.delivery.fare);
d = await Delivery.findById(id).lean();
check(d.status === "picked_up" && !d.deliveredAt && d.stops[0].status === "delivered" && d.stops[0].verifiedAt && d.recipientName === "Bala" && d.stops[1].attempts === 0, "saved: one done, two to go", d.stops);
check((await Driver.findById(A.driver._id).lean()).isAvailable === false, "the rider is still on the job");
const note = await Notification.findOne({ userId: d.customerId, title: "1 of 3 delivered" }).lean();
check(note && /Aisha/.test(note.message) && /Bala/.test(note.message), "the customer is told who received theirs and who is next", note?.message);
check((await call("GET", "/payments/my", { token: ct })) && (await Payment.findById(p._id).lean()).metadata?.payoutStatus !== "available", "no payout yet");

const stopId = (i) => String(d.stops[i]._id);
r = await call("POST", `/deliveries/${id}/stops/${stopId(2)}/next`, { token: B.token });
check(r.status === 404, "another rider can't change the order", r.json);
r = await call("POST", `/deliveries/${id}/stops/${stopId(0)}/next`, { token: A.token });
check(r.status === 409 && r.json.code === "STOP_ALREADY_DELIVERED", "can't go back to a delivered stop", r.json);
r = await call("POST", `/deliveries/${id}/stops/${stopId(2)}/next`, { token: A.token });
check(r.status === 200 && r.json.data.delivery.dropoff.address === NASSARAWA.address && r.json.data.delivery.dropoff.instructions === "Gate 4", "Bala isn't in: the rider goes to stop 3 first", r.json);
r = await call("GET", `/deliveries/${id}/track`, { token: ct });
check(r.json?.data?.dropoff?.address === NASSARAWA.address && r.json.data.stops.length === 3 && r.json.data.timeline.some((e) => e.event === "stop_delivered"), "the customer's tracking follows", r.json?.data?.timeline);

r = await call("POST", `/deliveries/${id}/cancel`, { token: ct, body: { reason: "changed my mind" } });
check(r.status === 409 && r.json.code === "STOPS_ALREADY_DELIVERED" && (await Payment.findById(p._id).lean()).status === "successful", "the customer can't cancel for a refund once a stop is delivered", r.json);

r = await complete(A.token, codes.stops[2].code, "deliveries");
check(r.status === 200 && r.json.data.allDelivered === false && r.json.data.delivery.dropoff.address === SABON.address, "stop 3 delivered (other endpoint): back to stop 2", r.json);
r = await complete(A.token, codes.stops[1].code);
check(r.status === 200 && r.json.data.delivery.status === "delivered" && r.json.data.driverAvailable === true, "the last stop finishes the delivery", r.json);
d = await Delivery.findById(id).lean();
check(d.status === "delivered" && d.deliveredAt && d.stops.every((s) => s.status === "delivered" && s.deliveredAt), "every stop is recorded", d.stops);
const freed = await Driver.findById(A.driver._id).lean();
check(freed.isAvailable && !freed.currentDeliveryId, "the rider is free again");
const after = await codesOf(id);
check(after.stops.every((s) => s.verified), "all codes show as used", after?.stops);
r = await call("POST", `/payments/complete-and-settle/${id}`, { token: ct, body: { verified: true } });
d = await Delivery.findById(id).lean();
check(d.status === "completed", "the customer confirms and the job is settled as usual", r.json);

console.log("\n6. Wrong codes lock one stop, not the job");
r = await book([ZOO, SABON]);
const id2 = r.json.data.deliveryId;
r = await payAndAccept(id2);
check(r.status === 200, "accepted", r.json);
const c2 = await codesOf(id2);
await call("POST", `/driver/deliveries/start/${id2}`, { token: A.token, body: { code: c2.pickup.code } });
const wrong2 = ["000000", "111111", "222222"].find((c) => !c2.stops.some((s) => s.code === c));
for (let i = 0; i < 5; i++) r = await call("POST", `/driver/deliveries/complete/${id2}`, { token: A.token, body: { code: wrong2 } });
check(r.status === 423 && r.json.code === "CODE_LOCKED", "locked after five wrong codes", r.json);
await call("POST", `/deliveries/${id2}/stops/${c2.stops[1].stopId}/next`, { token: A.token });
r = await call("POST", `/driver/deliveries/complete/${id2}`, { token: A.token, body: { code: c2.stops[1].code } });
check(r.status === 200 && r.json.data.stopsRemaining === 1, "the other stop can still be delivered", r.json);
r = await call("PUT", `/admin/deliveries/${id2}/status`, { token: admin, body: { status: "delivered", reason: "Recipient confirmed by phone" } });
d = await Delivery.findById(id2).lean();
check(r.status === 200 && d.status === "delivered" && d.stops.every((s) => s.status === "delivered"), "an admin closes it, and the locked stop with it", r.json);

console.log("\n7. Cancelling before any stop, negotiating, scheduling, single drop-off");
r = await book([ZOO, SABON]);
r = await call("POST", `/deliveries/${r.json.data.deliveryId}/cancel`, { token: ct, body: { reason: "mistake" } });
check(r.status === 200, "free to cancel before a rider takes it", r.json);
r = await fare([ZOO, SABON, NASSARAWA]);
const lim = r.json.data.negotiation;
r = await book([ZOO, SABON, NASSARAWA], { negotiate: true, offerAmount: lim.minOffer }, ct2);
check(r.status === 201 && r.json.data.nextAction === "wait_for_offers" && r.json.data.delivery.stops.length === 3 && !/"code":"\d{6}"/.test(JSON.stringify(r.json)), "offer your price works with several stops", r.json);
r = await book([ZOO, SABON], { scheduledFor: new Date(Date.now() + 86400000).toISOString() }, ct2);
check(r.status === 201 && (await Delivery.findById(r.json.data.deliveryId).lean()).schedule.hold, "scheduling works with several stops", r.json);
r = await book([ZOO], {}, ct2);
d = await Delivery.findById(r.json?.data?.deliveryId).select("+handover.dropoff.code").lean();
check(r.status === 201 && !d.stops && !d.dropoff.stopId && d.handover.dropoff.code && d.recipientName === "Aisha", "a list with one stop is a normal delivery", d);
r = await call("POST", "/deliveries/request", { token: ct2, body: booking() });
const id5 = r.json?.data?.deliveryId;
d = await Delivery.findById(id5).lean();
check(r.status === 201 && !("stops" in d) && !("stops" in r.json.data.delivery), "single drop-off bookings are unchanged", d);
r = await payAndAccept(id5, B);
const c5 = await codesOf(id5, ct2);
await call("POST", `/driver/deliveries/start/${id5}`, { token: B.token, body: { code: c5.pickup.code } });
r = await call("POST", `/driver/deliveries/complete/${id5}`, { token: B.token, body: { code: c5.dropoff.code } });
check(!c5.stops && r.status === 200 && r.json.data.delivery.status === "delivered", "and finish at the first code", r.json);

console.log("\n8. Admin: extra stop charge");
r = await call("GET", "/admin/pricing/rate-cards", { token: admin });
const card = (r.json?.data?.rateCards || r.json?.data?.items || r.json?.data || []).find?.((c) => c.city === "kano");
check(card?.extraStopCharge === 500, "shown on the rate card", r.json);
r = await call("PATCH", `/admin/pricing/rate-cards/${card?.id}`, { token: admin, body: { extraStopCharge: 800 } });
check(r.status === 200, "can be changed", r.json);
r = await fare([ZOO, SABON]);
check(r.json?.data?.fare?.breakdown?.extraStopsCharge === 800, "and applies to the next fare", r.json?.data?.fare);

console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}`);
server.close();
fakeFlw.close();
await mongoose.disconnect();
await repl.stop();
process.exit(failures ? 1 : 0);
