// controllers/partnerDelivery.controller.js
// Merchant API (/api/partner/v1): what a merchant's server calls. Authenticated
// with the merchant's secret key (middlewares/apiKeyAuth.middleware.js); the
// key decides test or live mode. Logic lives in services/partner/.
// Guide: MERCHANT_API.md.
import { pickupLocationView } from "../models/partner.model.js";
import { createQuote, getQuote } from "../services/partner/quote.service.js";
import { createOrder, getOrder, getOrderCodes, listOrders, cancelOrder, simulateTestOrder } from "../services/partner/order.service.js";
import { listEvents } from "../services/partner/webhook.service.js";

const ok = (res, data, status = 200, extra = {}) => res.status(status).json({ success: true, ...extra, data });

/** GET /me: who this key belongs to and which mode it is. */
export const getMe = async (req, res) => {
  const p = req.partner;
  ok(res, {
    merchantId: String(p._id),
    businessName: p.businessName,
    livemode: req.partnerMode === "live",
    status: p.status,
    liveEnabled: p.status === "active",
    pickupLocations: p.activePickupLocations().map(pickupLocationView),
  });
};

export const listPickupLocations = async (req, res) => {
  ok(res, req.partner.activePickupLocations().map(pickupLocationView));
};

export const postQuote = async (req, res) => {
  ok(res, await createQuote(req.partner, req.partnerMode, req.body), 201);
};

export const getQuoteById = async (req, res) => {
  ok(res, await getQuote(req.partner, req.partnerMode, req.params.quoteId));
};

export const postDelivery = async (req, res) => {
  const result = await createOrder(req.partner, req.partnerMode, req.body, {
    idempotencyKey: req.get("Idempotency-Key"),
    io: req.app.get("io"),
  });
  ok(res, result.delivery, result.replay ? 200 : 201, result.replay ? { idempotentReplay: true } : {});
};

export const getDeliveries = async (req, res) => {
  const { deliveries, pagination } = await listOrders(req.partner, req.partnerMode, req.query);
  ok(res, deliveries, 200, { pagination });
};

export const getDelivery = async (req, res) => {
  ok(res, await getOrder(req.partner, req.partnerMode, req.params.deliveryId));
};

export const getDeliveryCodes = async (req, res) => {
  ok(res, await getOrderCodes(req.partner, req.partnerMode, req.params.deliveryId));
};

export const postCancel = async (req, res) => {
  ok(res, await cancelOrder(req.partner, req.partnerMode, req.params.deliveryId, req.body || {}));
};

/** GET /events: the same updates the webhook sends, for polling or catching up. */
export const getEvents = async (req, res) => {
  const { events, pagination } = await listEvents(req.partner._id, req.partnerMode, req.query, { withPayload: true });
  ok(res, events, 200, { pagination });
};

/** POST /test/deliveries/:deliveryId/simulate (test keys only) */
export const postSimulate = async (req, res) => {
  ok(res, await simulateTestOrder(req.partner, req.partnerMode, req.params.deliveryId, req.body || {}));
};
