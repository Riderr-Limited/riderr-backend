// controllers/checkout.controller.js
// POST /api/payments/checkout
// A Flutterwave payment page for a delivery, ride or errand: the customer
// picks card, bank transfer, OPay or USSD there. Open `link` in a browser or
// WebView; Flutterwave confirms the payment to the webhook, and the job is
// marked paid (and only then sent to riders).
import crypto from "crypto";
import Payment from "../models/payments.models.js";
import Delivery from "../models/delivery.models.js";
import Ride from "../models/ride.model.js";
import { initializePayment } from "../utils/flutterwave.js";

export const CHECKOUT_CHANNELS = (process.env.CHECKOUT_PAYMENT_OPTIONS || "card,banktransfer,opay,ussd").split(",").map((s) => s.trim()).filter(Boolean);

// Where Flutterwave sends the customer afterwards. Only our own site or app.
const safeRedirect = (url) => {
  if (!url) return undefined;
  const u = String(url);
  const allowed = [/^https:\/\/(www\.)?riderr\.ng(\/|$)/, /^riderr:\/\//, /^exp(\+[\w-]+)?:\/\//, /^http:\/\/localhost(:\d+)?(\/|$)/];
  return allowed.some((re) => re.test(u)) ? u : undefined;
};

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

export const createCheckout = async (req, res) => {
  try {
    const user = req.user;
    const body = req.body || {};
    let { deliveryId, rideId, errandId } = body;
    const { redirectUrl } = body;
    // The booking's payment reference works too.
    if (!deliveryId && !rideId && !errandId && (body.reference || req.query.reference)) {
      const ref = String(body.reference || req.query.reference);
      const p = await Payment.findOne({ customerId: user._id, $or: [{ paystackReference: ref }, { checkoutRefs: ref }] }).select("deliveryId rideId errandId").lean();
      if (p) ({ deliveryId, rideId, errandId } = { deliveryId: p.deliveryId, rideId: p.rideId, errandId: p.errandId });
    }
    const which = [deliveryId && "delivery", rideId && "ride", errandId && "errand"].filter(Boolean);
    if (which.length !== 1) {
      return res.status(400).json({
        success: false,
        code: "JOB_REQUIRED",
        message: "Send one of deliveryId, rideId or errandId (or the payment reference)",
        hint: 'Use data.deliveryId from POST /api/deliveries/request, e.g. { "deliveryId": "6b0e..." }',
        received: Object.keys(body),
      });
    }

    // The job must belong to this customer and still be waiting for payment.
    let job, filter;
    if (deliveryId) {
      job = await Delivery.findOne({ _id: deliveryId, customerId: user._id }).select("status referenceId payment paymentExpiresAt").lean();
      if (job && job.status === "cancelled") return fail(res, 400, "JOB_CANCELLED", "This delivery was cancelled. Book again.");
      filter = { deliveryId };
    } else if (rideId) {
      job = await Ride.findOne({ _id: rideId, customerId: user._id }).select("status referenceId payment").lean();
      if (job && job.status === "cancelled") return fail(res, 400, "JOB_CANCELLED", "This ride was cancelled. Book again.");
      filter = { rideId };
    } else {
      const Errand = (await import("../models/errand.model.js")).default;
      job = await Errand.findOne({ _id: errandId, customerId: user._id }).select("status referenceId paymentStatus").lean();
      if (job && job.status === "CANCELLED") return fail(res, 400, "JOB_CANCELLED", "This errand was cancelled.");
      filter = { errandId };
    }
    if (!job) return fail(res, 404, "NOT_FOUND", "Not found");

    const payment = await Payment.findOne({ ...filter, customerId: user._id, purpose: { $ne: "commission" } }).sort({ createdAt: -1 });
    if (!payment) return fail(res, 404, "NO_PAYMENT", "No payment is waiting for this booking");
    if (payment.status === "successful") return fail(res, 400, "ALREADY_PAID", "This booking is already paid");
    if (payment.status === "refunded") return fail(res, 400, "REFUNDED", "This booking's payment was refunded. Book again.");
    // A new attempt after a failed one: back to pending so the status check
    // (and the background check) ask Flutterwave about it again.
    if (payment.status === "failed") {
      await Payment.updateOne(
        { _id: payment._id, status: "failed" },
        { $set: { status: "pending" }, $unset: { failureReason: "", "metadata.failedBy": "", "metadata.failedAt": "", "metadata.failureCode": "" } }
      );
    }

    const base = {
      amount: payment.amount,
      email: user.email,
      customerName: user.name,
      customerPhone: user.phone,
      channels: CHECKOUT_CHANNELS,
      callback_url: safeRedirect(redirectUrl),
      metadata: { paymentId: String(payment._id), [`${which[0]}Id`]: String(filter[`${which[0]}Id`]) },
      customizations: { title: "Riderr", description: `Payment for ${which[0]} ${job.referenceId || ""}`.trim() },
    };

    // First try the payment's own reference; if Flutterwave won't reuse it,
    // make a new one and remember it so the webhook still finds this payment.
    let reference = payment.paystackReference;
    let result = await initializePayment({ ...base, reference });
    if (!result.success && /tx_?ref|duplicate|already/i.test(result.message || "")) {
      reference = `${payment.paystackReference}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      result = await initializePayment({ ...base, reference });
    }
    if (!result.success) {
      console.error("Checkout init failed:", result.message);
      return fail(res, 503, "CHECKOUT_UNAVAILABLE", "The payment page isn't available right now. Please try again shortly.");
    }
    if (reference !== payment.paystackReference) {
      await Payment.updateOne({ _id: payment._id }, { $addToSet: { checkoutRefs: reference } });
    }

    res.status(200).json({
      success: true,
      data: {
        link: result.data.link,
        reference: payment.paystackReference, // poll GET /api/payments/status/:reference
        amount: payment.amount,
        currency: "NGN",
        channels: CHECKOUT_CHANNELS,
        expiresAt: job.paymentExpiresAt || null,
      },
    });
  } catch (error) {
    console.error("Create checkout error:", error);
    res.status(500).json({ success: false, message: "Could not start the payment" });
  }
};
