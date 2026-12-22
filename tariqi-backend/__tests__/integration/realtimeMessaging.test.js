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
const Message = require("../../models/message");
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

describe("Real-Time Messaging & Offline Synchronization", () => {
  let port;
  let driverToken, passengerToken, outsiderToken;
  let rideId;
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

    await request(app)
      .put(`/api/joinRequests/${joinRes.body._id}/approve`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ approved: true });
  });

  afterEach(() => {
    while (openSockets.length > 0) {
      openSockets.pop().disconnect();
    }
  });

  afterAll(async () => {
    await new Promise((resolve) => app.httpServer.close(resolve));
    await disconnect();
  });

  it("persists WebSocket messages in MongoDB, delivers to ride participants, and blocks outsiders", async () => {
    const driverSock = await connectSocket(port, driverToken);
    const passengerSock = await connectSocket(port, passengerToken);
    const outsiderSock = await connectSocket(port, outsiderToken);
    openSockets.push(driverSock, passengerSock, outsiderSock);

    await emitAck(driverSock, "ride:join", { rideId });
    await emitAck(passengerSock, "ride:join", { rideId });

    const outsiderSend = await emitAck(outsiderSock, "chat:send", {
      rideId,
      content: "Unauthorized intrusion",
    });
    expect(outsiderSend.ok).toBe(false);
    expect(outsiderSend.code).toBe("UNAUTHORIZED_PARTICIPANT");

    const received = new Promise((resolve) => {
      passengerSock.once("chat:new_message", (msg) => resolve(msg));
    });

    const sendAck = await emitAck(driverSock, "chat:send", {
      rideId,
      content: "Arriving in 2 minutes",
      clientMessageId: "client-uuid-1",
    });
    expect(sendAck.ok).toBe(true);
    expect(sendAck.message.seq).toBe(1);

    const pushed = await received;
    expect(pushed.content).toBe("Arriving in 2 minutes");

    const dbMessages = await Message.find({ ride: rideId }).lean();
    expect(dbMessages).toHaveLength(1);
    expect(dbMessages[0].content).toBe("Arriving in 2 minutes");
  });

  it("prevents duplicate messages using clientMessageId idempotency", async () => {
    const first = await request(app)
      .post(`/api/chat/${rideId}/messages`)
      .set("Authorization", `Bearer ${passengerToken}`)
      .send({ content: "See you outside", clientMessageId: "dup-key-1" });
    expect(first.status).toBe(201);

    const retry = await request(app)
      .post(`/api/chat/${rideId}/messages`)
      .set("Authorization", `Bearer ${passengerToken}`)
      .send({ content: "See you outside", clientMessageId: "dup-key-1" });
    expect(retry.status).toBe(200);
    expect(retry.body._id).toBe(first.body._id);

    const count = await Message.countDocuments({ ride: rideId });
    expect(count).toBe(1);
  });

  it("synchronizes offline messages after reconnection using afterSeq and updates read receipts", async () => {
    // Message 1 sent while both online or via REST
    const m1 = await request(app)
      .post(`/api/chat/${rideId}/messages`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ content: "Msg 1", clientMessageId: "m1" });
    expect(m1.status).toBe(201);

    // Passenger goes offline; driver sends Msg 2 and Msg 3
    await request(app)
      .post(`/api/chat/${rideId}/messages`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ content: "Msg 2 (offline)", clientMessageId: "m2" });
    await request(app)
      .post(`/api/chat/${rideId}/messages`)
      .set("Authorization", `Bearer ${driverToken}`)
      .send({ content: "Msg 3 (offline)", clientMessageId: "m3" });

    // Passenger reconnects and syncs from afterSeq=1
    const passengerSock = await connectSocket(port, passengerToken);
    openSockets.push(passengerSock);
    await emitAck(passengerSock, "ride:join", { rideId });

    const syncRes = await emitAck(passengerSock, "chat:sync", {
      rideId,
      afterSeq: m1.body.seq,
    });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.messages.map((m) => m.content)).toEqual([
      "Msg 2 (offline)",
      "Msg 3 (offline)",
    ]);

    // Passenger acknowledges read receipt
    const ackRes = await emitAck(passengerSock, "chat:ack", {
      rideId,
      messageIds: syncRes.messages.map((m) => m._id),
      type: "read",
    });
    expect(ackRes.ok).toBe(true);
    expect(ackRes.updatedIds).toHaveLength(2);

    const updated = await Message.findById(syncRes.messages[0]._id).lean();
    expect(updated.status).toBe("read");
  });
});
