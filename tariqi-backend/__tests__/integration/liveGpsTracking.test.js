const request = require("supertest");
const { io: ClientSocket } = require("socket.io-client");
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
process.env.STRIPE_SECRET_KEY = "";

const app = require("../../server");
const { locationStore } = require("../../services/locationService");
const { sharedRateLimiter } = require("../../middleware/rateLimit");

const connectSocket = (port, token) =>
  new Promise((resolve, reject) => {
    const socket = ClientSocket(`http://127.0.0.1:${port}`, {
      transports: ["websocket"],
      auth: { token },
      forceNew: true,
    });
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", (err) => reject(err));
  });

const emitAck = (socket, event, payload) =>
  new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res));
  });

describe("Live GPS Tracking (Socket.IO + REST)", () => {
  let port;
  let driverToken, passengerToken, outsiderToken;
  let rideId, requestId;
  const openSockets = [];

  beforeAll(async () => {
    await connect();
    await new Promise((resolve) => {
      app.httpServer.listen(0, "127.0.0.1", () => {
        port = app.httpServer.address().port;
        resolve();
      });
    });
  });

  beforeEach(async () => {
    await clearDB();
    locationStore.clearAll();
    sharedRateLimiter.reset();

    const d = await request(app)
      .post("/api/auth/signup")
      .send({ ...sampleDriver, role: "driver" });
    driverToken = d.body.token;

    const p = await request(app)
      .post("/api/auth/signup")
      .send({ ...sampleClient, role: "client" });
    passengerToken = p.body.token;

    const o = await request(app)
      .post("/api/auth/signup")
      .send({ ...sampleClient2, role: "client" });
    outsiderToken = o.body.token;

    const rideRes = await request(app)
      .post("/api/driver/create/ride")
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ route: [CAIRO_COORDS, GIZA_COORDS], availableSeats: 3 });
    rideId = rideRes.body.ride._id;

    const joinRes = await request(app)
      .post("/api/joinRequests")
      .set("Authorization", `Bearer ${passengerToken}`)
      .send({ rideId, pickup: MAADI_COORDS, dropoff: HELIOPOLIS_COORDS });
    requestId = joinRes.body._id;

    await request(app)
      .put(`/api/joinRequests/${requestId}/approve`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ approved: true });
  });

  afterEach(() => {
    while (openSockets.length > 0) {
      const s = openSockets.pop();
      s.disconnect();
    }
  });

  afterAll(async () => {
    await new Promise((resolve) => app.httpServer.close(resolve));
    await disconnect();
  });

  it("rejects unauthenticated WebSocket connections", async () => {
    await expect(connectSocket(port, "invalid-jwt")).rejects.toThrow();
  });

  it("delivers authorized driver GPS updates to passenger and blocks outsider room join", async () => {
    const driverSock = await connectSocket(port, driverToken);
    const passengerSock = await connectSocket(port, passengerToken);
    const outsiderSock = await connectSocket(port, outsiderToken);
    openSockets.push(driverSock, passengerSock, outsiderSock);

    expect((await emitAck(driverSock, "ride:join", { rideId })).ok).toBe(true);
    expect((await emitAck(passengerSock, "ride:join", { rideId })).ok).toBe(true);

    const outsiderJoin = await emitAck(outsiderSock, "ride:join", { rideId });
    expect(outsiderJoin.ok).toBe(false);
    expect(outsiderJoin.code).toBe("UNAUTHORIZED_PARTICIPANT");

    const received = new Promise((resolve) => {
      passengerSock.once("location:updated", (data) => resolve(data));
    });

    const locAck = await emitAck(driverSock, "location:update", {
      rideId,
      lat: 30.05,
      lng: 31.24,
      accuracy: 8,
      heading: 90,
      speed: 12,
      timestamp: new Date().toISOString(),
    });
    expect(locAck.ok).toBe(true);

    const payload = await received;
    expect(payload.rideId).toBe(rideId);
    expect(payload.role).toBe("driver");
    expect(payload.location.lat).toBe(30.05);
    expect(payload.location.lng).toBe(31.24);
  });

  it("rejects invalid coordinates and stale timestamps", async () => {
    const driverSock = await connectSocket(port, driverToken);
    openSockets.push(driverSock);

    const badCoord = await emitAck(driverSock, "location:update", {
      rideId,
      lat: 999,
      lng: 31.2,
    });
    expect(badCoord.ok).toBe(false);
    expect(badCoord.code).toBe("INVALID_COORDINATES");

    const staleTime = new Date(Date.now() - 120 * 1000).toISOString();
    const staleAck = await emitAck(driverSock, "location:update", {
      rideId,
      lat: 30.05,
      lng: 31.24,
      timestamp: staleTime,
    });
    expect(staleAck.ok).toBe(false);
    expect(staleAck.code).toBe("STALE_LOCATION");
  });

  it("enforces passenger location-sharing consent before accepting passenger GPS", async () => {
    const passengerSock = await connectSocket(port, passengerToken);
    const driverSock = await connectSocket(port, driverToken);
    openSockets.push(passengerSock, driverSock);

    // Disabled by default
    const blockedAck = await emitAck(passengerSock, "location:update", {
      rideId,
      lat: MAADI_COORDS.lat,
      lng: MAADI_COORDS.lng,
    });
    expect(blockedAck.ok).toBe(false);
    expect(blockedAck.code).toBe("LOCATION_SHARING_DISABLED");

    // Passenger enables sharing
    const toggleRes = await request(app)
      .put(`/api/joinRequests/${requestId}/location-sharing`)
      .set("Authorization", `Bearer ${passengerToken}`)
      .send({ enabled: true });
    expect(toggleRes.status).toBe(200);

    const driverReceived = new Promise((resolve) => {
      driverSock.once("location:updated", (data) => resolve(data));
    });

    const allowedAck = await emitAck(passengerSock, "location:update", {
      rideId,
      lat: MAADI_COORDS.lat,
      lng: MAADI_COORDS.lng,
    });
    expect(allowedAck.ok).toBe(true);

    const event = await driverReceived;
    expect(event.role).toBe("client");
    expect(event.location.lat).toBe(MAADI_COORDS.lat);
  });

  it("stops location sharing and hides locations when ride is completed", async () => {
    const driverSock = await connectSocket(port, driverToken);
    openSockets.push(driverSock);

    await request(app)
      .post(`/api/rides/${rideId}/locations`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ lat: 30.05, lng: 31.24 });

    const endRes = await request(app)
      .post(`/api/driver/end/ride/${rideId}`)
      .set("Authorization", `Bearer ${driverToken}`);
    expect(endRes.status).toBe(200);

    const afterEnd = await emitAck(driverSock, "location:update", {
      rideId,
      lat: 30.06,
      lng: 31.25,
    });
    expect(afterEnd.ok).toBe(false);
    expect(afterEnd.code).toBe("RIDE_COMPLETED");

    const snapshotAfterEnd = await request(app)
      .get(`/api/rides/${rideId}/locations`)
      .set("Authorization", `Bearer ${passengerToken}`);
    expect(snapshotAfterEnd.status).toBe(200);
    expect(snapshotAfterEnd.body.locations).toEqual([]);

    const rideDataAfterEnd = await request(app)
      .get(`/api/user/get/ride/data/${rideId}`)
      .set("Authorization", `Bearer ${passengerToken}`);
    expect(rideDataAfterEnd.status).toBe(200);
    expect(rideDataAfterEnd.body.locations).toEqual([]);
  });

  it("marks snapshot location stale when elapsed time exceeds threshold", async () => {
    await request(app)
      .post(`/api/rides/${rideId}/locations`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ lat: 30.05, lng: 31.24 });

    // Simulate aged entry in ephemeral store
    const driverUserId = (
      await request(app)
        .get(`/api/user/get/ride/data/${rideId}`)
        .set("Authorization", `Bearer ${passengerToken}`)
    ).body.driver._id;

    const entry = locationStore.get(rideId, driverUserId);
    entry.serverTimestamp = Date.now() - 60000;

    const snap = await request(app)
      .get(`/api/rides/${rideId}/locations`)
      .set("Authorization", `Bearer ${passengerToken}`);
    expect(snap.status).toBe(200);
    expect(snap.body.locations[0].isStale).toBe(true);
  });
});
