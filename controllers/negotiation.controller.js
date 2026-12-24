// controllers/negotiation.controller.js
// Negotiated delivery prices: rider offers and the customer's choice.
// See services/delivery/negotiation.service.js and RIDERR_APP_API.md.
import { makeOffer, withdrawOffer, getOffers, changeCustomerOffer, selectOffer, NegotiationError } from "../services/delivery/negotiation.service.js";

const handle = (fn, status = 200) => async (req, res) => {
  try {
    const data = await fn(req);
    res.status(status).json({ success: true, data });
  } catch (e) {
    if (e instanceof NegotiationError) return res.status(e.statusCode).json({ success: false, code: e.code, message: e.message, ...e.extra });
    console.error("Negotiation error:", e);
    res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};

const io = (req) => req.app.get("io");

/** Rider: POST /api/deliveries/:deliveryId/offers { action: "accept" | "counter", amount? } */
export const postOffer = handle((req) => makeOffer(req.user, req.params.deliveryId, req.body || {}, io(req)), 201);
/** Rider: DELETE /api/deliveries/:deliveryId/offers/mine */
export const deleteMyOffer = handle((req) => withdrawOffer(req.user, req.params.deliveryId, io(req)));
/** Customer: GET /api/deliveries/:deliveryId/offers */
export const listOffers = handle((req) => getOffers(req.user, req.params.deliveryId));
/** Customer: PATCH /api/deliveries/:deliveryId/negotiation { offerAmount } */
export const patchNegotiation = handle((req) => changeCustomerOffer(req.user, req.params.deliveryId, req.body || {}, io(req)));
/** Customer: POST /api/deliveries/:deliveryId/offers/:offerId/select */
export const postSelectOffer = handle((req) => selectOffer(req.user, req.params.deliveryId, req.params.offerId, io(req)));
