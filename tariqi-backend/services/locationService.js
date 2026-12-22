const config = require("../config/realtime");
const Driver = require("../models/driver");
const Client = require("../models/client");
const JoinRequest = require("../models/joinRequest");
const Notification = require("../models/Notification");
const { haversineDistance, isValidCoord } = require("../utils/geo");
const { sharedRateLimiter } = require("../middleware/rateLimit");
const { assertRideParticipant } = require("./rideAuthService");
const { emitToRide, emitToUser } = require("./realtimeEmitter");

/**
 * Ephemeral in-memory live GPS store with TTL eviction.
 * Redis is intentionally not required because the deployment topology
 * (Render free-tier single web service + MongoDB Atlas) has no Redis service.
 */
class InMemoryLocationStore {
  constructor() {
    this.entries = new Map();
    this.lastDbPersist = new Map();
  }

  _key(rideId, userId) {
    return `${String(rideId)}:${String(userId)}`;
  }

  get(rideId, userId) {
    const key = this._key(rideId, userId);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  set(rideId, userId, value) {
    const key = this._key(rideId, userId);
    this.entries.set(key, {
      ...value,
      expiresAt: Date.now() + config.gps.storeTtlMs,
    });
  }

  delete(rideId, userId) {
    this.entries.delete(this._key(rideId, userId));
  }

  clearRide(rideId) {
    const prefix = `${String(rideId)}:`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  shouldPersistToDb(userId) {
    const uid = String(userId);
    const last = this.lastDbPersist.get(uid) || 0;
    const now = Date.now();
    if (now - last >= config.gps.dbPersistIntervalMs) {
      this.lastDbPersist.set(uid, now);
      return true;
    }
    return false;
  }

  clearAll() {
    this.entries.clear();
    this.lastDbPersist.clear();
  }
}

const locationStore = new InMemoryLocationStore();

const createLocationError = (statusCode, code, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const validateLocationPayload = (payload) => {
  if (!payload || typeof payload !== "object") {
    throw createLocationError(400, "INVALID_PAYLOAD", "Location payload is required");
  }

  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  if (!isValidCoord({ lat, lng })) {
    throw createLocationError(
      400,
      "INVALID_COORDINATES",
      "Coordinates must have valid numeric lat (-90..90) and lng (-180..180)",
    );
  }

  let accuracy = null;
  if (payload.accuracy !== undefined && payload.accuracy !== null) {
    accuracy = Number(payload.accuracy);
    if (!Number.isFinite(accuracy) || accuracy < 0) {
      throw createLocationError(
        400,
        "INVALID_ACCURACY",
        "GPS accuracy must be a non-negative number",
      );
    }
  }

  let heading = null;
  if (payload.heading !== undefined && payload.heading !== null) {
    heading = Number(payload.heading);
    if (!Number.isFinite(heading)) heading = null;
  }

  let speed = null;
  if (payload.speed !== undefined && payload.speed !== null) {
    speed = Number(payload.speed);
    if (!Number.isFinite(speed) || speed < 0) speed = null;
  }

  const now = Date.now();
  let clientTimestamp = now;
  if (payload.timestamp !== undefined && payload.timestamp !== null) {
    const parsed =
      typeof payload.timestamp === "number"
        ? payload.timestamp
        : Date.parse(String(payload.timestamp));
    if (!Number.isFinite(parsed)) {
      throw createLocationError(
        400,
        "INVALID_TIMESTAMP",
        "Location timestamp is invalid",
      );
    }
    if (parsed - now > config.gps.maxFutureSkewMs) {
      throw createLocationError(
        400,
        "FUTURE_TIMESTAMP",
        "Location timestamp is too far in the future",
      );
    }
    if (now - parsed > config.gps.maxTimestampAgeMs) {
      throw createLocationError(
        400,
        "STALE_LOCATION",
        "Location timestamp is too old",
      );
    }
    clientTimestamp = parsed;
  }

  return {
    lat,
    lng,
    accuracy,
    heading,
    speed,
    clientTimestamp,
  };
};

const processLiveLocationUpdate = async ({
  rideId,
  userId,
  role,
  payload,
  forcePersist = false,
}) => {
  const rate = sharedRateLimiter.check(`gps:${userId}:${rideId}`, {
    windowMs: config.gps.rateLimitWindowMs,
    max: config.gps.rateLimitMax,
  });
  if (!rate.allowed) {
    throw createLocationError(
      429,
      "RATE_LIMITED",
      "Location updates are being sent too frequently",
    );
  }

  const { ride, participantRole, booking } = await assertRideParticipant({
    rideId,
    userId,
    role,
    requireActiveRide: true,
  });

  if (participantRole === "client") {
    if (!booking || booking.locationSharingEnabled !== true) {
      throw createLocationError(
        403,
        "LOCATION_SHARING_DISABLED",
        "Passenger location sharing is disabled for this ride",
      );
    }
  }

  const validated = validateLocationPayload(payload);
  const now = Date.now();
  const previous = locationStore.get(rideId, userId);

  if (previous) {
    // Reject out-of-order packets so delayed GPS fixes never overwrite newer positions
    if (validated.clientTimestamp < previous.clientTimestamp) {
      return {
        accepted: true,
        deduplicated: false,
        throttled: false,
        outOfOrder: true,
        entry: previous,
      };
    }

    // Duplicate exact timestamp + coordinate check
    if (
      previous.clientTimestamp === validated.clientTimestamp &&
      previous.lat === validated.lat &&
      previous.lng === validated.lng
    ) {
      return {
        accepted: true,
        deduplicated: true,
        throttled: false,
        entry: previous,
      };
    }

    const elapsedMs = now - previous.serverTimestamp;
    const distanceMeters =
      haversineDistance(
        { lat: previous.lat, lng: previous.lng },
        { lat: validated.lat, lng: validated.lng },
      ) * 1000;

    if (
      elapsedMs < config.gps.minUpdateIntervalMs &&
      distanceMeters < config.gps.minDistanceMeters
    ) {
      return {
        accepted: true,
        deduplicated: false,
        throttled: true,
        entry: previous,
      };
    }
  }

  const entry = {
    rideId: String(ride._id),
    userId: String(userId),
    role: participantRole,
    lat: validated.lat,
    lng: validated.lng,
    accuracy: validated.accuracy,
    heading: validated.heading,
    speed: validated.speed,
    clientTimestamp: validated.clientTimestamp,
    serverTimestamp: now,
    updatedAt: new Date(now).toISOString(),
  };

  locationStore.set(ride._id, userId, entry);

  // Throttled persistence to MongoDB (last-known location only, never full history)
  if (forcePersist || locationStore.shouldPersistToDb(userId)) {
    const coord = { lat: entry.lat, lng: entry.lng };
    if (participantRole === "driver") {
      await Driver.findByIdAndUpdate(userId, { currentLocation: coord });
      await checkDriverProximityNotifications(ride, coord);
    } else {
      await Client.findByIdAndUpdate(userId, { currentLocation: coord });
    }
  }

  const broadcastPayload = {
    rideId: entry.rideId,
    userId: entry.userId,
    role: entry.role,
    location: {
      lat: entry.lat,
      lng: entry.lng,
      accuracy: entry.accuracy,
      heading: entry.heading,
      speed: entry.speed,
    },
    timestamp: entry.updatedAt,
    clientTimestamp: new Date(entry.clientTimestamp).toISOString(),
    isStale: false,
  };

  if (participantRole === "driver") {
    emitToRide(ride._id, "location:updated", broadcastPayload);
  } else {
    // Passenger live location goes ONLY to the assigned driver
    emitToUser(ride.driver, "location:updated", broadcastPayload);
  }

  return {
    accepted: true,
    deduplicated: false,
    throttled: false,
    entry,
    broadcastPayload,
  };
};

const checkDriverProximityNotifications = async (ride, driverCoord) => {
  const arrivalRadiusKm = config.gps.arrivalRadiusMeters / 1000;
  for (const passengerId of ride.passengers || []) {
    const passenger = await Client.findById(passengerId)
      .select("pickup")
      .lean();
    if (!passenger?.pickup || !isValidCoord(passenger.pickup)) continue;

    const distanceKm = haversineDistance(driverCoord, passenger.pickup);
    if (distanceKm <= arrivalRadiusKm) {
      const existing = await Notification.findOne({
        recipient: passengerId,
        type: "driver_arrived",
        ride: ride._id,
        createdAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
      }).lean();

      if (!existing) {
        await Notification.create({
          recipient: passengerId,
          type: "driver_arrived",
          message: "Your driver is approaching your pickup location.",
          ride: ride._id,
        });
      }
    }
  }
};

const computeStaleness = (timestampMs) => {
  if (!timestampMs) {
    return { isStale: true, ageMs: null };
  }
  const ageMs = Math.max(0, Date.now() - timestampMs);
  return {
    isStale: ageMs > config.gps.staleThresholdMs,
    ageMs,
  };
};

const getRideLocationsSnapshot = async ({ rideId, userId, role }) => {
  const { ride, participantRole } = await assertRideParticipant({
    rideId,
    userId,
    role,
  });

  const locations = [];

  if (ride.status !== "active") {
    return {
      rideId: String(ride._id),
      rideStatus: ride.status,
      staleThresholdMs: config.gps.staleThresholdMs,
      locations,
    };
  }

  if (participantRole === "client") {
    const liveDriver = locationStore.get(ride._id, ride.driver);
    if (liveDriver) {
      const { isStale, ageMs } = computeStaleness(liveDriver.serverTimestamp);
      locations.push({
        role: "driver",
        userId: String(ride.driver),
        currentLocation: { lat: liveDriver.lat, lng: liveDriver.lng },
        heading: liveDriver.heading,
        speed: liveDriver.speed,
        accuracy: liveDriver.accuracy,
        updatedAt: liveDriver.updatedAt,
        isStale,
        ageMs,
        source: "live",
      });
    } else {
      const driver = await Driver.findById(ride.driver)
        .select("currentLocation")
        .lean();
      if (driver?.currentLocation && isValidCoord(driver.currentLocation)) {
        locations.push({
          role: "driver",
          userId: String(ride.driver),
          currentLocation: driver.currentLocation,
          updatedAt: null,
          isStale: true,
          ageMs: null,
          source: "last_known",
        });
      }
    }
  } else {
    const acceptedRequests = await JoinRequest.find({
      ride: ride._id,
      status: "accepted",
      locationSharingEnabled: true,
    })
      .select("client")
      .lean();

    for (const reqDoc of acceptedRequests) {
      const passengerId = String(reqDoc.client);
      const livePassenger = locationStore.get(ride._id, passengerId);
      if (livePassenger) {
        const { isStale, ageMs } = computeStaleness(
          livePassenger.serverTimestamp,
        );
        locations.push({
          role: "client",
          userId: passengerId,
          currentLocation: { lat: livePassenger.lat, lng: livePassenger.lng },
          accuracy: livePassenger.accuracy,
          updatedAt: livePassenger.updatedAt,
          isStale,
          ageMs,
          source: "live",
        });
      }
    }
  }

  return {
    rideId: String(ride._id),
    rideStatus: ride.status,
    staleThresholdMs: config.gps.staleThresholdMs,
    locations,
  };
};

module.exports = {
  locationStore,
  validateLocationPayload,
  processLiveLocationUpdate,
  getRideLocationsSnapshot,
  computeStaleness,
};
