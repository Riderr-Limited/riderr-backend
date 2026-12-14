import Delivery from "../models/delivery.models.js";

const DONE = new Set(["delivered", "completed"]);
const ACTIVE = new Set(["created", "assigned", "picked_up", "rescue_requested"]);

/**
 * @desc    Delivery counts for the signed-in customer's profile screen.
 *          One aggregate over the { customerId, status } index, instead of
 *          one list request per status from the app.
 * @route   GET /api/deliveries/my/stats
 * @access  Private (customer)
 */
export const getMyDeliveryStats = async (req, res) => {
  try {
    const rows = await Delivery.aggregate([
      { $match: { customerId: req.user._id } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]);

    const stats = { total: 0, completed: 0, active: 0, cancelled: 0 };
    for (const { _id: status, count } of rows) {
      stats.total += count;
      if (DONE.has(status)) stats.completed += count;
      else if (ACTIVE.has(status)) stats.active += count;
      else if (status === "cancelled") stats.cancelled += count;
    }

    // Counts change only when a delivery does; let the app reuse them briefly.
    res.set("Cache-Control", "private, max-age=30");
    res.status(200).json({ success: true, data: stats });
  } catch (error) {
    console.error(" getMyDeliveryStats error:", error);
    res.status(500).json({ success: false, message: "Failed to get delivery stats" });
  }
};
