const parseList = (value, fallback) => {
  if (!value || typeof value !== "string") return fallback;
  const items = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length > 0 ? items : fallback;
};

const toPositiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

module.exports = {
  otp: {
    length: toPositiveInt(process.env.OTP_LENGTH, 6),
    ttlMs: toPositiveInt(process.env.OTP_TTL_MS, 30 * 60 * 1000),
    maxAttempts: toPositiveInt(process.env.OTP_MAX_ATTEMPTS, 5),
    lockoutMs: toPositiveInt(process.env.OTP_LOCKOUT_MS, 15 * 60 * 1000),
    rateLimitWindowMs: toPositiveInt(
      process.env.OTP_RATE_LIMIT_WINDOW_MS,
      60 * 1000,
    ),
    rateLimitMax: toPositiveInt(process.env.OTP_RATE_LIMIT_MAX, 10),
    getSecret: () => process.env.OTP_HMAC_SECRET || process.env.JWT_SECRET || "",
  },
  gps: {
    minUpdateIntervalMs: toPositiveInt(process.env.GPS_MIN_INTERVAL_MS, 3000),
    minDistanceMeters: toPositiveInt(
      process.env.GPS_MIN_DISTANCE_METERS,
      10,
    ),
    maxTimestampAgeMs: toPositiveInt(process.env.GPS_MAX_AGE_MS, 60 * 1000),
    maxFutureSkewMs: toPositiveInt(
      process.env.GPS_MAX_FUTURE_SKEW_MS,
      15 * 1000,
    ),
    staleThresholdMs: toPositiveInt(
      process.env.GPS_STALE_THRESHOLD_MS,
      20 * 1000,
    ),
    storeTtlMs: toPositiveInt(process.env.GPS_STORE_TTL_MS, 5 * 60 * 1000),
    dbPersistIntervalMs: toPositiveInt(
      process.env.GPS_DB_PERSIST_INTERVAL_MS,
      15 * 1000,
    ),
    arrivalRadiusMeters: toPositiveInt(
      process.env.GPS_ARRIVAL_RADIUS_METERS,
      100,
    ),
    rateLimitWindowMs: toPositiveInt(process.env.GPS_RATE_WINDOW_MS, 10 * 1000),
    rateLimitMax: toPositiveInt(process.env.GPS_RATE_MAX, 20),
  },
  chat: {
    maxLength: toPositiveInt(process.env.CHAT_MAX_LENGTH, 2000),
    maxPayloadBytes: toPositiveInt(process.env.CHAT_MAX_PAYLOAD_BYTES, 4096),
    rateLimitWindowMs: toPositiveInt(
      process.env.CHAT_RATE_WINDOW_MS,
      10 * 1000,
    ),
    rateLimitMax: toPositiveInt(process.env.CHAT_RATE_MAX, 15),
    defaultPageLimit: 50,
    maxPageLimit: 100,
  },
  calling: {
    ringTimeoutMs: toPositiveInt(process.env.CALL_RING_TIMEOUT_MS, 45 * 1000),
    stunUrls: parseList(process.env.STUN_URLS, [
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
    ]),
    turnUrls: parseList(process.env.TURN_URLS, []),
    turnUsername: process.env.TURN_USERNAME || "",
    turnCredential: process.env.TURN_CREDENTIAL || "",
    turnSharedSecret: process.env.TURN_SHARED_SECRET || "",
    turnTtlSeconds: toPositiveInt(process.env.TURN_TTL_SECONDS, 600),
    iceTransportPolicy:
      process.env.ICE_TRANSPORT_POLICY === "relay" ? "relay" : "all",
  },
};
