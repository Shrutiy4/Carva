const jwt = require("jsonwebtoken");
const socketIo = require("socket.io");
const {
  setIo,
  rideRoom,
  userRoom,
} = require("../services/realtimeEmitter");
const { assertRideParticipant } = require("../services/rideAuthService");
const {
  processLiveLocationUpdate,
  getRideLocationsSnapshot,
} = require("../services/locationService");
const chatService = require("../services/chatService");
const callService = require("../services/callService");

const userSockets = new Map();
const disconnectCallTimers = new Map();

const extractSocketToken = (socket) => {
  const authToken = socket.handshake?.auth?.token;
  if (typeof authToken === "string" && authToken.trim()) {
    return authToken.replace(/^Bearer\s+/i, "").trim();
  }
  const authHeader = socket.handshake?.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const queryToken = socket.handshake?.query?.token;
  if (typeof queryToken === "string" && queryToken.trim()) {
    return queryToken.replace(/^Bearer\s+/i, "").trim();
  }
  return "";
};

const safeAck = (ack, payload) => {
  if (typeof ack === "function") {
    try {
      ack(payload);
    } catch (_) {
      // Ignore ack serialization/callback errors
    }
  }
};

const ackError = (ack, err) => {
  safeAck(ack, {
    ok: false,
    code: err.code || "INTERNAL_ERROR",
    message: err.message || "Request failed",
  });
};

const addUserSocket = (userId, socketId) => {
  const uid = String(userId);
  if (!userSockets.has(uid)) {
    userSockets.set(uid, new Set());
  }
  userSockets.get(uid).add(socketId);

  const pendingTimer = disconnectCallTimers.get(uid);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    disconnectCallTimers.delete(uid);
  }
};

const removeUserSocket = (userId, socketId) => {
  const uid = String(userId);
  const set = userSockets.get(uid);
  if (!set) return 0;
  set.delete(socketId);
  if (set.size === 0) {
    userSockets.delete(uid);
    return 0;
  }
  return set.size;
};

const initSocketServer = (httpServer, options = {}) => {
  const io = socketIo(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
    pingInterval: 20000,
    pingTimeout: 20000,
    ...options,
  });

  setIo(io);

  io.use((socket, next) => {
    try {
      const token = extractSocketToken(socket);
      if (!token) {
        return next(new Error("UNAUTHORIZED: missing authentication token"));
      }
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (!decoded || !decoded.id || !decoded.role) {
        return next(new Error("UNAUTHORIZED: invalid token payload"));
      }
      socket.user = {
        id: String(decoded.id),
        role: String(decoded.role),
      };
      return next();
    } catch (_err) {
      return next(new Error("UNAUTHORIZED: invalid or expired token"));
    }
  });

  io.on("connection", (socket) => {
    const { id: userId, role } = socket.user;
    addUserSocket(userId, socket.id);
    socket.join(userRoom(userId));

    const handleJoinRide = async (payload, ack) => {
      try {
        const rideId =
          typeof payload === "string" ? payload : payload?.rideId;
        const { ride, participantRole } = await assertRideParticipant({
          rideId,
          userId,
          role,
        });
        const roomName = rideRoom(ride._id);
        await socket.join(roomName);
        safeAck(ack, {
          ok: true,
          rideId: String(ride._id),
          role: participantRole,
          status: ride.status,
          lifecycleStatus: ride.lifecycleStatus,
        });
      } catch (err) {
        ackError(ack, err);
      }
    };

    socket.on("ride:join", handleJoinRide);
    socket.on("join-ride", handleJoinRide);

    socket.on("ride:leave", async (payload, ack) => {
      try {
        const rideId =
          typeof payload === "string" ? payload : payload?.rideId;
        if (rideId) {
          await socket.leave(rideRoom(rideId));
        }
        safeAck(ack, { ok: true });
      } catch (err) {
        ackError(ack, err);
      }
    });

    // Live GPS Tracking Events
    socket.on("location:update", async (payload, ack) => {
      try {
        if (!payload || typeof payload !== "object") {
          return safeAck(ack, {
            ok: false,
            code: "INVALID_PAYLOAD",
            message: "Invalid location payload",
          });
        }
        const { rideId, lat, lng, accuracy, heading, speed, timestamp } =
          payload;
        const result = await processLiveLocationUpdate({
          rideId,
          userId,
          role,
          payload: { lat, lng, accuracy, heading, speed, timestamp },
        });
        safeAck(ack, {
          ok: true,
          throttled: result.throttled,
          deduplicated: result.deduplicated,
          timestamp: result.entry?.updatedAt || new Date().toISOString(),
        });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("location:request_snapshot", async (payload, ack) => {
      try {
        const rideId =
          typeof payload === "string" ? payload : payload?.rideId;
        const snapshot = await getRideLocationsSnapshot({
          rideId,
          userId,
          role,
        });
        safeAck(ack, { ok: true, ...snapshot });
      } catch (err) {
        ackError(ack, err);
      }
    });

    // Real-Time Messaging Events
    socket.on("chat:send", async (payload, ack) => {
      try {
        if (!payload || typeof payload !== "object") {
          return safeAck(ack, {
            ok: false,
            code: "INVALID_PAYLOAD",
            message: "Invalid chat payload",
          });
        }
        const { rideId, content, clientMessageId } = payload;
        const result = await chatService.sendMessage({
          rideId,
          userId,
          role,
          content,
          clientMessageId,
        });
        safeAck(ack, {
          ok: true,
          deduplicated: result.deduplicated,
          message: result.message,
        });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("chat:ack", async (payload, ack) => {
      try {
        if (!payload || typeof payload !== "object") {
          return safeAck(ack, {
            ok: false,
            code: "INVALID_PAYLOAD",
            message: "Invalid ack payload",
          });
        }
        const { rideId, messageIds, type } = payload;
        const result = await chatService.acknowledgeMessages({
          rideId,
          userId,
          role,
          messageIds,
          type,
        });
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("chat:sync", async (payload, ack) => {
      try {
        if (!payload || typeof payload !== "object") {
          return safeAck(ack, {
            ok: false,
            code: "INVALID_PAYLOAD",
            message: "Invalid sync payload",
          });
        }
        const { rideId, afterSeq, since, limit } = payload;
        const result = await chatService.getMessages({
          rideId,
          userId,
          role,
          afterSeq,
          since,
          limit,
          paginated: true,
        });
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        ackError(ack, err);
      }
    });

    // Voice Calling & WebRTC Signalling Events
    socket.on("call:initiate", async (payload, ack) => {
      try {
        const { rideId, targetUserId } = payload || {};
        const session = await callService.initiateCall({
          rideId,
          callerId: userId,
          callerRole: role,
          targetUserId,
        });
        safeAck(ack, { ok: true, call: session });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:accept", async (payload, ack) => {
      try {
        const { callId } = payload || {};
        const session = await callService.acceptCall({
          callId,
          userId,
          role,
        });
        safeAck(ack, { ok: true, call: session });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:reject", async (payload, ack) => {
      try {
        const { callId, reason } = payload || {};
        const session = await callService.rejectCall({
          callId,
          userId,
          reason,
        });
        safeAck(ack, { ok: true, call: session });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:cancel", async (payload, ack) => {
      try {
        const { callId } = payload || {};
        const session = await callService.cancelCall({
          callId,
          userId,
        });
        safeAck(ack, { ok: true, call: session });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:end", async (payload, ack) => {
      try {
        const { callId, reason } = payload || {};
        const session = await callService.endCall({
          callId,
          userId,
          reason,
        });
        safeAck(ack, { ok: true, call: session });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:offer", async (payload, ack) => {
      try {
        const { callId, sdp } = payload || {};
        await callService.relaySignalling({
          callId,
          userId,
          role,
          type: "offer",
          payload: sdp || payload?.payload,
        });
        safeAck(ack, { ok: true });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:answer", async (payload, ack) => {
      try {
        const { callId, sdp } = payload || {};
        await callService.relaySignalling({
          callId,
          userId,
          role,
          type: "answer",
          payload: sdp || payload?.payload,
        });
        safeAck(ack, { ok: true });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("call:ice-candidate", async (payload, ack) => {
      try {
        const { callId, candidate } = payload || {};
        await callService.relaySignalling({
          callId,
          userId,
          role,
          type: "ice-candidate",
          payload: candidate || payload?.payload,
        });
        safeAck(ack, { ok: true });
      } catch (err) {
        ackError(ack, err);
      }
    });

    socket.on("disconnect", () => {
      const remaining = removeUserSocket(userId, socket.id);
      if (remaining === 0) {
        const graceMs = Number(process.env.CALL_DISCONNECT_GRACE_MS) || 8000;
        const timer = setTimeout(() => {
          disconnectCallTimers.delete(userId);
          if (!userSockets.has(userId)) {
            callService
              .cleanupLiveCallsForUser(userId, "peer_disconnected")
              .catch(() => {});
          }
        }, graceMs);
        if (typeof timer.unref === "function") timer.unref();
        disconnectCallTimers.set(userId, timer);
      }
    });
  });

  return io;
};

module.exports = {
  initSocketServer,
};
