const mongoose = require("mongoose");
const config = require("../config/realtime");
const ChatRoom = require("../models/chat");
const Message = require("../models/message");
const Driver = require("../models/driver");
const Client = require("../models/client");
const Notification = require("../models/Notification");
const { sharedRateLimiter } = require("../middleware/rateLimit");
const { assertRideParticipant, getRideParticipantIds } = require("./rideAuthService");
const { emitToRide, emitToUsers } = require("./realtimeEmitter");

const createChatError = (statusCode, code, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const formatMessageDto = (doc) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    _id: String(plain._id),
    rideId: String(plain.ride),
    sender: String(plain.sender?._id || plain.sender),
    senderType: plain.senderType,
    senderName: plain.senderName || "",
    content: plain.content,
    clientMessageId: plain.clientMessageId || null,
    seq: plain.seq,
    status: plain.status || "sent",
    deliveredTo: plain.deliveredTo || [],
    readBy: plain.readBy || [],
    timestamp: (plain.timestamp || plain.createdAt || new Date()).toISOString
      ? new Date(plain.timestamp || plain.createdAt).toISOString()
      : plain.timestamp,
  };
};

const createOrGetChatRoom = async ({ rideId, userId, role }) => {
  const { ride } = await assertRideParticipant({
    rideId,
    userId,
    role,
  });

  const participantIds = getRideParticipantIds(ride);
  const chatRoom = await ChatRoom.findOneAndUpdate(
    { ride: ride._id },
    {
      $setOnInsert: {
        ride: ride._id,
        messageSeq: 0,
      },
      $addToSet: {
        participants: { $each: participantIds },
      },
    },
    { new: true, upsert: true },
  );

  return chatRoom;
};

const validateMessageInput = (content, clientMessageId) => {
  if (typeof content !== "string" || content.trim().length === 0) {
    throw createChatError(400, "EMPTY_MESSAGE", "Message content cannot be empty");
  }
  const trimmed = content.trim();
  if (trimmed.length > config.chat.maxLength) {
    throw createChatError(
      400,
      "MESSAGE_TOO_LONG",
      `Message cannot exceed ${config.chat.maxLength} characters`,
    );
  }
  if (Buffer.byteLength(trimmed, "utf8") > config.chat.maxPayloadBytes) {
    throw createChatError(
      413,
      "PAYLOAD_TOO_LARGE",
      `Message payload exceeds ${config.chat.maxPayloadBytes} bytes`,
    );
  }
  if (
    clientMessageId !== undefined &&
    clientMessageId !== null &&
    (typeof clientMessageId !== "string" || clientMessageId.length > 128)
  ) {
    throw createChatError(
      400,
      "INVALID_CLIENT_MESSAGE_ID",
      "clientMessageId must be a string up to 128 characters",
    );
  }
  return {
    content: trimmed,
    clientMessageId:
      typeof clientMessageId === "string" && clientMessageId.trim()
        ? clientMessageId.trim()
        : undefined,
  };
};

const sendMessage = async ({
  rideId,
  userId,
  role,
  content,
  clientMessageId,
}) => {
  const rate = sharedRateLimiter.check(`chat:${userId}:${rideId}`, {
    windowMs: config.chat.rateLimitWindowMs,
    max: config.chat.rateLimitMax,
  });
  if (!rate.allowed) {
    throw createChatError(
      429,
      "RATE_LIMITED",
      "You are sending messages too quickly. Please slow down.",
    );
  }

  const { ride, participantRole } = await assertRideParticipant({
    rideId,
    userId,
    role,
  });

  const validated = validateMessageInput(content, clientMessageId);

  // Deduplicate if client retries with same clientMessageId
  if (validated.clientMessageId) {
    const existing = await Message.findOne({
      ride: ride._id,
      sender: userId,
      clientMessageId: validated.clientMessageId,
    }).lean();
    if (existing) {
      return {
        message: formatMessageDto(existing),
        deduplicated: true,
      };
    }
  }

  const senderModel = participantRole === "driver" ? Driver : Client;
  const sender = await senderModel
    .findById(userId)
    .select("firstName lastName")
    .lean();
  if (!sender) {
    throw createChatError(404, "SENDER_NOT_FOUND", "Sender not found");
  }
  const senderName = `${sender.firstName} ${sender.lastName}`.trim();
  const senderType = participantRole === "driver" ? "Driver" : "Client";
  const now = new Date();
  const participantIds = getRideParticipantIds(ride);

  // Ensure room exists and atomically reserve next sequence number
  const updatedRoom = await ChatRoom.findOneAndUpdate(
    { ride: ride._id },
    {
      $setOnInsert: { ride: ride._id },
      $addToSet: { participants: { $each: participantIds } },
      $inc: { messageSeq: 1 },
      $set: { lastMessage: now },
    },
    { new: true, upsert: true },
  );

  const seq = updatedRoom.messageSeq;
  let createdMessage;
  try {
    createdMessage = await Message.create({
      ride: ride._id,
      chatRoom: updatedRoom._id,
      sender: userId,
      senderType,
      senderName,
      content: validated.content,
      clientMessageId: validated.clientMessageId,
      seq,
      status: "sent",
      timestamp: now,
    });
  } catch (err) {
    // Handle concurrent duplicate clientMessageId race cleanly
    if (err.code === 11000 && validated.clientMessageId) {
      const existing = await Message.findOne({
        ride: ride._id,
        sender: userId,
        clientMessageId: validated.clientMessageId,
      }).lean();
      if (existing) {
        return {
          message: formatMessageDto(existing),
          deduplicated: true,
        };
      }
    }
    throw err;
  }

  // Keep embedded ChatRoom.messages synchronized for backward compatibility
  await ChatRoom.updateOne(
    { _id: updatedRoom._id },
    {
      $push: {
        messages: {
          _id: createdMessage._id,
          sender: userId,
          senderType,
          content: validated.content,
          clientMessageId: validated.clientMessageId,
          seq,
          timestamp: now,
        },
      },
    },
  );

  // Persist notifications for offline / backgrounded participants
  const otherParticipants = participantIds.filter((id) => id !== String(userId));
  await Promise.all(
    otherParticipants.map((participantId) =>
      Notification.create({
        recipient: participantId,
        type: "chat_message",
        message: `New message from ${senderName}: ${validated.content.substring(
          0,
          50,
        )}${validated.content.length > 50 ? "..." : ""}`,
        ride: ride._id,
      }),
    ),
  );

  const dto = formatMessageDto(createdMessage);

  emitToRide(ride._id, "chat:new_message", dto);
  emitToUsers(otherParticipants, "chat:new_message_notification", {
    rideId: String(ride._id),
    message: dto,
  });

  return {
    message: dto,
    deduplicated: false,
  };
};

const getMessages = async ({
  rideId,
  userId,
  role,
  limit,
  beforeSeq,
  afterSeq,
  since,
  paginated = false,
}) => {
  const { ride } = await assertRideParticipant({
    rideId,
    userId,
    role,
  });

  const chatRoom = await ChatRoom.findOne({ ride: ride._id }).lean();
  if (!chatRoom) {
    // Check if any messages exist in Message collection
    const count = await Message.countDocuments({ ride: ride._id });
    if (count === 0) {
      throw createChatError(404, "CHAT_ROOM_NOT_FOUND", "Chat room not found");
    }
  }

  const parsedLimit = Math.min(
    Math.max(1, Number(limit) || config.chat.defaultPageLimit),
    config.chat.maxPageLimit,
  );

  const filter = { ride: ride._id };
  if (afterSeq !== undefined && afterSeq !== null && afterSeq !== "") {
    const seqNum = Number(afterSeq);
    if (!Number.isFinite(seqNum) || seqNum < 0) {
      throw createChatError(400, "INVALID_CURSOR", "Invalid afterSeq parameter");
    }
    filter.seq = { $gt: seqNum };
  } else if (beforeSeq !== undefined && beforeSeq !== null && beforeSeq !== "") {
    const seqNum = Number(beforeSeq);
    if (!Number.isFinite(seqNum) || seqNum < 1) {
      throw createChatError(400, "INVALID_CURSOR", "Invalid beforeSeq parameter");
    }
    filter.seq = { $lt: seqNum };
  } else if (since) {
    const sinceDate = new Date(since);
    if (Number.isNaN(sinceDate.getTime())) {
      throw createChatError(400, "INVALID_SINCE", "Invalid since timestamp");
    }
    filter.timestamp = { $gt: sinceDate };
  }

  const isTailPage =
    (paginated || limit) && !beforeSeq && !afterSeq && !since;
  const sortOrder = beforeSeq || isTailPage ? -1 : 1;
  let query = Message.find(filter).sort({ seq: sortOrder });
  if (paginated || limit || beforeSeq || afterSeq || since) {
    query = query.limit(parsedLimit + 1);
  }

  const docs = await query.lean();
  let hasMore = false;
  let sliced = docs;

  if (paginated || limit || beforeSeq || afterSeq || since) {
    if (docs.length > parsedLimit) {
      hasMore = true;
      sliced = docs.slice(0, parsedLimit);
    }
    if (beforeSeq || isTailPage) {
      sliced = sliced.reverse();
    }
  }

  // Fallback for legacy embedded messages created before Message collection existed
  if (
    sliced.length === 0 &&
    !afterSeq &&
    !beforeSeq &&
    !since &&
    chatRoom?.messages?.length > 0
  ) {
    const legacy = await Promise.all(
      chatRoom.messages.map(async (msg, idx) => {
        const senderModel = msg.senderType === "Driver" ? Driver : Client;
        const senderDoc = await senderModel
          .findById(msg.sender)
          .select("firstName lastName")
          .lean();
        const senderName = senderDoc
          ? `${senderDoc.firstName} ${senderDoc.lastName}`.trim()
          : "";
        return {
          _id: String(msg._id),
          rideId: String(ride._id),
          sender: String(msg.sender),
          senderType: msg.senderType,
          senderName,
          content: msg.content,
          seq: msg.seq || idx + 1,
          status: "sent",
          deliveredTo: [],
          readBy: [],
          timestamp: new Date(msg.timestamp || Date.now()).toISOString(),
        };
      }),
    );

    if (paginated) {
      return {
        messages: legacy,
        hasMore: false,
        latestSeq: legacy.length ? legacy[legacy.length - 1].seq : 0,
      };
    }
    return legacy;
  }

  const formatted = sliced.map(formatMessageDto);
  if (paginated || limit || beforeSeq || afterSeq || since) {
    const latestSeq = formatted.length
      ? formatted[formatted.length - 1].seq
      : Number(afterSeq || 0);
    return {
      messages: formatted,
      hasMore,
      latestSeq,
    };
  }

  return formatted;
};

const acknowledgeMessages = async ({
  rideId,
  userId,
  role,
  messageIds,
  type = "delivered",
}) => {
  if (!["delivered", "read"].includes(type)) {
    throw createChatError(
      400,
      "INVALID_ACK_TYPE",
      "Ack type must be 'delivered' or 'read'",
    );
  }
  if (!Array.isArray(messageIds) || messageIds.length === 0) {
    throw createChatError(
      400,
      "INVALID_MESSAGE_IDS",
      "messageIds must be a non-empty array",
    );
  }

  const { ride } = await assertRideParticipant({ rideId, userId, role });
  const now = new Date();
  const updatedIds = [];

  for (const messageId of messageIds.slice(0, 100)) {
    if (!mongoose.Types.ObjectId.isValid(String(messageId))) continue;
    const filter = {
      _id: messageId,
      ride: ride._id,
      sender: { $ne: userId },
    };

    const msg = await Message.findOne(filter);
    if (!msg) continue;

    let changed = false;
    const hasDelivered = msg.deliveredTo.some(
      (entry) => String(entry.user) === String(userId),
    );
    if (!hasDelivered) {
      msg.deliveredTo.push({ user: userId, deliveredAt: now });
      if (msg.status === "sent") {
        msg.status = "delivered";
      }
      changed = true;
    }

    if (type === "read") {
      const hasRead = msg.readBy.some(
        (entry) => String(entry.user) === String(userId),
      );
      if (!hasRead) {
        msg.readBy.push({ user: userId, readAt: now });
        msg.status = "read";
        changed = true;
      }
    }

    if (changed) {
      await msg.save();
      updatedIds.push(String(msg._id));
    }
  }

  if (updatedIds.length > 0) {
    emitToRide(ride._id, "chat:message_status", {
      rideId: String(ride._id),
      messageIds: updatedIds,
      status: type,
      byUserId: String(userId),
      timestamp: now.toISOString(),
    });
  }

  return { updatedIds, status: type };
};

module.exports = {
  createOrGetChatRoom,
  sendMessage,
  getMessages,
  acknowledgeMessages,
  formatMessageDto,
};
