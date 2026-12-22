const mongoose = require("mongoose");

const callSessionSchema = new mongoose.Schema(
  {
    ride: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ride",
      required: true,
      index: true,
    },
    caller: {
      id: { type: mongoose.Schema.Types.ObjectId, required: true },
      role: { type: String, enum: ["driver", "client"], required: true },
      name: { type: String, default: "" },
    },
    callee: {
      id: { type: mongoose.Schema.Types.ObjectId, required: true },
      role: { type: String, enum: ["driver", "client"], required: true },
      name: { type: String, default: "" },
    },
    status: {
      type: String,
      enum: [
        "ringing",
        "accepted",
        "active",
        "rejected",
        "cancelled",
        "ended",
        "missed",
        "failed",
      ],
      default: "ringing",
    },
    isLive: {
      type: Boolean,
      default: true,
      index: true,
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    acceptedAt: Date,
    connectedAt: Date,
    endedAt: Date,
    endedBy: mongoose.Schema.Types.ObjectId,
    endReason: String,
    durationSeconds: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true },
);

callSessionSchema.index(
  { ride: 1, isLive: 1 },
  {
    unique: true,
    partialFilterExpression: { isLive: true },
  },
);

const CallSession = mongoose.model("CallSession", callSessionSchema);

module.exports = CallSession;
