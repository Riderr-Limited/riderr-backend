import jwt from "jsonwebtoken";
import VoiceCall from "../models/voiceCall.model.js";

// Each user's live updates go to the room `user_<id>`. Clients should connect
// with their login token: io(url, { auth: { token } }). Joining by a bare
// userId (older apps) is still allowed unless SOCKET_REQUIRE_TOKEN=true;
// turn that on once every app sends the token, because a bare userId can't be
// checked and would let anyone listen to someone else's updates.
const verifiedUserId = (socket) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (!token) return null;
  try {
    return String(jwt.verify(String(token).replace(/^Bearer\s+/i, ""), process.env.JWT_SECRET).userId || "") || null;
  } catch {
    return null;
  }
};
const legacyAllowed = () => process.env.SOCKET_REQUIRE_TOKEN !== "true";

export const setupVoiceCallSocket = (io) => {
  io.on("connection", (socket) => {
    const verified = verifiedUserId(socket);
    const claimed = socket.handshake.auth?.userId || socket.handshake.query?.userId;
    if (verified) {
      socket.join(`user_${verified}`);
    } else if (claimed && legacyAllowed()) {
      socket.join(`user_${claimed}`);
    }

    // Manual join (older apps): only your own room once tokens are required.
    socket.on("user:join_voice_room", (uid) => {
      if (verified ? String(uid) === verified : legacyAllowed()) socket.join(`user_${uid}`);
    });

    socket.on("call:reject", async ({ callId }) => {
      try {
        const call = await VoiceCall.findOne({ callId });
        if (!call) return;

        call.status = "missed";
        call.endedAt = new Date();
        await call.save();

        socket.to(`user_${call.caller}`).emit("call_rejected", { callId });
      } catch (error) {
        console.error("Call reject error:", error);
      }
    });
  });
};
