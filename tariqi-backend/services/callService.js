const crypto = require("crypto");
const mongoose = require("mongoose");
const config = require("../config/realtime");
const CallSession = require("../models/callSession");
const Driver = require("../models/driver");
const Client = require("../models/client");
const { assertRideParticipant } = require("./rideAuthService");
const { emitToUser, emitToUsers } = require("./realtimeEmitter");

const ringTimers = new Map();

const createCallError = (statusCode, code, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const assertValidCallId = (callId) => {
  if (!callId || !mongoose.Types.ObjectId.isValid(String(callId))) {
    throw createCallError(400, "INVALID_CALL_ID", "Invalid call ID");
  }
};

const getIceServers = (userId = "anon") => {
  const servers = [];
  const policy = config.calling.iceTransportPolicy;
  if (policy !== "relay" && config.calling.stunUrls.length > 0) {
    servers.push({ urls: config.calling.stunUrls });
  }
  if (config.calling.turnUrls.length > 0) {
    const turnEntry = { urls: config.calling.turnUrls };
    if (config.calling.turnSharedSecret) {
      // Coturn / RFC 5766 REST API ephemeral time-limited credential
      const expiry =
        Math.floor(Date.now() / 1000) + config.calling.turnTtlSeconds;
      const username = `${expiry}:${String(userId)}`;
      const credential = crypto
        .createHmac("sha1", config.calling.turnSharedSecret)
        .update(username)
        .digest("base64");
      turnEntry.username = username;
      turnEntry.credential = credential;
    } else {
      if (config.calling.turnUsername) {
        turnEntry.username = config.calling.turnUsername;
      }
      if (config.calling.turnCredential) {
        turnEntry.credential = config.calling.turnCredential;
      }
    }
    servers.push(turnEntry);
  }
  return servers;
};

const getRtcConfig = (userId) => ({
  iceServers: getIceServers(userId),
  iceTransportPolicy: config.calling.iceTransportPolicy,
});

const clearRingTimer = (callId) => {
  const key = String(callId);
  const timer = ringTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(key);
  }
};

const getUserDisplayName = async (userId, role) => {
  const Model = role === "driver" ? Driver : Client;
  const user = await Model.findById(userId)
    .select("firstName lastName")
    .lean();
  if (!user) return role === "driver" ? "Driver" : "Passenger";
  return `${user.firstName || ""} ${user.lastName || ""}`.trim() || "User";
};

const formatCallDto = (doc, recipientUserId = null) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const targetUser = recipientUserId || plain.caller?.id || "anon";
  return {
    callId: String(plain._id),
    rideId: String(plain.ride),
    caller: {
      id: String(plain.caller.id),
      role: plain.caller.role,
      name: plain.caller.name,
    },
    callee: {
      id: String(plain.callee.id),
      role: plain.callee.role,
      name: plain.callee.name,
    },
    status: plain.status,
    isLive: plain.isLive,
    startedAt: plain.startedAt,
    acceptedAt: plain.acceptedAt || null,
    connectedAt: plain.connectedAt || null,
    endedAt: plain.endedAt || null,
    endReason: plain.endReason || null,
    durationSeconds: plain.durationSeconds || 0,
    iceServers: getIceServers(targetUser),
    iceTransportPolicy: config.calling.iceTransportPolicy,
  };
};

const initiateCall = async ({
  rideId,
  callerId,
  callerRole,
  targetUserId,
}) => {
  const { ride, participantRole } = await assertRideParticipant({
    rideId,
    userId: callerId,
    role: callerRole,
    requireActiveRide: true,
  });

  let calleeId;
  let calleeRole;

  if (participantRole === "client") {
    if (targetUserId && String(targetUserId) !== String(ride.driver)) {
      throw createCallError(
        403,
        "UNAUTHORIZED_CALL_TARGET",
        "Passengers can only call the assigned driver for this ride",
      );
    }
    calleeId = String(ride.driver);
    calleeRole = "driver";
  } else {
    const passengerIds = (ride.passengers || []).map(String);
    if (passengerIds.length === 0) {
      throw createCallError(
        400,
        "NO_PASSENGERS",
        "No accepted passengers are in this ride to call",
      );
    }
    if (targetUserId) {
      if (!passengerIds.includes(String(targetUserId))) {
        throw createCallError(
          403,
          "UNAUTHORIZED_CALL_TARGET",
          "Target user is not a passenger in this ride",
        );
      }
      calleeId = String(targetUserId);
    } else if (passengerIds.length === 1) {
      calleeId = passengerIds[0];
    } else {
      throw createCallError(
        400,
        "TARGET_REQUIRED",
        "Specify targetUserId when multiple passengers are on the ride",
      );
    }
    calleeRole = "client";
  }

  if (String(callerId) === String(calleeId)) {
    throw createCallError(400, "CANNOT_CALL_SELF", "Cannot call yourself");
  }

  // Prevent duplicate active calls for the ride or either participant
  const existingUserCall = await CallSession.findOne({
    isLive: true,
    $or: [
      { ride: ride._id },
      { "caller.id": callerId },
      { "callee.id": callerId },
      { "caller.id": calleeId },
      { "callee.id": calleeId },
    ],
  }).lean();

  if (existingUserCall) {
    throw createCallError(
      409,
      "CALL_ALREADY_ACTIVE",
      "A call is already active or ringing for this ride or participant",
    );
  }

  const [callerName, calleeName] = await Promise.all([
    getUserDisplayName(callerId, participantRole),
    getUserDisplayName(calleeId, calleeRole),
  ]);

  let session;
  try {
    session = await CallSession.create({
      ride: ride._id,
      caller: { id: callerId, role: participantRole, name: callerName },
      callee: { id: calleeId, role: calleeRole, name: calleeName },
      status: "ringing",
      isLive: true,
      startedAt: new Date(),
    });
  } catch (err) {
    if (err.code === 11000) {
      throw createCallError(
        409,
        "CALL_ALREADY_ACTIVE",
        "A call is already active on this ride",
      );
    }
    throw err;
  }

  const callerDto = formatCallDto(session, callerId);
  const calleeDto = formatCallDto(session, calleeId);

  // Ring timeout handler
  const timer = setTimeout(async () => {
    try {
      const missed = await CallSession.findOneAndUpdate(
        { _id: session._id, isLive: true, status: "ringing" },
        {
          $set: {
            status: "missed",
            isLive: false,
            endedAt: new Date(),
            endReason: "no_answer",
          },
        },
        { new: true },
      );
      if (missed) {
        emitToUser(callerId, "call:ended", formatCallDto(missed, callerId));
        emitToUser(calleeId, "call:ended", formatCallDto(missed, calleeId));
      }
    } catch (_) {
      // Ignore cleanup errors
    } finally {
      clearRingTimer(session._id);
    }
  }, config.calling.ringTimeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  ringTimers.set(String(session._id), timer);

  emitToUser(calleeId, "call:incoming", calleeDto);

  return callerDto;
};

const acceptCall = async ({ callId, userId, role }) => {
  assertValidCallId(callId);
  const session = await CallSession.findById(callId).lean();
  if (!session) {
    throw createCallError(404, "CALL_NOT_FOUND", "Call session not found");
  }
  if (String(session.callee.id) !== String(userId)) {
    throw createCallError(
      403,
      "UNAUTHORIZED_CALL_ACTION",
      "Only the callee can accept this call",
    );
  }
  await assertRideParticipant({
    rideId: session.ride,
    userId,
    role,
    requireActiveRide: true,
  });

  if (!session.isLive || session.status !== "ringing") {
    throw createCallError(
      409,
      "CALL_NOT_RINGING",
      `Cannot accept call in state ${session.status}`,
    );
  }

  const updated = await CallSession.findOneAndUpdate(
    { _id: callId, isLive: true, status: "ringing" },
    {
      $set: {
        status: "accepted",
        acceptedAt: new Date(),
      },
    },
    { new: true },
  );

  if (!updated) {
    throw createCallError(
      409,
      "CALL_STATE_CONFLICT",
      "Call state changed before accept could be applied",
    );
  }

  clearRingTimer(callId);
  emitToUser(session.caller.id, "call:accepted", formatCallDto(updated, session.caller.id));
  return formatCallDto(updated, userId);
};

const rejectCall = async ({ callId, userId, reason }) => {
  assertValidCallId(callId);
  const session = await CallSession.findById(callId).lean();
  if (!session) {
    throw createCallError(404, "CALL_NOT_FOUND", "Call session not found");
  }
  if (String(session.callee.id) !== String(userId)) {
    throw createCallError(
      403,
      "UNAUTHORIZED_CALL_ACTION",
      "Only the callee can reject this call",
    );
  }

  const updated = await CallSession.findOneAndUpdate(
    { _id: callId, isLive: true, status: "ringing" },
    {
      $set: {
        status: "rejected",
        isLive: false,
        endedAt: new Date(),
        endedBy: userId,
        endReason: reason || "rejected",
      },
    },
    { new: true },
  );

  if (!updated) {
    throw createCallError(
      409,
      "CALL_NOT_RINGING",
      "Call is no longer ringing",
    );
  }

  clearRingTimer(callId);
  emitToUser(session.caller.id, "call:rejected", formatCallDto(updated, session.caller.id));
  return formatCallDto(updated, userId);
};

const cancelCall = async ({ callId, userId }) => {
  assertValidCallId(callId);
  const session = await CallSession.findById(callId).lean();
  if (!session) {
    throw createCallError(404, "CALL_NOT_FOUND", "Call session not found");
  }
  if (String(session.caller.id) !== String(userId)) {
    throw createCallError(
      403,
      "UNAUTHORIZED_CALL_ACTION",
      "Only the caller can cancel an outgoing call",
    );
  }

  const updated = await CallSession.findOneAndUpdate(
    { _id: callId, isLive: true, status: "ringing" },
    {
      $set: {
        status: "cancelled",
        isLive: false,
        endedAt: new Date(),
        endedBy: userId,
        endReason: "caller_cancelled",
      },
    },
    { new: true },
  );

  if (!updated) {
    throw createCallError(
      409,
      "CALL_NOT_RINGING",
      "Outgoing call is no longer ringing",
    );
  }

  clearRingTimer(callId);
  emitToUser(session.callee.id, "call:cancelled", formatCallDto(updated, session.callee.id));
  return formatCallDto(updated, userId);
};

const endCall = async ({ callId, userId, reason }) => {
  assertValidCallId(callId);
  const session = await CallSession.findById(callId).lean();
  if (!session) {
    throw createCallError(404, "CALL_NOT_FOUND", "Call session not found");
  }

  const isParticipant =
    String(session.caller.id) === String(userId) ||
    String(session.callee.id) === String(userId);
  if (!isParticipant) {
    throw createCallError(
      403,
      "UNAUTHORIZED_CALL_ACTION",
      "Only call participants can end this call",
    );
  }

  if (!session.isLive) {
    return formatCallDto(session);
  }

  const now = new Date();
  const baseStart = session.connectedAt || session.acceptedAt || session.startedAt;
  const durationSeconds =
    session.status === "active" || session.status === "accepted"
      ? Math.max(0, Math.round((now.getTime() - new Date(baseStart).getTime()) / 1000))
      : 0;

  const updated = await CallSession.findOneAndUpdate(
    { _id: callId, isLive: true },
    {
      $set: {
        status: "ended",
        isLive: false,
        endedAt: now,
        endedBy: userId,
        endReason: reason || "hangup",
        durationSeconds,
      },
    },
    { new: true },
  );

  clearRingTimer(callId);
  if (!updated) {
    const latest = await CallSession.findById(callId).lean();
    return formatCallDto(latest, userId);
  }

  emitToUser(session.caller.id, "call:ended", formatCallDto(updated, session.caller.id));
  emitToUser(session.callee.id, "call:ended", formatCallDto(updated, session.callee.id));
  return formatCallDto(updated, userId);
};

const relaySignalling = async ({ callId, userId, role, type, payload }) => {
  assertValidCallId(callId);

  const session = await CallSession.findById(callId).lean();
  if (!session) {
    throw createCallError(404, "CALL_NOT_FOUND", "Call session not found");
  }

  if (
    !session.isLive ||
    !["accepted", "active"].includes(session.status)
  ) {
    throw createCallError(
      409,
      "CALL_NOT_ACTIVE",
      "Signalling is only permitted after the call is accepted and still active",
    );
  }

  const isCaller = String(session.caller.id) === String(userId);
  const isCallee = String(session.callee.id) === String(userId);
  if (!isCaller && !isCallee) {
    throw createCallError(
      403,
      "UNAUTHORIZED_SIGNALLING",
      "You are not a participant of this call",
    );
  }

  await assertRideParticipant({
    rideId: session.ride,
    userId,
    role,
    requireActiveRide: true,
  });

  if (type === "offer") {
    if (!isCaller) {
      throw createCallError(
        403,
        "UNAUTHORIZED_SIGNALLING",
        "Only the caller may send an SDP offer",
      );
    }
    if (
      !payload ||
      typeof payload.sdp !== "string" ||
      payload.sdp.length === 0 ||
      payload.sdp.length > 65536
    ) {
      throw createCallError(400, "INVALID_SDP", "Invalid SDP offer payload");
    }
  } else if (type === "answer") {
    if (!isCallee) {
      throw createCallError(
        403,
        "UNAUTHORIZED_SIGNALLING",
        "Only the callee may send an SDP answer",
      );
    }
    if (
      !payload ||
      typeof payload.sdp !== "string" ||
      payload.sdp.length === 0 ||
      payload.sdp.length > 65536
    ) {
      throw createCallError(400, "INVALID_SDP", "Invalid SDP answer payload");
    }
    await CallSession.findOneAndUpdate(
      { _id: callId, isLive: true, status: "accepted" },
      { $set: { status: "active", connectedAt: new Date() } },
    );
  } else if (type === "ice-candidate") {
    if (
      !payload ||
      typeof payload.candidate !== "string" ||
      payload.candidate.length === 0 ||
      payload.candidate.length > 4096
    ) {
      throw createCallError(
        400,
        "INVALID_ICE_CANDIDATE",
        "Invalid ICE candidate payload",
      );
    }
  } else {
    throw createCallError(
      400,
      "UNSUPPORTED_SIGNAL",
      "Unsupported signalling event type",
    );
  }

  const peerId = isCaller ? String(session.callee.id) : String(session.caller.id);
  const eventMap = {
    offer: "call:offer",
    answer: "call:answer",
    "ice-candidate": "call:ice-candidate",
  };

  emitToUser(peerId, eventMap[type], {
    callId: String(session._id),
    rideId: String(session.ride),
    fromUserId: String(userId),
    payload,
  });

  return { relayedTo: peerId };
};

const getActiveCallForRide = async ({ rideId, userId, role }) => {
  await assertRideParticipant({ rideId, userId, role });
  const session = await CallSession.findOne({
    ride: rideId,
    isLive: true,
    $or: [{ "caller.id": userId }, { "callee.id": userId }],
  }).lean();
  return session ? formatCallDto(session, userId) : null;
};

const endCallsForRide = async (rideId, reason = "ride_ended") => {
  const liveCalls = await CallSession.find({ ride: rideId, isLive: true }).lean();
  for (const call of liveCalls) {
    clearRingTimer(call._id);
    const now = new Date();
    const updated = await CallSession.findOneAndUpdate(
      { _id: call._id, isLive: true },
      {
        $set: {
          status: "ended",
          isLive: false,
          endedAt: now,
          endReason: reason,
        },
      },
      { new: true },
    );
    if (updated) {
      emitToUser(call.caller.id, "call:ended", formatCallDto(updated, call.caller.id));
      emitToUser(call.callee.id, "call:ended", formatCallDto(updated, call.callee.id));
    }
  }
};

const cleanupLiveCallsForUser = async (userId, reason = "peer_disconnected") => {
  const liveCalls = await CallSession.find({
    isLive: true,
    $or: [{ "caller.id": userId }, { "callee.id": userId }],
  }).lean();
  for (const call of liveCalls) {
    await endCall({ callId: call._id, userId, reason }).catch(() => {});
  }
};

module.exports = {
  getIceServers,
  getRtcConfig,
  initiateCall,
  acceptCall,
  rejectCall,
  cancelCall,
  endCall,
  relaySignalling,
  getActiveCallForRide,
  endCallsForRide,
  cleanupLiveCallsForUser,
};
