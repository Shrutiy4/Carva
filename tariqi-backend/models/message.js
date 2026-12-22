const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema(
  {
    ride: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ride",
      required: true,
      index: true,
    },
    chatRoom: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ChatRoom",
      required: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      refPath: "senderType",
    },
    senderType: {
      type: String,
      required: true,
      enum: ["Driver", "Client"],
    },
    senderName: {
      type: String,
      required: true,
      trim: true,
    },
    content: {
      type: String,
      required: true,
      maxlength: 2000,
    },
    clientMessageId: {
      type: String,
      default: undefined,
    },
    seq: {
      type: Number,
      required: true,
    },
    status: {
      type: String,
      enum: ["sent", "delivered", "read"],
      default: "sent",
    },
    deliveredTo: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, required: true },
        deliveredAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
    readBy: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, required: true },
        readAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
    timestamp: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  },
);

messageSchema.index({ ride: 1, seq: 1 }, { unique: true });
messageSchema.index(
  { ride: 1, sender: 1, clientMessageId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: "string" } },
  },
);

const Message = mongoose.model("Message", messageSchema);

module.exports = Message;
