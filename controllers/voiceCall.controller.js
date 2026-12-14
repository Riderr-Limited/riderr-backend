import VoiceCall from "../models/voiceCall.model.js";
import Delivery from "../models/delivery.models.js";
import Ride from "../models/ride.model.js";
import User from "../models/user.models.js";
import crypto from "crypto";
import { sendNotification } from "../utils/notification.js";
import pkg from "agora-token";
const { RtcTokenBuilder, RtcRole } = pkg;

// A delivery or ride in one of these states is finished: no new calls.
const CLOSED_STATUSES = ["delivered", "completed", "cancelled", "failed"];
// How long a call may ring unanswered before it counts as missed.
const UNANSWERED_CALL_MS = 60 * 1000;

function generateAgoraToken(channelName, uid) {
  const appId = process.env.AGORA_APP_ID;
  const appCertificate = process.env.AGORA_APP_CERTIFICATE;
  const expirationInSeconds = 3600;
  const currentTimestamp = Math.floor(Date.now() / 1000);
  const privilegeExpiredTs = currentTimestamp + expirationInSeconds;

  return RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    uid,
    RtcRole.PUBLISHER,
    expirationInSeconds,
    privilegeExpiredTs
  );
}

function uidFromObjectId(objectId) {
  return (
    Math.abs(
      objectId
        .toString()
        .slice(-8)
        .split("")
        .reduce((a, c) => a + c.charCodeAt(0), 0)
    ) % 100000
  );
}

async function resolveParties(contextType, contextId, callerId) {
  if (contextType === "delivery") {
    const delivery = await Delivery.findById(contextId)
      .populate("driverId", "userId")
      .select("customerId driverId status");
    if (!delivery) return null;
    const isCustomer = delivery.customerId.toString() === callerId.toString();
    const isDriver =
      delivery.driverId?.userId?.toString() === callerId.toString();
    if (!isCustomer && !isDriver) return null;
    return {
      receiverId: isCustomer ? delivery.driverId.userId : delivery.customerId,
      contextDoc: delivery,
    };
  } else {
    const ride = await Ride.findById(contextId).select(
      "customerId driverId status"
    );
    if (!ride) return null;
    const isCustomer = ride.customerId?.toString() === callerId.toString();
    const isDriver = ride.driverId?.toString() === callerId.toString();
    if (!isCustomer && !isDriver) return null;
    return {
      receiverId: isCustomer ? ride.driverId : ride.customerId,
      contextDoc: ride,
    };
  }
}

export const initiateVoiceCall = async (req, res) => {
  try {
    const { deliveryId, rideId } = req.params;
    const contextType = rideId ? "ride" : "delivery";
    const contextId = rideId || deliveryId;
    const callerId = req.user._id;

    const parties = await resolveParties(contextType, contextId, callerId);
    if (!parties) {
      return res
        .status(404)
        .json({ success: false, message: "Not found or access denied" });
    }

    const { receiverId, contextDoc } = parties;

    // Calls are only for a delivery or ride that is still in progress.
    if (CLOSED_STATUSES.includes(contextDoc?.status)) {
      return res.status(400).json({
        success: false,
        code: "CALL_NOT_ALLOWED",
        message:
          contextType === "ride"
            ? "This ride has ended, so calling is no longer available."
            : "This delivery has ended, so calling is no longer available.",
      });
    }

    // A call nobody answered within a minute is over; don't let it block new calls.
    await VoiceCall.updateMany(
      {
        [`${contextType}Id`]: contextId,
        status: { $in: ["initiated", "ringing"] },
        createdAt: { $lt: new Date(Date.now() - UNANSWERED_CALL_MS) },
      },
      { $set: { status: "missed", endedAt: new Date() } }
    );

    const existingCall = await VoiceCall.findOne({
      [`${contextType}Id`]: contextId,
      status: { $in: ["initiated", "ringing", "answered"] },
    });

    if (existingCall) {
      return res
        .status(400)
        .json({ success: false, message: "Call already in progress" });
    }

    const callId = `CALL-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const channelName = contextId.toString();
    const callerUid = uidFromObjectId(callerId);
    const receiverUid = uidFromObjectId(receiverId);
    const callerToken = generateAgoraToken(channelName, callerUid);
    const receiverToken = generateAgoraToken(channelName, receiverUid);

    const voiceCall = new VoiceCall({
      deliveryId: contextType === "delivery" ? contextId : undefined,
      rideId: contextType === "ride" ? contextId : undefined,
      callId,
      caller: callerId,
      receiver: receiverId,
      status: "initiated",
      agoraChannel: channelName,
    });

    await voiceCall.save();

    const caller = await User.findById(callerId).select("name avatarUrl");

    res.status(201).json({
      success: true,
      data: {
        callId,
        status: "initiated",
        receiver: receiverId,
        agora: {
          appId: process.env.AGORA_APP_ID,
          channel: channelName,
          token: callerToken,
          uid: callerUid,
        },
      },
    });

    const io = req.app.get("io");
    if (io) {
      io.to(`user_${receiverId}`).emit("incoming_voice_call", {
        callId,
        deliveryId,
        rideId,
        caller: { id: callerId, name: caller.name, avatarUrl: caller.avatarUrl },
        agora: {
          appId: process.env.AGORA_APP_ID,
          channel: channelName,
          token: receiverToken,
          uid: receiverUid,
        },
      });
    }

    // Also send a push/in-app notification (same mechanism as delivery/ride
    // status updates) so the callee is alerted even if their socket isn't
    // connected right now (app backgrounded/killed).
    sendNotification({
      userId: receiverId,
      type: "call",
      subType: "incoming_call",
      title: "Incoming Call",
      message: `${caller.name} is calling you`,
      data: { callId, contextType, contextId, callerId, callerName: caller.name },
      priority: "urgent",
      actionLabel: "Answer",
    }).catch((err) => console.error("Incoming call notification error:", err));
  } catch (error) {
    console.error("Initiate voice call error:", error);
    res.status(500).json({ success: false, message: "Failed to initiate call" });
  }
};

export const answerVoiceCall = async (req, res) => {
  try {
    const { callId } = req.params;
    const userId = req.user._id;

    const call = await VoiceCall.findOne({
      callId,
      receiver: userId,
      status: { $in: ["initiated", "ringing"] },
    });

    if (!call) {
      return res.status(404).json({
        success: false,
        message: "Call not found or cannot be answered",
      });
    }

    call.status = "answered";
    call.answeredAt = new Date();
    await call.save();

    res.json({ success: true, data: { callId, status: "answered" } });

    const io = req.app.get("io");
    if (io) {
      io.to(`user_${call.caller}`).emit("call_answered", {
        callId,
        answeredBy: userId,
      });
    }
  } catch (error) {
    console.error("Answer voice call error:", error);
    res.status(500).json({ success: false, message: "Failed to answer call" });
  }
};

export const endVoiceCall = async (req, res) => {
  try {
    const { callId } = req.params;
    const userId = req.user._id;

    const call = await VoiceCall.findOne({
      callId,
      $or: [{ caller: userId }, { receiver: userId }],
      status: { $in: ["initiated", "ringing", "answered"] },
    });

    if (!call) {
      return res
        .status(404)
        .json({ success: false, message: "Call not found" });
    }

    const endTime = new Date();
    const duration = call.answeredAt
      ? Math.floor((endTime - call.answeredAt) / 1000)
      : 0;

    call.status = call.answeredAt ? "ended" : "missed";
    call.endedAt = endTime;
    call.duration = duration;
    await call.save();

    res.json({ success: true, data: { callId, status: call.status, duration } });

    const otherUserId =
      call.caller.toString() === userId.toString()
        ? call.receiver
        : call.caller;

    const io = req.app.get("io");
    if (io) {
      io.to(`user_${otherUserId}`).emit("call_ended", {
        callId,
        endedBy: userId,
        duration,
      });
    }

    // If the receiver never answered, let them know they missed a call —
    // same notification mechanism as everywhere else, so it still reaches
    // them even if they weren't connected to the socket at the time.
    if (call.status === "missed") {
      const caller = await User.findById(call.caller).select("name");
      sendNotification({
        userId: call.receiver,
        type: "call",
        subType: "missed_call",
        title: "Missed Call",
        message: `You missed a call from ${caller?.name || "someone"}`,
        data: { callId, callerId: call.caller },
        priority: "high",
      }).catch((err) => console.error("Missed call notification error:", err));
    }
  } catch (error) {
    console.error("End voice call error:", error);
    res.status(500).json({ success: false, message: "Failed to end call" });
  }
};

export const getCallHistory = async (req, res) => {
  try {
    const { deliveryId } = req.params;
    const userId = req.user._id;

    const delivery = await Delivery.findById(deliveryId)
      .populate("driverId", "userId")
      .select("customerId driverId");

    if (!delivery) {
      return res
        .status(404)
        .json({ success: false, message: "Delivery not found" });
    }

    const isCustomer = delivery.customerId.toString() === userId.toString();
    const isDriver =
      delivery.driverId?.userId?.toString() === userId.toString();

    if (!isCustomer && !isDriver) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    const calls = await VoiceCall.find({ deliveryId })
      .populate("caller", "name avatarUrl")
      .populate("receiver", "name avatarUrl")
      .sort({ createdAt: -1 })
      .limit(20);

    res.json({ success: true, data: calls });
  } catch (error) {
    console.error("Get call history error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to get call history" });
  }
};
