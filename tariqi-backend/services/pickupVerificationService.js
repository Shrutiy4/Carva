const crypto = require("crypto");
const config = require("../config/realtime");
const JoinRequest = require("../models/joinRequest");
const Ride = require("../models/ride");
const Notification = require("../models/Notification");
const { sharedRateLimiter } = require("../middleware/rateLimit");
const {
  BOOKING_STATES,
  RIDE_STATES,
  resolveBookingLifecycleState,
  createLifecycleError,
  syncRideStateFromAction,
  broadcastRideStatus,
} = require("./rideLifecycleService");
const { emitToUser } = require("./realtimeEmitter");

const getEncryptionKey = () => {
  const secret = config.otp.getSecret();
  if (!secret) {
    throw new Error("OTP/JWT secret is not configured");
  }
  return crypto
    .createHmac("sha256", secret)
    .update("tariqi-otp-aes-v1")
    .digest();
};

const generateSecurePin = (length = config.otp.length) => {
  const min = Math.pow(10, length - 1);
  const max = Math.pow(10, length);
  return String(crypto.randomInt(min, max));
};

const hashPickupPin = ({ rideId, requestId, salt, pin }) => {
  const secret = config.otp.getSecret();
  if (!secret) {
    throw new Error("OTP/JWT secret is not configured");
  }
  const derivedHmacKey = crypto
    .createHmac("sha256", secret)
    .update("tariqi-otp-hmac-v1")
    .digest();
  return crypto
    .createHmac("sha256", derivedHmacKey)
    .update(`${String(rideId)}:${String(requestId)}:${salt}:${pin}`)
    .digest("hex");
};

const encryptPin = (pin) => {
  const iv = crypto.randomBytes(12);
  const key = getEncryptionKey();
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(pin, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
};

const decryptPin = (payload) => {
  if (!payload || typeof payload !== "string") return null;
  const parts = payload.split(":");
  if (parts.length !== 3) return null;
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
};

const issuePickupPin = async ({
  requestId,
  rideId,
  clientId,
  ttlMs = config.otp.ttlMs,
  maxAttempts = config.otp.maxAttempts,
}) => {
  const pin = generateSecurePin(config.otp.length);
  const salt = crypto.randomBytes(16).toString("hex");
  const pinHash = hashPickupPin({ rideId, requestId, salt, pin });
  const pinEncrypted = encryptPin(pin);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  await JoinRequest.findByIdAndUpdate(requestId, {
    $set: {
      pickupVerification: {
        pinHash,
        pinSalt: salt,
        pinEncrypted,
        issuedAt: now,
        expiresAt,
        attempts: 0,
        maxAttempts,
        lockedUntil: null,
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        invalidated: false,
        invalidatedAt: null,
        invalidationReason: null,
      },
    },
  });

  if (clientId) {
    emitToUser(clientId, "pickup:pin_issued", {
      requestId: String(requestId),
      rideId: String(rideId),
      pin,
      expiresAt: expiresAt.toISOString(),
    });
  }

  return { pin, issuedAt: now, expiresAt };
};

const getPassengerPickupPin = async ({ requestId, userId, userRole }) => {
  if (userRole !== "client") {
    throw createLifecycleError(
      403,
      "FORBIDDEN_ROLE",
      "Only the assigned passenger can view the pickup PIN",
    );
  }

  const joinRequest = await JoinRequest.findById(requestId)
    .select("+pickupVerification.pinEncrypted")
    .lean();

  if (!joinRequest) {
    throw createLifecycleError(
      404,
      "REQUEST_NOT_FOUND",
      "Join request not found",
    );
  }

  if (String(joinRequest.client) !== String(userId)) {
    throw createLifecycleError(
      403,
      "UNAUTHORIZED_CLIENT",
      "You are not authorized to view this pickup PIN",
    );
  }

  const lifecycleStatus = resolveBookingLifecycleState(joinRequest);
  const pv = joinRequest.pickupVerification || {};

  if (
    lifecycleStatus === BOOKING_STATES.CANCELLED ||
    lifecycleStatus === BOOKING_STATES.REJECTED
  ) {
    throw createLifecycleError(
      409,
      "RIDE_CANCELLED",
      "Cannot view PIN for a cancelled or rejected booking",
    );
  }

  if (pv.verified || lifecycleStatus === BOOKING_STATES.IN_PROGRESS) {
    return {
      requestId: String(joinRequest._id),
      rideId: String(joinRequest.ride),
      lifecycleStatus,
      verified: true,
      verifiedAt: pv.verifiedAt || null,
      pin: null,
      expiresAt: pv.expiresAt || null,
    };
  }

  if (!pv.pinEncrypted || pv.invalidated) {
    throw createLifecycleError(
      404,
      "PIN_UNAVAILABLE",
      "No active pickup PIN is available for this booking",
    );
  }

  if (pv.expiresAt && new Date(pv.expiresAt).getTime() <= Date.now()) {
    throw createLifecycleError(
      410,
      "PIN_EXPIRED",
      "Pickup PIN has expired",
    );
  }

  const pin = decryptPin(pv.pinEncrypted);
  return {
    requestId: String(joinRequest._id),
    rideId: String(joinRequest.ride),
    lifecycleStatus,
    verified: false,
    pin,
    issuedAt: pv.issuedAt || null,
    expiresAt: pv.expiresAt || null,
    attemptsRemaining: Math.max(
      0,
      (pv.maxAttempts || config.otp.maxAttempts) - (pv.attempts || 0),
    ),
  };
};

const verifyPickupPin = async ({
  requestId,
  rideId,
  driverId,
  driverRole,
  pin,
}) => {
  if (driverRole !== "driver") {
    throw createLifecycleError(
      403,
      "FORBIDDEN_ROLE",
      "Only drivers can verify pickup PINs",
    );
  }

  const normalizedPin = typeof pin === "string" ? pin.trim() : String(pin || "").trim();
  if (!new RegExp(`^\\d{${config.otp.length}}$`).test(normalizedPin)) {
    throw createLifecycleError(
      400,
      "INVALID_PIN_FORMAT",
      `Pickup PIN must be a ${config.otp.length}-digit numeric code`,
    );
  }

  const rateResult = sharedRateLimiter.check(`otp:${driverId}:${requestId}`, {
    windowMs: config.otp.rateLimitWindowMs,
    max: config.otp.rateLimitMax,
  });
  if (!rateResult.allowed) {
    const err = createLifecycleError(
      429,
      "RATE_LIMITED",
      "Too many PIN verification attempts. Please wait before trying again.",
    );
    err.retryAfterMs = rateResult.retryAfterMs;
    throw err;
  }

  const joinRequest = await JoinRequest.findById(requestId)
    .select("+pickupVerification.pinHash +pickupVerification.pinSalt")
    .lean();

  if (!joinRequest) {
    throw createLifecycleError(
      404,
      "REQUEST_NOT_FOUND",
      "Join request not found",
    );
  }

  const effectiveRideId = rideId || String(joinRequest.ride);
  if (String(joinRequest.ride) !== String(effectiveRideId)) {
    throw createLifecycleError(
      404,
      "REQUEST_NOT_FOUND",
      "Join request does not belong to this ride",
    );
  }

  const ride = await Ride.findById(effectiveRideId).lean();
  if (!ride) {
    throw createLifecycleError(404, "RIDE_NOT_FOUND", "Ride not found");
  }

  if (String(ride.driver) !== String(driverId)) {
    throw createLifecycleError(
      403,
      "UNAUTHORIZED_DRIVER",
      "You are not the assigned driver for this ride",
    );
  }

  const isPassengerInRide = (ride.passengers || []).some(
    (p) => String(p) === String(joinRequest.client),
  );
  if (!isPassengerInRide) {
    throw createLifecycleError(
      400,
      "CLIENT_NOT_IN_RIDE",
      "Passenger is no longer in this ride",
    );
  }

  if (
    ride.status === "cancelled" ||
    joinRequest.status === "cancelled" ||
    joinRequest.lifecycleStatus === BOOKING_STATES.CANCELLED
  ) {
    throw createLifecycleError(
      409,
      "RIDE_CANCELLED",
      "This ride or booking has been cancelled",
    );
  }

  if (
    ride.status === "completed" ||
    joinRequest.status === "finished" ||
    joinRequest.lifecycleStatus === BOOKING_STATES.COMPLETED
  ) {
    throw createLifecycleError(
      409,
      "RIDE_COMPLETED",
      "This ride has already been completed",
    );
  }

  const lifecycleStatus = resolveBookingLifecycleState(joinRequest);
  const pv = joinRequest.pickupVerification || {};

  if (
    lifecycleStatus === BOOKING_STATES.IN_PROGRESS ||
    joinRequest.tripStatus?.pickedUp === true ||
    pv.verified === true
  ) {
    throw createLifecycleError(
      409,
      "RIDE_ALREADY_STARTED",
      "Passenger has already been verified and picked up",
    );
  }

  if (lifecycleStatus !== BOOKING_STATES.ARRIVING) {
    throw createLifecycleError(
      400,
      "INVALID_RIDE_STATE",
      "Ride must be in ARRIVING state before pickup PIN verification",
    );
  }

  if (pv.invalidated) {
    throw createLifecycleError(
      400,
      "PIN_INVALIDATED",
      "Pickup PIN has been invalidated",
    );
  }

  if (!pv.pinHash || !pv.pinSalt) {
    throw createLifecycleError(
      400,
      "PIN_UNAVAILABLE",
      "No active pickup PIN exists for this booking",
    );
  }

  const now = new Date();
  const maxAttempts = pv.maxAttempts || config.otp.maxAttempts;

  if (pv.lockedUntil && new Date(pv.lockedUntil).getTime() > now.getTime()) {
    throw createLifecycleError(
      429,
      "MAX_ATTEMPTS_EXCEEDED",
      "Maximum PIN attempts exceeded. Verification is temporarily locked.",
    );
  }

  if ((pv.attempts || 0) >= maxAttempts) {
    throw createLifecycleError(
      429,
      "MAX_ATTEMPTS_EXCEEDED",
      "Maximum PIN attempts exceeded.",
    );
  }

  if (!pv.expiresAt || new Date(pv.expiresAt).getTime() <= now.getTime()) {
    throw createLifecycleError(
      410,
      "PIN_EXPIRED",
      "Pickup PIN has expired",
    );
  }

  const candidateHash = hashPickupPin({
    rideId: ride._id,
    requestId: joinRequest._id,
    salt: pv.pinSalt,
    pin: normalizedPin,
  });

  const expectedBuffer = Buffer.from(pv.pinHash, "hex");
  const candidateBuffer = Buffer.from(candidateHash, "hex");
  const matches =
    expectedBuffer.length === candidateBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, candidateBuffer);

  if (!matches) {
    const failedUpdate = await JoinRequest.findOneAndUpdate(
      {
        _id: requestId,
        "pickupVerification.verified": { $ne: true },
        "pickupVerification.invalidated": { $ne: true },
      },
      {
        $inc: { "pickupVerification.attempts": 1 },
      },
      { new: true },
    ).lean();

    const newAttempts = failedUpdate?.pickupVerification?.attempts || (pv.attempts || 0) + 1;
    const remainingAttempts = Math.max(0, maxAttempts - newAttempts);

    if (newAttempts >= maxAttempts) {
      const lockedUntil = new Date(now.getTime() + config.otp.lockoutMs);
      await JoinRequest.updateOne(
        { _id: requestId },
        {
          $set: {
            "pickupVerification.lockedUntil": lockedUntil,
            "pickupVerification.invalidated": true,
            "pickupVerification.invalidatedAt": now,
            "pickupVerification.invalidationReason": "max_attempts_exceeded",
          },
          $unset: {
            "pickupVerification.pinEncrypted": "",
          },
        },
      );
      throw createLifecycleError(
        429,
        "MAX_ATTEMPTS_EXCEEDED",
        "Maximum PIN verification attempts exceeded",
      );
    }

    const err = createLifecycleError(
      400,
      "INVALID_PIN",
      "Invalid pickup PIN",
    );
    err.remainingAttempts = remainingAttempts;
    throw err;
  }

  // Atomic conditional transition: prevents concurrent duplicate verification and replay attacks
  const updatedBooking = await JoinRequest.findOneAndUpdate(
    {
      _id: requestId,
      ride: ride._id,
      status: "accepted",
      lifecycleStatus: BOOKING_STATES.ARRIVING,
      "tripStatus.pickedUp": { $ne: true },
      "pickupVerification.verified": { $ne: true },
      "pickupVerification.invalidated": { $ne: true },
      "pickupVerification.attempts": { $lt: maxAttempts },
      "pickupVerification.expiresAt": { $gt: now },
      "pickupVerification.pinHash": candidateHash,
    },
    {
      $set: {
        lifecycleStatus: BOOKING_STATES.IN_PROGRESS,
        startedAt: now,
        "tripStatus.pickedUp": true,
        "tripStatus.pickedUpAt": now,
        "pickupVerification.verified": true,
        "pickupVerification.verifiedAt": now,
        "pickupVerification.verifiedBy": driverId,
        "pickupVerification.invalidated": true,
        "pickupVerification.invalidatedAt": now,
        "pickupVerification.invalidationReason": "verified",
      },
      $unset: {
        "pickupVerification.pinEncrypted": "",
      },
    },
    { new: true },
  );

  if (!updatedBooking) {
    const latest = await JoinRequest.findById(requestId).lean();
    if (
      latest?.pickupVerification?.verified ||
      latest?.tripStatus?.pickedUp ||
      latest?.lifecycleStatus === BOOKING_STATES.IN_PROGRESS
    ) {
      throw createLifecycleError(
        409,
        "RIDE_ALREADY_STARTED",
        "Passenger has already been verified and picked up",
      );
    }
    throw createLifecycleError(
      409,
      "VERIFICATION_CONFLICT",
      "Could not verify PIN due to concurrent state update",
    );
  }

  const updatedRide = await syncRideStateFromAction(
    ride._id,
    RIDE_STATES.IN_PROGRESS,
  );

  await Notification.create({
    recipient: updatedBooking.client,
    type: "driver_arrived",
    message: "Pickup PIN verified. Your trip is now in progress.",
    ride: ride._id,
  });

  await broadcastRideStatus({
    rideId: ride._id,
    ride: updatedRide,
    booking: updatedBooking,
    eventReason: "pickup_pin_verified",
  });

  emitToUser(updatedBooking.client, "pickup:verified", {
    requestId: String(updatedBooking._id),
    rideId: String(ride._id),
    verifiedAt: now.toISOString(),
  });

  return {
    joinRequest: updatedBooking,
    ride: updatedRide,
    verifiedAt: now,
  };
};

const regeneratePickupPinForBooking = async ({
  requestId,
  userId,
  userRole,
}) => {
  if (userRole !== "client") {
    throw createLifecycleError(
      403,
      "FORBIDDEN_ROLE",
      "Only the passenger can regenerate a pickup PIN",
    );
  }

  const joinRequest = await JoinRequest.findById(requestId).lean();
  if (!joinRequest) {
    throw createLifecycleError(
      404,
      "REQUEST_NOT_FOUND",
      "Join request not found",
    );
  }
  if (String(joinRequest.client) !== String(userId)) {
    throw createLifecycleError(
      403,
      "UNAUTHORIZED_CLIENT",
      "You are not authorized for this booking",
    );
  }

  const lifecycleStatus = resolveBookingLifecycleState(joinRequest);
  if (
    lifecycleStatus !== BOOKING_STATES.ACCEPTED &&
    lifecycleStatus !== BOOKING_STATES.ARRIVING
  ) {
    throw createLifecycleError(
      400,
      "INVALID_RIDE_STATE",
      "Cannot regenerate pickup PIN in current booking state",
    );
  }

  const lockedUntil = joinRequest.pickupVerification?.lockedUntil;
  if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) {
    throw createLifecycleError(
      429,
      "PIN_LOCKED",
      "PIN verification is temporarily locked due to too many failed attempts",
    );
  }

  return issuePickupPin({
    requestId: joinRequest._id,
    rideId: joinRequest.ride,
    clientId: joinRequest.client,
  });
};

module.exports = {
  generateSecurePin,
  hashPickupPin,
  issuePickupPin,
  getPassengerPickupPin,
  verifyPickupPin,
  regeneratePickupPinForBooking,
};
