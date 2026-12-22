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
const CallSession = require("../../models/callSession");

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

describe("In-App Voice Calling & WebRTC Signalling", () => {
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

  it("blocks unauthorized call initiation and unauthorized signalling", async () => {
    const outsiderSock = await connectSocket(port, outsiderToken);
    const passengerSock = await connectSocket(port, passengerToken);
    openSockets.push(outsiderSock, passengerSock);

    const unauthorizedInit = await emitAck(outsiderSock, "call:initiate", {
      rideId,
    });
    expect(unauthorizedInit.ok).toBe(false);
    expect(unauthorizedInit.code).toBe("UNAUTHORIZED_PARTICIPANT");

    // Passenger initiates a valid call
    const initRes = await emitAck(passengerSock, "call:initiate", { rideId });
    expect(initRes.ok).toBe(true);

    // Outsider cannot relay SDP offer into that call
    const hijackOffer = await emitAck(outsiderSock, "call:offer", {
      callId: initRes.call.callId,
      sdp: { type: "offer", sdp: "v=0..." },
    });
    expect(hijackOffer.ok).toBe(false);
    expect(hijackOffer.code).toBe("UNAUTHORIZED_SIGNALLING");
  });

  it("supports complete WebRTC signalling lifecycle: initiate -> accept -> offer -> answer -> ICE -> end", async () => {
    const passengerSock = await connectSocket(port, passengerToken);
    const driverSock = await connectSocket(port, driverToken);
    openSockets.push(passengerSock, driverSock);

    const incomingPromise = new Promise((resolve) => {
      driverSock.once("call:incoming", (data) => resolve(data));
    });

    const initAck = await emitAck(passengerSock, "call:initiate", { rideId });
    expect(initAck.ok).toBe(true);
    const callId = initAck.call.callId;

    const incoming = await incomingPromise;
    expect(incoming.callId).toBe(callId);

    // Duplicate call while ringing must be rejected
    const dupAck = await emitAck(driverSock, "call:initiate", { rideId });
    expect(dupAck.ok).toBe(false);
    expect(dupAck.code).toBe("CALL_ALREADY_ACTIVE");

    const acceptedPromise = new Promise((resolve) => {
      passengerSock.once("call:accepted", (data) => resolve(data));
    });
    const acceptAck = await emitAck(driverSock, "call:accept", { callId });
    expect(acceptAck.ok).toBe(true);
    await acceptedPromise;

    const offerPromise = new Promise((resolve) => {
      driverSock.once("call:offer", (data) => resolve(data));
    });
    await emitAck(passengerSock, "call:offer", {
      callId,
      sdp: { type: "offer", sdp: "v=0 fake-offer-sdp" },
    });
    const relayedOffer = await offerPromise;
    expect(relayedOffer.payload.sdp).toBe("v=0 fake-offer-sdp");

    const answerPromise = new Promise((resolve) => {
      passengerSock.once("call:answer", (data) => resolve(data));
    });
    await emitAck(driverSock, "call:answer", {
      callId,
      sdp: { type: "answer", sdp: "v=0 fake-answer-sdp" },
    });
    const relayedAnswer = await answerPromise;
    expect(relayedAnswer.payload.sdp).toBe("v=0 fake-answer-sdp");

    const icePromise = new Promise((resolve) => {
      driverSock.once("call:ice-candidate", (data) => resolve(data));
    });
    await emitAck(passengerSock, "call:ice-candidate", {
      callId,
      candidate: {
        candidate: "candidate:1 1 UDP 2122252543 192.168.1.10 5000 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    });
    const relayedIce = await icePromise;
    expect(relayedIce.payload.sdpMid).toBe("0");

    const endedPromise = new Promise((resolve) => {
      passengerSock.once("call:ended", (data) => resolve(data));
    });
    const endAck = await emitAck(driverSock, "call:end", { callId });
    expect(endAck.ok).toBe(true);
    const ended = await endedPromise;
    expect(ended.status).toBe("ended");

    const stored = await CallSession.findById(callId).lean();
    expect(stored.isLive).toBe(false);
    expect(stored.status).toBe("ended");
  });

  it("handles call rejection and outgoing cancellation cleanly", async () => {
    const passengerSock = await connectSocket(port, passengerToken);
    const driverSock = await connectSocket(port, driverToken);
    openSockets.push(passengerSock, driverSock);

    // Reject path
    const rejectedPromise = new Promise((resolve) => {
      passengerSock.once("call:rejected", (data) => resolve(data));
    });
    const call1 = await emitAck(passengerSock, "call:initiate", { rideId });
    const rejectAck = await emitAck(driverSock, "call:reject", {
      callId: call1.call.callId,
    });
    expect(rejectAck.ok).toBe(true);
    const rejectedEvent = await rejectedPromise;
    expect(rejectedEvent.status).toBe("rejected");

    // Cancel path
    const cancelledPromise = new Promise((resolve) => {
      driverSock.once("call:cancelled", (data) => resolve(data));
    });
    const call2 = await emitAck(passengerSock, "call:initiate", { rideId });
    const cancelAck = await emitAck(passengerSock, "call:cancel", {
      callId: call2.call.callId,
    });
    expect(cancelAck.ok).toBe(true);
    const cancelledEvent = await cancelledPromise;
    expect(cancelledEvent.status).toBe("cancelled");
  });
});
