const Ride = require("../models/ride");
const JoinRequest = require("../models/joinRequest");
const Client = require("../models/client");
const Driver = require("../models/driver");
const Notification = require("../models/Notification");
const { emitToRide, emitToUsers } = require("./realtimeEmitter");
const { locationStore } = require("./locationService");
const { endCallsForRide } = require("./callService");

const BOOKING_STATES = Object.freeze({
  REQUESTED: "REQUESTED",
  ACCEPTED: "ACCEPTED",
  ARRIVING: "ARRIVING",
  IN_PROGRESS: "IN_PROGRESS",
  COMPLETED: "COMPLETED",
  CANCELLED: "CANCELLED",
  REJECTED: "REJECTED",
});

const RIDE_STATES = Object.freeze({
  CREATED: "CREATED",
  ACCEPTED: "ACCEPTED",
  ARRIVING: "ARRIVING",
  IN_PROGRESS: "IN_PROGRESS",
  COMPLETED: "COMPLETED",
  CANCELLED: "CANCELLED",
});

const BOOKING_TRANSITIONS = Object.freeze({
  [BOOKING_STATES.REQUESTED]: [
    BOOKING_STATES.ACCEPTED,
    BOOKING_STATES.REJECTED,
    BOOKING_STATES.CANCELLED,
  ],
  [BOOKING_STATES.ACCEPTED]: [
    BOOKING_STATES.ARRIVING,
    BOOKING_STATES.CANCELLED,
  ],
  [BOOKING_STATES.ARRIVING]: [
    BOOKING_STATES.IN_PROGRESS,
    BOOKING_STATES.CANCELLED,
  ],
  [BOOKING_STATES.IN_PROGRESS]: [
    BOOKING_STATES.COMPLETED,
    BOOKING_STATES.CANCELLED,
  ],
  [BOOKING_STATES.COMPLETED]: [],
  [BOOKING_STATES.CANCELLED]: [],
  [BOOKING_STATES.REJECTED]: [],
});

const RIDE_TRANSITIONS = Object.freeze({
  [RIDE_STATES.CREATED]: [
    RIDE_STATES.ACCEPTED,
    RIDE_STATES.ARRIVING,
    RIDE_STATES.IN_PROGRESS,
    RIDE_STATES.COMPLETED,
    RIDE_STATES.CANCELLED,
  ],
  [RIDE_STATES.ACCEPTED]: [
    RIDE_STATES.ARRIVING,
    RIDE_STATES.IN_PROGRESS,
    RIDE_STATES.COMPLETED,
    RIDE_STATES.CANCELLED,
  ],
  [RIDE_STATES.ARRIVING]: [
    RIDE_STATES.IN_PROGRESS,
    RIDE_STATES.COMPLETED,
    RIDE_STATES.CANCELLED,
  ],
  [RIDE_STATES.IN_PROGRESS]: [
    RIDE_STATES.COMPLETED,
    RIDE_STATES.CANCELLED,
  ],
  [RIDE_STATES.COMPLETED]: [],
  [RIDE_STATES.CANCELLED]: [],
});

const LEGACY_BOOKING_STATUS_MAP = Object.freeze({
  pending: BOOKING_STATES.REQUESTED,
  accepted: BOOKING_STATES.ACCEPTED,
  rejected: BOOKING_STATES.REJECTED,
  finished: BOOKING_STATES.COMPLETED,
  cancelled: BOOKING_STATES.CANCELLED,
});

const resolveBookingLifecycleState = (joinRequest) => {
  if (!joinRequest) return null;
  if (
    joinRequest.lifecycleStatus &&
    Object.values(BOOKING_STATES).includes(joinRequest.lifecycleStatus)
  ) {
    return joinRequest.lifecycleStatus;
  }
  if (joinRequest.tripStatus?.droppedOff) return BOOKING_STATES.COMPLETED;
  if (joinRequest.tripStatus?.pickedUp) return BOOKING_STATES.IN_PROGRESS;
  return LEGACY_BOOKING_STATUS_MAP[joinRequest.status] || BOOKING_STATES.REQUESTED;
};

const resolveRideLifecycleState = (ride) => {
  if (!ride) return null;
  if (ride.status === "completed") return RIDE_STATES.COMPLETED;
  if (ride.status === "cancelled") return RIDE_STATES.CANCELLED;
  if (
    ride.lifecycleStatus &&
    Object.values(RIDE_STATES).includes(ride.lifecycleStatus)
  ) {
    return ride.lifecycleStatus;
  }
  return RIDE_STATES.CREATED;
};

const createLifecycleError = (statusCode, code, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const assertBookingTransition = (
  currentState,
  targetState,
  { pickupVerified = false } = {},
) => {
  if (!Object.values(BOOKING_STATES).includes(targetState)) {
    throw createLifecycleError(
      400,
      "INVALID_STATE",
      `Unsupported booking state: ${targetState}`,
    );
  }

  const allowed = BOOKING_TRANSITIONS[currentState] || [];
  if (!allowed.includes(targetState)) {
    throw createLifecycleError(
      400,
      "INVALID_STATE_TRANSITION",
      `Cannot transition booking from ${currentState} to ${targetState}`,
    );
  }

  if (targetState === BOOKING_STATES.IN_PROGRESS && !pickupVerified) {
    throw createLifecycleError(
      403,
      "PIN_REQUIRED",
      "Pickup PIN verification is required before transitioning to IN_PROGRESS",
    );
  }
};

const assertRideTransition = (currentState, targetState) => {
  if (!Object.values(RIDE_STATES).includes(targetState)) {
    throw createLifecycleError(
      400,
      "INVALID_STATE",
      `Unsupported ride state: ${targetState}`,
    );
  }

  if (currentState === targetState) return;

  const allowed = RIDE_TRANSITIONS[currentState] || [];
  if (!allowed.includes(targetState)) {
    throw createLifecycleError(
      400,
      "INVALID_STATE_TRANSITION",
      `Cannot transition ride from ${currentState} to ${targetState}`,
    );
  }
};

const broadcastRideStatus = async ({ rideId, ride, booking, eventReason }) => {
  const targetRide = ride || (await Ride.findById(rideId).lean());
  if (!targetRide) return;

  const participantIds = [
    String(targetRide.driver),
    ...(targetRide.passengers || []).map((id) => String(id)),
    booking?.client ? String(booking.client) : null,
  ].filter(Boolean);

  const payload = {
    rideId: String(targetRide._id),
    rideStatus: targetRide.status,
    rideLifecycleStatus: resolveRideLifecycleState(targetRide),
    bookingId: booking?._id ? String(booking._id) : null,
    bookingStatus: booking?.status || null,
    bookingLifecycleStatus: booking
      ? resolveBookingLifecycleState(booking)
      : null,
    passengerId: booking?.client ? String(booking.client) : null,
    reason: eventReason || "status_updated",
    timestamp: new Date().toISOString(),
  };

  emitToRide(targetRide._id, "ride:status_updated", payload);
  emitToUsers(participantIds, "ride:status_updated", payload);
};

const syncRideStateFromAction = async (rideId, targetState) => {
  const ride = await Ride.findById(rideId);
  if (!ride || ride.status !== "active") return ride;

  const current = resolveRideLifecycleState(ride);
  const rank = {
    [RIDE_STATES.CREATED]: 0,
    [RIDE_STATES.ACCEPTED]: 1,
    [RIDE_STATES.ARRIVING]: 2,
    [RIDE_STATES.IN_PROGRESS]: 3,
    [RIDE_STATES.COMPLETED]: 4,
    [RIDE_STATES.CANCELLED]: 4,
  };

  if (rank[targetState] > rank[current]) {
    const update = { lifecycleStatus: targetState };
    if (targetState === RIDE_STATES.ARRIVING && !ride.arrivingAt) {
      update.arrivingAt = new Date();
    }
    if (targetState === RIDE_STATES.IN_PROGRESS && !ride.startedAt) {
      update.startedAt = new Date();
    }
    return Ride.findByIdAndUpdate(rideId, { $set: update }, { new: true });
  }

  return ride;
};

const markDriverArriving = async ({ requestId, driverId, driverRole }) => {
  if (driverRole !== "driver") {
    throw createLifecycleError(
      403,
      "FORBIDDEN_ROLE",
      "Only drivers can mark arrival",
    );
  }

  const joinRequest = await JoinRequest.findById(requestId);
  if (!joinRequest) {
    throw createLifecycleError(
      404,
      "REQUEST_NOT_FOUND",
      "Join request not found",
    );
  }

  const ride = await Ride.findById(joinRequest.ride);
  if (!ride) {
    throw createLifecycleError(404, "RIDE_NOT_FOUND", "Ride not found");
  }

  if (String(ride.driver) !== String(driverId)) {
    throw createLifecycleError(
      403,
      "UNAUTHORIZED_DRIVER",
      "Not authorized for this ride",
    );
  }

  if (ride.status !== "active") {
    throw createLifecycleError(
      409,
      ride.status === "cancelled" ? "RIDE_CANCELLED" : "RIDE_COMPLETED",
      `Cannot mark arrival because ride is ${ride.status}`,
    );
  }

  const currentBookingState = resolveBookingLifecycleState(joinRequest);
  if (currentBookingState === BOOKING_STATES.ARRIVING) {
    return { joinRequest, ride, alreadyArriving: true };
  }

  assertBookingTransition(currentBookingState, BOOKING_STATES.ARRIVING);

  const now = new Date();
  const updatedBooking = await JoinRequest.findOneAndUpdate(
    {
      _id: requestId,
      status: "accepted",
      lifecycleStatus: { $in: [BOOKING_STATES.ACCEPTED, null] },
    },
    {
      $set: {
        lifecycleStatus: BOOKING_STATES.ARRIVING,
        arrivingAt: now,
      },
    },
    { new: true },
  );

  if (!updatedBooking) {
    throw createLifecycleError(
      409,
      "STATE_CONFLICT",
      "Booking state changed concurrently",
    );
  }

  const updatedRide = await syncRideStateFromAction(
    ride._id,
    RIDE_STATES.ARRIVING,
  );

  await Notification.create({
    recipient: joinRequest.client,
    type: "driver_arrived",
    message: "Your driver is arriving at the pickup location. Share your pickup PIN to start the trip.",
    ride: ride._id,
  });

  await broadcastRideStatus({
    rideId: ride._id,
    ride: updatedRide,
    booking: updatedBooking,
    eventReason: "driver_arriving",
  });

  return { joinRequest: updatedBooking, ride: updatedRide, alreadyArriving: false };
};

const cancelRideByDriver = async ({ rideId, driverId, driverRole, reason }) => {
  if (driverRole !== "driver") {
    throw createLifecycleError(
      403,
      "FORBIDDEN_ROLE",
      "Only drivers can cancel a ride",
    );
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw createLifecycleError(404, "RIDE_NOT_FOUND", "Ride not found");
  }

  if (String(ride.driver) !== String(driverId)) {
    throw createLifecycleError(
      403,
      "UNAUTHORIZED_DRIVER",
      "Not authorized for this ride",
    );
  }

  if (ride.status === "cancelled") {
    throw createLifecycleError(
      409,
      "RIDE_CANCELLED",
      "Ride is already cancelled",
    );
  }
  if (ride.status === "completed") {
    throw createLifecycleError(
      409,
      "RIDE_COMPLETED",
      "Cannot cancel a completed ride",
    );
  }

  const now = new Date();
  const updatedRide = await Ride.findOneAndUpdate(
    { _id: rideId, status: "active" },
    {
      $set: {
        status: "cancelled",
        lifecycleStatus: RIDE_STATES.CANCELLED,
        cancelledAt: now,
      },
    },
    { new: true },
  );

  if (!updatedRide) {
    throw createLifecycleError(409, "STATE_CONFLICT", "Ride cannot be cancelled");
  }

  const passengerIds = [...(ride.passengers || [])];
  await Promise.all([
    Driver.findByIdAndUpdate(driverId, { inRide: null }),
    ...passengerIds.map((pid) =>
      Client.findByIdAndUpdate(pid, {
        inRide: null,
        pickup: null,
        dropoff: null,
      }),
    ),
    JoinRequest.updateMany(
      {
        ride: rideId,
        status: { $in: ["pending", "accepted"] },
      },
      {
        $set: {
          status: "cancelled",
          lifecycleStatus: BOOKING_STATES.CANCELLED,
          cancelledAt: now,
          "pickupVerification.invalidated": true,
          "pickupVerification.invalidatedAt": now,
          "pickupVerification.invalidationReason": reason || "ride_cancelled",
        },
      },
    ),
  ]);

  const affectedRequests = await JoinRequest.find({ ride: rideId })
    .select("client")
    .lean();
  const notifyClients = new Set([
    ...passengerIds.map((id) => String(id)),
    ...affectedRequests.map((r) => String(r.client)),
  ]);

  await Promise.all(
    [...notifyClients].map((clientId) =>
      Notification.create({
        recipient: clientId,
        type: "ride_cancelled",
        message: "The driver has cancelled the ride.",
        ride: rideId,
      }),
    ),
  );

  locationStore.clearRide(rideId);
  await endCallsForRide(rideId, "ride_cancelled");

  await broadcastRideStatus({
    rideId,
    ride: updatedRide,
    eventReason: "ride_cancelled",
  });

  emitToUsers([String(driverId), ...notifyClients], "ride:cancelled", {
    rideId: String(rideId),
    reason: reason || "driver_cancelled",
    timestamp: now.toISOString(),
  });

  return updatedRide;
};

module.exports = {
  BOOKING_STATES,
  RIDE_STATES,
  BOOKING_TRANSITIONS,
  RIDE_TRANSITIONS,
  resolveBookingLifecycleState,
  resolveRideLifecycleState,
  createLifecycleError,
  assertBookingTransition,
  assertRideTransition,
  broadcastRideStatus,
  syncRideStateFromAction,
  markDriverArriving,
  cancelRideByDriver,
};
