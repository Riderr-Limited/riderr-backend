import Partner, { hashKey } from "../models/partner.model.js";

/**
 * Authenticates merchants on the Merchant API (/api/partner/v1) with their
 * secret key, sent from their server (never from a browser or app):
 *
 *   Authorization: Bearer sk_test_...   (test mode)
 *   Authorization: Bearer sk_live_...   (live mode)
 *
 * The key's prefix chooses the mode. Sets req.partner and req.partnerMode.
 * Completely separate from the JWT login used by the apps and the portal.
 */
export const apiKeyAuth = async (req, res, next) => {
  try {
    const header = req.headers.authorization || "";
    const key = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const m = /^sk_(test|live)_[A-Za-z0-9_-]{20,}$/.exec(key);
    if (!m) {
      return res.status(401).json({
        success: false,
        code: "API_KEY_REQUIRED",
        message: "Send your secret key as 'Authorization: Bearer sk_test_...' or 'Bearer sk_live_...'",
      });
    }
    const mode = m[1];
    const partner = await Partner.findOne({ [`keys.${mode}.hash`]: hashKey(key) });
    if (!partner) {
      return res.status(401).json({ success: false, code: "INVALID_API_KEY", message: "This API key is not valid (it may have been replaced)" });
    }

    const block = partner.modeBlock(mode);
    if (block) return res.status(block.status).json({ success: false, code: block.code, message: block.message });

    const now = new Date();
    Partner.updateOne({ _id: partner._id }, { $set: { lastUsedAt: now, [`keys.${mode}.lastUsedAt`]: now }, $inc: { requestCount: 1 } }).catch(() => {});

    req.partner = partner;
    req.partnerMode = mode;
    next();
  } catch (error) {
    console.error("Merchant API auth error:", error);
    res.status(500).json({ success: false, code: "SERVER_ERROR", message: "Authentication failed" });
  }
};
