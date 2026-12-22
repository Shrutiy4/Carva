const request = require("supertest");
const { connect, disconnect, clearDB } = require("../setup");
const {
  sampleDriver,
  sampleClient,
  sampleClient2,
  CAIRO_COORDS,
  GIZA_COORDS,
  MAADI_COORDS,
  HELIOPOLIS_COORDS,
} = require("../helpers");

process.env.JWT_SECRET = "test-secret-key";
process.env.OTP_HMAC_SECRET = "test-otp-hmac-secret";
process.env.STRIPE_SECRET_KEY = "";

const app = require("../../server");
const JoinRequest = require("../../models/joinRequest");
const { sharedRateLimiter } = require("../../middleware/rateLimit");

describe("Pickup OTP / PIN Verification", () => {
  let driverToken, otherDriverToken;
  let clientToken, otherClientToken;
  let rideId, requestId;

  beforeAll(async () => await connect());

  beforeEach(async () => {
    await clearDB();
    sharedRateLimiter.reset();

    const driverRes = await request(app)
      .post("/api/auth/signup")
      .send({ ...sampleDriver, role: "driver" });
    driverToken = driverRes.body.token;

    const otherDriverRes = await request(app)
      .post("/api/auth/signup")
      .send({
        ...sampleDriver,
        email: "otherdriver@test.com",
        role: "driver",
      });
    otherDriverToken = otherDriverRes.body.token;

    const clientRes = await request(app)
      .post("/api/auth/signup")
      .send({ ...sampleClient, role: "client" });
    clientToken = clientRes.body.token;

    const otherClientRes = await request(app)
      .post("/api/auth/signup")
      .send({ ...sampleClient2, role: "client" });
    otherClientToken = otherClientRes.body.token;

    const rideRes = await request(app)
      .post("/api/driver/create/ride")
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ route: [CAIRO_COORDS, GIZA_COORDS], availableSeats: 3 });
    rideId = rideRes.body.ride._id;

    const joinRes = await request(app)
      .post("/api/joinRequests")
      .set("Authorization", `Bearer ${clientToken}`)
      .send({ rideId, pickup: MAADI_COORDS, dropoff: HELIOPOLIS_COORDS });
    requestId = joinRes.body._id;

    const approveRes = await request(app)
      .put(`/api/joinRequests/${requestId}/approve`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ approved: true });
    expect(approveRes.status).toBe(200);
    // PIN must NEVER be leaked in driver approval response
    expect(approveRes.body.pin).toBeUndefined();
    expect(JSON.stringify(approveRes.body)).not.toContain("pinHash");
  });

  afterAll(async () => await disconnect());

  it("stores hashed PIN (not plaintext) and exposes PIN only to the booking passenger", async () => {
    const rawDoc = await JoinRequest.findById(requestId)
      .select("+pickupVerification.pinHash +pickupVerification.pinSalt")
      .lean();
    expect(rawDoc.pickupVerification.pinHash).toBeDefined();
    expect(rawDoc.pickupVerification.pinSalt).toBeDefined();
    expect(rawDoc.pickupVerification.pinHash).toHaveLength(64);

    // Driver must NOT be able to fetch the PIN
    const driverFetch = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${driverToken}`);
    expect(driverFetch.status).toBe(403);

    // Unrelated passenger must NOT be able to fetch the PIN
    const otherFetch = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${otherClientToken}`);
    expect(otherFetch.status).toBe(403);

    // Assigned passenger receives 6-digit PIN
    const passengerFetch = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);
    expect(passengerFetch.status).toBe(200);
    expect(passengerFetch.body.pin).toMatch(/^\d{6}$/);
  });

  it("enforces ARRIVING -> IN_PROGRESS transition only with valid PIN", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);
    const pin = pinRes.body.pin;

    // Cannot verify before driver marks arrival (ACCEPTED -> IN_PROGRESS blocked)
    const beforeArriving = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin });
    expect(beforeArriving.status).toBe(400);
    expect(beforeArriving.body.code).toBe("INVALID_RIDE_STATE");

    // Driver marks arriving
    const arrivingRes = await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);
    expect(arrivingRes.status).toBe(200);
    expect(arrivingRes.body.lifecycleStatus).toBe("ARRIVING");

    // Driver verifies PIN -> IN_PROGRESS
    const verifyRes = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.verified).toBe(true);
    expect(verifyRes.body.lifecycleStatus).toBe("IN_PROGRESS");
    expect(verifyRes.body.tripStatus.pickedUp).toBe(true);
  });

  it("rejects incorrect PIN and locks after excessive attempts", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);
    const realPin = pinRes.body.pin;
    const wrongPin = realPin === "000000" ? "111111" : "000000";

    await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);

    // 4 incorrect attempts
    for (let i = 0; i < 4; i++) {
      const bad = await request(app)
        .post(`/api/joinRequests/${requestId}/verify-pickup`)
        .set("Authorization", `Bearer ${driverToken}`)
        .send({ pin: wrongPin });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("INVALID_PIN");
      expect(bad.body.remainingAttempts).toBe(4 - i);
    }

    // 5th attempt triggers lockout
    const fifth = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin: wrongPin });
    expect(fifth.status).toBe(429);
    expect(fifth.body.code).toBe("MAX_ATTEMPTS_EXCEEDED");

    // Even the correct PIN is rejected once locked
    const afterLock = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin: realPin });
    expect(afterLock.status).toBe(429);
    expect(afterLock.body.code).toBe("MAX_ATTEMPTS_EXCEEDED");
  });

  it("rejects expired PIN", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);
    const pin = pinRes.body.pin;

    await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);

    await JoinRequest.updateOne(
      { _id: requestId },
      { $set: { "pickupVerification.expiresAt": new Date(Date.now() - 5000) } },
    );

    const res = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("PIN_EXPIRED");
  });

  it("prevents replay of a used PIN and rejects already-started ride", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);
    const pin = pinRes.body.pin;

    await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);

    const first = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin });
    expect(first.status).toBe(200);

    const replay = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin });
    expect(replay.status).toBe(409);
    expect(replay.body.code).toBe("RIDE_ALREADY_STARTED");
  });

  it("rejects verification by wrong driver", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);

    await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);

    const res = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${otherDriverToken}`)
      .send({ pin: pinRes.body.pin });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("UNAUTHORIZED_DRIVER");
  });

  it("allows only one concurrent verification request to succeed", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);
    const pin = pinRes.body.pin;

    await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);

    const results = await Promise.all([
      request(app)
        .post(`/api/joinRequests/${requestId}/verify-pickup`)
        .set("Authorization", `Bearer ${driverToken}`)
        .send({ pin }),
      request(app)
        .post(`/api/joinRequests/${requestId}/verify-pickup`)
        .set("Authorization", `Bearer ${driverToken}`)
        .send({ pin }),
      request(app)
        .post(`/api/joinRequests/${requestId}/verify-pickup`)
        .set("Authorization", `Bearer ${driverToken}`)
        .send({ pin }),
    ]);

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(2);
  });

  it("rejects PIN verification on cancelled ride", async () => {
    const pinRes = await request(app)
      .get(`/api/joinRequests/${requestId}/pickup-pin`)
      .set("Authorization", `Bearer ${clientToken}`);

    await request(app)
      .put(`/api/joinRequests/${requestId}/arriving`)
      .set("Authorization", `Bearer ${driverToken}`);

    await request(app)
      .post(`/api/rides/${rideId}/cancel`)
      .set("Authorization", `Bearer ${driverToken}`);

    const verifyRes = await request(app)
      .post(`/api/joinRequests/${requestId}/verify-pickup`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ pin: pinRes.body.pin });
    expect(verifyRes.status).toBe(409);
    expect(verifyRes.body.code).toBe("RIDE_CANCELLED");
  });
});
