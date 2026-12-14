import User from "../models/user.models.js";
import { ensureCustomerReferralCode, inviteUrl } from "../utils/referral.js";

/**
 * @desc    The signed-in customer's referral code and invite link.
 *          Riders use GET /api/driver/referral (it carries their programme).
 * @route   GET /api/users/referral
 * @access  Private (customer)
 */
export const getMyReferral = async (req, res) => {
  try {
    if (req.user.role !== "customer") {
      return res.status(403).json({
        success: false,
        code: "CUSTOMERS_ONLY",
        message: "Riders get their invite link from /api/driver/referral",
      });
    }
    const code = await ensureCustomerReferralCode(req.user);
    const url = inviteUrl(code);
    const friendsJoined = await User.countDocuments({ "metadata.referredBy": req.user._id });

    res.set("Cache-Control", "private, max-age=300");
    res.status(200).json({
      success: true,
      data: {
        code,
        shareUrl: url,
        shareMessage: `I use Riderr to send packages around town. Join with my code ${code}: ${url}`,
        friendsJoined,
      },
    });
  } catch (error) {
    console.error(" getMyReferral error:", error);
    res.status(500).json({ success: false, message: "Couldn't load your invite link" });
  }
};
