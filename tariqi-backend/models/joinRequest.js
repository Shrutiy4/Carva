const mongoose = require("mongoose");
const joinRequestSchema = new mongoose.Schema(
  {
    ride: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ride",
      required: true,
    },
    client: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      required: true,
    },
    status: {
      type: String,
      enum: ["pending", "accepted", "rejected", "finished", "cancelled"],
      default: "pending",
    },
    lifecycleStatus: {
      type: String,
      enum: [
        "REQUESTED",
        "ACCEPTED",
        "ARRIVING",
        "IN_PROGRESS",
        "COMPLETED",
        "CANCELLED",
        "REJECTED",
      ],
      default: "REQUESTED",
    },
    requestedAt: Date,
    arrivingAt: Date,
    startedAt: Date,
    finishedAt: Date,
    cancelledAt: Date,

    locationSharingEnabled: {
      type: Boolean,
      default: false,
    },

    pickupVerification: {
      pinHash: {
        type: String,
        select: false,
      },
      pinSalt: {
        type: String,
        select: false,
      },
      pinEncrypted: {
        type: String,
        select: false,
      },
      issuedAt: Date,
      expiresAt: Date,
      attempts: {
        type: Number,
        default: 0,
      },
      maxAttempts: {
        type: Number,
        default: 5,
      },
      lockedUntil: Date,
      verified: {
        type: Boolean,
        default: false,
      },
      verifiedAt: Date,
      verifiedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Driver",
      },
      invalidated: {
        type: Boolean,
        default: false,
      },
      invalidatedAt: Date,
      invalidationReason: String,
    },

    price: {
      type: Number,
      required: false,
    },

    // Distance calculation for this specific trip
    distance: {
      type: Number,
      required: false,
    },

    // Payment status
    payment: {
      status: {
        type: String,
        enum: ["pending", "completed", "failed", "refunded"],
        default: "pending",
      },
      method: {
        type: String,
        enum: ["cash", "card", "wallet"],
        default: "cash",
      },
      transactionId: String,
      paidAt: Date,
    },

    // Trip status specific to this passenger
    tripStatus: {
      pickedUp: {
        type: Boolean,
        default: false,
      },
      pickedUpAt: Date,
      droppedOff: {
        type: Boolean,
        default: false,
      },
      droppedOffAt: Date,
    },

    approvals: [
      {
        user: {
          type: mongoose.Schema.Types.ObjectId,
          required: true,
        },
        role: {
          type: String,
          enum: ["driver", "client"],
          required: true,
        },
        approved: {
          type: Boolean,
          default: null,
        },
      },
    ],

    pickup: {
      type: { lat: Number, lng: Number },
      required: false,
    },

    dropoff: {
      type: { lat: Number, lng: Number },
      required: false,
    },
  },
  { timestamps: true },
);

const sanitizePickupVerification = (_doc, ret) => {
  if (ret && ret.pickupVerification && typeof ret.pickupVerification === "object") {
    delete ret.pickupVerification.pinHash;
    delete ret.pickupVerification.pinSalt;
    delete ret.pickupVerification.pinEncrypted;
  }
  return ret;
};

joinRequestSchema.set("toJSON", { transform: sanitizePickupVerification });
joinRequestSchema.set("toObject", { transform: sanitizePickupVerification });

const JoinRequest = mongoose.model("JoinRequest", joinRequestSchema);

module.exports = JoinRequest;
