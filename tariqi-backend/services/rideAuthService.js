const mongoose = require("mongoose");
const Ride = require("../models/ride");
const JoinRequest = require("../models/joinRequest");

const createAuthError = (statusCode, code, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const assertRideParticipant = async ({
  rideId,
  userId,
  role,
  requireActiveRide = false,
}) => {
  if (!rideId || !mongoose.Types.ObjectId.isValid(String(rideId))) {
    throw createAuthError(400, "INVALID_RIDE_ID", "Invalid ride ID");
  }

  const ride = await Ride.findById(rideId).lean();
  if (!ride) {
    throw createAuthError(404, "RIDE_NOT_FOUND", "Ride not found");
  }

  if (requireActiveRide && ride.status !== "active") {
    throw createAuthError(
      409,
      ride.status === "cancelled" ? "RIDE_CANCELLED" : "RIDE_COMPLETED",
      `Ride is ${ride.status}`,
    );
  }

  const uid = String(userId);
  const isDriver = String(ride.driver) === uid && role === "driver";
  const isPassenger =
    (ride.passengers || []).some((p) => String(p) === uid) &&
    role === "client";

  if (!isDriver && !isPassenger) {
    throw createAuthError(
      403,
      "UNAUTHORIZED_PARTICIPANT",
      "You are not an authorized participant in this ride",
    );
  }

  let booking = null;
  if (isPassenger) {
    booking = await JoinRequest.findOne({
      ride: ride._id,
      client: uid,
      status: { $in: ["accepted", "finished"] },
    })
      .sort({ updatedAt: -1 })
      .lean();
  }

  return {
    ride,
    participantRole: isDriver ? "driver" : "client",
    booking,
  };
};

const getRideParticipantIds = (ride) => {
  if (!ride) return [];
  const ids = [String(ride.driver), ...(ride.passengers || []).map(String)];
  return [...new Set(ids.filter(Boolean))];
};

module.exports = {
  createAuthError,
  assertRideParticipant,
  getRideParticipantIds,
};
