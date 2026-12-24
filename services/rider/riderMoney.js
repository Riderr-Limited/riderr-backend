// services/rider/riderMoney.js
// Riders only see what they receive. Every price a rider is shown is their
// share: the customer's price minus Riderr's commission (the same split as
// their payout, services/payments/payout.service.js splitAmount). Riderr's
// charges and the customer's full price are never shown to riders.
//
//   riderShare(1700)       -> 1530   (10% commission)
//   customerPriceFor(1530) -> 1700   (what the customer pays for a rider share)
//
// riderView(body) rewrites a response for a rider (app.js applies it to every
// JSON response sent to a logged-in rider; sockets and notifications to riders
// call it, or riderShare, directly). Values already converted use the key
// `youReceive`, which riderView never changes, so nothing is converted twice.
//
// Cash jobs are the exception: the rider must know how much to collect, and
// the commission they then owe, so cash payment records are left as they are.
import { splitAmount, platformFeePercent } from "../payments/payout.service.js";

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** What the rider receives from a customer price. */
export const riderShare = (amount, kind = "delivery") => (isNum(amount) ? splitAmount(amount, kind).companyAmount : amount);

/** The lowest customer price that gives the rider at least `share`. */
export const customerPriceFor = (share, kind = "delivery") => {
  const pct = platformFeePercent(kind);
  let price = Math.ceil((share * 100) / (100 - pct));
  while (price > 0 && riderShare(price - 1, kind) >= share) price--;
  while (riderShare(price, kind) < share) price++;
  return price;
};

const isCash = (o) => [o.paymentMethod, o.method, o.payment?.method].some((m) => String(m || "").toLowerCase() === "cash");
const kindOf = (o) => (o.rideId || o.type === "ride" || isNum(o.estimatedFare) ? "ride" : "delivery");

const OFFER_TYPES = new Set(["accept", "counter"]);

const convertNode = (o) => {
  const kind = kindOf(o);

  // Delivery fare: { baseFare, distanceFare, totalFare, breakdown, ... }
  if (o.fare && typeof o.fare === "object" && isNum(o.fare.totalFare)) {
    const share = riderShare(o.fare.totalFare, kind);
    o.fare = { totalFare: share, youReceive: share, currency: o.fare.currency || "NGN" };
  } else if (isNum(o.fare) && !isCash(o)) {
    // A bare number (lists, notifications).
    o.fare = riderShare(o.fare, kind);
  }
  delete o.fareBreakdown;

  // Rides.
  if (isNum(o.estimatedFare)) {
    for (const k of ["estimatedFare", "actualFare", "finalFare"]) if (isNum(o[k])) o[k] = riderShare(o[k], "ride");
    o.youReceive = o.actualFare ?? o.estimatedFare;
    delete o.baseFare;
    delete o.distanceFare;
    delete o.timeFare;
    delete o.discount;
  }

  // Errands: Riderr's commission comes out of the fee, not the item money.
  if (isNum(o.serviceFee) && ("spendingLimit" in o || "errandType" in o)) o.serviceFee = riderShare(o.serviceFee, "delivery");
  if (isNum(o.deliveryFee) && "itemMoney" in o) o.deliveryFee = riderShare(o.deliveryFee, "delivery");

  // Payment records (not cash: there the rider collects the full amount).
  if ("platformFee" in o && !isCash(o)) {
    if (isNum(o.companyAmount) && isNum(o.amount)) o.amount = o.companyAmount;
    delete o.platformFee;
    delete o.platformFeePercent;
  }

  // Negotiation (price limits and the customer's price).
  if (isNum(o.customerOffer) && isNum(o.minOffer) && isNum(o.maxOffer)) {
    for (const k of ["customerOffer", "recommendedFare", "minOffer", "maxOffer", "agreedFare"]) if (isNum(o[k])) o[k] = riderShare(o[k], "delivery");
  }
  // A rider's offer.
  if (OFFER_TYPES.has(o.type) && isNum(o.amount) && "status" in o) o.amount = riderShare(o.amount, "delivery");
};

const walk = (v) => {
  if (Array.isArray(v)) {
    v.forEach(walk);
  } else if (v && typeof v === "object") {
    convertNode(v);
    for (const k of Object.keys(v)) if (k !== "youReceive") walk(v[k]);
  }
  return v;
};

/** A copy of `body` showing riders only what they receive. */
export const riderView = (body) => {
  if (!body || typeof body !== "object") return body;
  return walk(JSON.parse(JSON.stringify(body)));
};

/** Express middleware: every JSON response to a logged-in rider. */
export const riderPriceView = (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => (req.user?.role === "driver" ? json(riderView(body)) : json(body));
  next();
};

export const naira = (n) => `₦${Number(n || 0).toLocaleString()}`;
