const mongoose = require("mongoose");

const rideSchema = new mongoose.Schema({
  driver: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Driver",
    required: true,
  },
  passengers: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
    },
  ],
  rejectedClients: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
    },
  ],
  passengersLeft: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
    },
  ],
  route: {
    type: [
      {
        lat: { type: Number, required: true, min: -90, max: 90 },
        lng: { type: Number, required: true, min: -180, max: 180 },
      },
    ],
    required: true,
    _id: false,
  },
  availableSeats: {
    type: Number,
    required: true,
    min: 0,
  },
  kickedClients: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
    },
  ],
  createdAt: {
    type: Date,
    default: Date.now,
  },
  status: {
    type: String,
    enum: ["active", "completed", "cancelled"],
    default: "active",
  },
  lifecycleStatus: {
    type: String,
    enum: [
      "CREATED",
      "ACCEPTED",
      "ARRIVING",
      "IN_PROGRESS",
      "COMPLETED",
      "CANCELLED",
    ],
    default: "CREATED",
  },
  arrivingAt: Date,
  startedAt: Date,
  completedAt: Date,
  cancelledAt: Date,
});

const Ride = mongoose.model("Ride", rideSchema);

module.exports = Ride;
