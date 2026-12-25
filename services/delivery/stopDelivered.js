// services/delivery/stopDelivered.js
// After a rider hands over one of several stops: tell the customer, and answer
// the rider with where to go next. Shared by POST /api/deliveries/:id/complete
// and POST /api/driver/deliveries/complete/:id.
import { sendNotification } from "../../utils/notification.js";
import { stopsView } from "./stops.service.js";

export const stopDeliveredResponse = async (req, res, delivery, { stop, next, delivered, total }) => {
  const left = total - delivered;
  await sendNotification({
    userId: delivery.customerId,
    title: `${delivered} of ${total} delivered`,
    message: `${stop.name || "Your recipient"} has received their package. The rider is now heading to ${next.name || next.address}.`,
    data: { type: "stop_delivered", deliveryId: delivery._id, stopId: stop._id, delivered, total },
  }).catch((e) => console.error("Stop delivered notify failed:", e.message));
  req.app.get("io")?.to(`user_${delivery.customerId}`).emit("delivery:stop_delivered", {
    deliveryId: String(delivery._id), stopId: String(stop._id), nextStopId: String(next._id), delivered, total,
  });

  return res.status(200).json({
    success: true,
    message: `Stop delivered. ${left} more to go.`,
    data: {
      allDelivered: false,
      stopsDelivered: delivered,
      stopsRemaining: left,
      delivery: {
        _id: delivery._id,
        status: delivery.status, // still picked_up
        dropoff: delivery.dropoff,
        recipientName: delivery.recipientName,
        recipientPhone: delivery.recipientPhone,
        ...stopsView(delivery),
        fare: delivery.fare,
      },
      driverAvailable: false,
    },
  });
};
