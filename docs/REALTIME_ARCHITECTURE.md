# Tariqi Real-Time Carpooling & Ride-Verification Architecture

This document describes the architecture, data flows, REST and WebSocket contracts, security controls, and deployment requirements for Tariqi's real-time communication and ride-verification system.

## 1. System Overview

Tariqi integrates six interconnected real-time capabilities on top of the existing Express + MongoDB + Socket.IO backend and Flutter GetX + Dio mobile client:

1. **Live Bidirectional GPS Tracking** (`location:update`, `location:updated`, `/api/rides/:rideId/locations`)
2. **Real-Time Ride-Scoped Messaging & Offline Sync** (`chat:send`, `chat:sync`, `chat:ack`, `/api/chat/:rideId/*`)
3. **In-App WebRTC Voice Calling** (`call:initiate`, `call:accept`, `call:offer`, `call:answer`, `call:ice-candidate`, `call:end`)
4. **Pickup OTP / PIN Verification** (`/api/joinRequests/:requestId/pickup-pin`, `/api/joinRequests/:requestId/verify-pickup`)
5. **Validated Ride & Booking Lifecycle State Machine** (`REQUESTED → ACCEPTED → ARRIVING → IN_PROGRESS → COMPLETED`)
6. **Server-Side Authorization & Rate Limiting** (JWT Socket.IO handshake, ride membership checks, sliding-window rate limits)

```mermaid
flowchart LR
  subgraph FlutterClient["Flutter Mobile Client (GetX + Dio)"]
    UI["Active Ride / Track Ride / Chat / Call UI"]
    Auth["AuthController (JWT)"]
    LocSvc["RealtimeLocationService"]
    SockSvc["SocketService (Socket.IO)"]
    CallSvc["VoiceCallService (WebRTC)"]
  end

  subgraph Backend["Node.js / Express + Socket.IO Server"]
    AuthMW["JWT HTTP & Socket Auth"]
    RideAuth["RideParticipant AuthZ"]
    Lifecycle["RideLifecycleService"]
    OTP["PickupVerificationService (HMAC + AES-GCM)"]
    LocEngine["LocationService (Ephemeral TTL Store)"]
    ChatEngine["ChatService (Sequence + Idempotency)"]
    CallEngine["CallService (Signalling + ICE Config)"]
  end

  subgraph Persistence["Data & External Services"]
    Mongo["MongoDB Atlas (Ride, JoinRequest, Message, CallSession)"]
    STUN["STUN / TURN Relay"]
  end

  UI --> Auth
  UI --> LocSvc
  UI --> CallSvc
  LocSvc --> SockSvc
  CallSvc --> SockSvc
  SockSvc <-->|"Authenticated WebSocket"| AuthMW
  UI <-->|"REST Fallback / History / OTP"| AuthMW
  AuthMW --> RideAuth
  RideAuth --> Lifecycle
  RideAuth --> OTP
  RideAuth --> LocEngine
  RideAuth --> ChatEngine
  RideAuth --> CallEngine
  Lifecycle --> Mongo
  OTP --> Mongo
  ChatEngine --> Mongo
  CallEngine --> Mongo
  CallSvc <-->|"Encrypted P2P / Relay Audio"| STUN
```

---

## 2. Authentication & Authorization Boundaries

- **HTTP Authentication (`middleware/auth.js`)**: Validates `Authorization: Bearer <token>` using `JWT_SECRET` and attaches `{ id, role }`.
- **WebSocket Authentication (`socket/index.js`)**: Validates JWT during the Socket.IO handshake (`handshake.auth.token`, `Authorization` header, or `query.token`). Unauthenticated or expired tokens are rejected before connection establishment (`UNAUTHORIZED`).
- **Room & Participant Authorization (`services/rideAuthService.js`)**:
  - Users are auto-joined to a private `user:<userId>` room on connect.
  - Joining `ride:<rideId>` via `ride:join` checks MongoDB `Ride` membership (`ride.driver === userId` with role `driver`, or `userId` in `ride.passengers` with role `client`). Unauthorized room joins return `{ ok: false, code: "UNAUTHORIZED_PARTICIPANT" }`.
  - All GPS updates, chat operations, OTP endpoints, and WebRTC signalling relays enforce participant membership and role checks server-side.
- **Token Expiration & Sensitive Redaction (`tariqi-frontend`)**:
  - `AuthController` decodes JWT `exp` claims and discards expired tokens on startup.
  - `DioClient` redacts sensitive fields (`password`, `token`, `pin`, `secret`, etc.) from request logs and redirects to login on `401` responses.

---

## 3. Ride & Booking Lifecycle State Machine

Conceptual booking states stored on `JoinRequest.lifecycleStatus` (synchronized with legacy `status` and `tripStatus` fields for backward compatibility):

```mermaid
stateDiagram-v2
  [*] --> REQUESTED: Client sends join request
  REQUESTED --> ACCEPTED: All approvals granted + PIN issued
  REQUESTED --> REJECTED: Driver or passenger declines
  REQUESTED --> CANCELLED: Client cancels request
  ACCEPTED --> ARRIVING: Driver marks arrival
  ACCEPTED --> CANCELLED: Client or driver cancels
  ARRIVING --> IN_PROGRESS: Validated Pickup PIN verified
  ARRIVING --> CANCELLED: Client or driver cancels
  IN_PROGRESS --> COMPLETED: Driver completes dropoff / ends ride
  COMPLETED --> [*]
  CANCELLED --> [*]
  REJECTED --> [*]
```

- **Server as Source of Truth**: Both `POST /api/joinRequests/:requestId/verify-pickup` and the legacy `PUT /api/joinRequests/:requestId/pickup` route enforce PIN verification (`PIN_REQUIRED` if missing). The Flutter UI cannot bypass this transition.

---

## 4. Pickup OTP / PIN Verification

### Security Design
1. Generated on the backend using `crypto.randomInt` (`OTP_LENGTH`, default 6 digits) when a booking is accepted.
2. Stored in `JoinRequest.pickupVerification` as:
   - `pinHash`: `HMAC-SHA256(OTP_HMAC_SECRET || JWT_SECRET, "${rideId}:${requestId}:${salt}:${pin}")`
   - `pinSalt`: 16-byte random hex salt
   - `pinEncrypted`: AES-256-GCM encrypted payload (selected only when the authenticated passenger requests `GET /api/joinRequests/:requestId/pickup-pin`, and unset immediately upon verification).
   - `select: false` + `toJSON`/`toObject` schema transforms strip all PIN cryptographic fields from standard queries and driver API responses.
3. Verification enforces:
   - Driver ownership of the ride (`UNAUTHORIZED_DRIVER`)
   - Booking in `ARRIVING` state (`INVALID_RIDE_STATE`)
   - Non-expired `expiresAt` (`PIN_EXPIRED`)
   - Attempt ceiling (`OTP_MAX_ATTEMPTS`, default 5) and temporary lockout (`OTP_LOCKOUT_MS`, `MAX_ATTEMPTS_EXCEEDED`)
   - Sliding-window rate limiting (`OTP_RATE_LIMIT_MAX` per `OTP_RATE_LIMIT_WINDOW_MS`)
   - Constant-time comparison (`crypto.timingSafeEqual`)
   - Atomic conditional MongoDB `findOneAndUpdate` (`lifecycleStatus: "ARRIVING"`, `pickupVerification.verified: { $ne: true }`, `pickupVerification.invalidated: { $ne: true }`, `pickupVerification.pinHash: candidateHash`) to eliminate concurrent duplicate verification and replay attacks.

```mermaid
sequenceDiagram
  participant P as Passenger App
  participant API as Backend API
  participant DB as MongoDB
  participant D as Driver App

  D->>API: PUT /api/joinRequests/:id/approve {approved:true}
  API->>DB: Save ACCEPTED + HMAC(PIN) + AES-GCM(PIN)
  API-->>D: { finalStatus: "accepted" } (no PIN)
  API-->>P: WS pickup:pin_issued { pin, expiresAt }
  D->>API: PUT /api/joinRequests/:id/arriving
  API->>DB: ACCEPTED -> ARRIVING
  API-->>P: WS ride:status_updated (ARRIVING)
  P->>D: Shares 6-digit PIN verbally
  D->>API: POST /api/joinRequests/:id/verify-pickup { pin }
  API->>DB: Atomic conditional ARRIVING -> IN_PROGRESS + invalidate PIN
  API-->>D: { verified: true, lifecycleStatus: "IN_PROGRESS" }
  API-->>P: WS pickup:verified + ride:status_updated (IN_PROGRESS)
```

---

## 5. Live GPS Tracking Strategy

- **Redis Evaluation**: The current deployment configuration (`render.yaml`, `ecosystem.config.js`, `docker` absence) provisions a single Node.js web service and MongoDB Atlas with no Redis instance. Introducing a mandatory Redis dependency would break free-tier deployments. Therefore, `services/locationService.js` implements an **ephemeral in-memory TTL store** (`InMemoryLocationStore`) for sub-minute live coordinates (`GPS_STORE_TTL_MS = 300000`), while persisting only the user's latest `currentLocation` to MongoDB at a throttled interval (`GPS_DB_PERSIST_INTERVAL_MS = 15000`). Historical GPS breadcrumbing is never permanently written per tick.
- **Throttling & Filtering**:
  - Client (`RealtimeLocationService`) and Server (`locationService.js`) enforce minimum time (`3000ms`) and minimum distance (`10m`) thresholds, coordinate bounds (`lat ∈ [-90, 90]`, `lng ∈ [-180, 180]`), timestamp skew/age validation, and sliding-window rate limits.
- **Consent & Termination**:
  - Driver updates broadcast to `ride:<rideId>`.
  - Passenger updates are accepted **only** when `JoinRequest.locationSharingEnabled === true` and are routed exclusively to the assigned driver (`user:<driverId>`).
  - Active GPS streaming stops automatically when the ride transitions to `completed` or `cancelled`.
- **Staleness Detection**:
  - Snapshots (`GET /api/rides/:rideId/locations`) and Flutter UI timers flag coordinates older than `GPS_STALE_THRESHOLD_MS` (`20s`) as stale.

---

## 6. Real-Time Messaging & Offline Synchronization

- **Persistence-First Delivery**: Messages sent over WebSocket (`chat:send`) or REST (`POST /api/chat/:rideId/messages`) are validated (`CHAT_MAX_LENGTH = 2000`, `CHAT_MAX_PAYLOAD_BYTES = 4096`), assigned a monotonic per-ride sequence number (`ChatRoom.messageSeq`), persisted in the `Message` collection (and mirrored to `ChatRoom.messages`), and then broadcast via `chat:new_message` before returning the ack.
- **Deduplication**: Clients generate a UUID v4 `clientMessageId`. A unique partial compound index on `(ride, sender, clientMessageId)` guarantees idempotent retries on flaky mobile networks.
- **Offline Sync & Pagination**:
  - Reconnecting clients emit `chat:sync` with `{ rideId, afterSeq }` (or `GET /api/chat/:rideId/messages?afterSeq=...`) to retrieve missed messages in exact `seq` order.
  - Scrollback history uses `?beforeSeq=<minSeq>&limit=50`.
- **Delivery & Read Receipts**: Clients acknowledge received/viewed messages via `chat:ack` (`{ rideId, messageIds, type: "delivered" | "read" }`) or `POST /api/chat/:rideId/messages/ack`, broadcasting `chat:message_status` to the ride room.

---

## 7. In-App Voice Calling (WebRTC)

- **Architecture Decision**: Native WebRTC (`flutter_webrtc`) over the existing authenticated Socket.IO signalling server was selected over Agora/Twilio because it requires zero third-party SDK secrets in the client, supports direct encrypted P2P audio, and works immediately with configurable STUN/TURN servers fetched from `GET /api/realtime/rtc-config`.
- **Call State & Signalling Lifecycle**:
  - Persisted in `CallSession` with a unique partial index `{ ride: 1, isLive: 1 }` to prevent duplicate concurrent calls on the same ride.
  - Signalling events (`call:initiate`, `call:accept`, `call:reject`, `call:cancel`, `call:offer`, `call:answer`, `call:ice-candidate`, `call:end`) validate caller/callee ride participation and call state before relaying to the peer's `user:<peerId>` room.
  - Calls are automatically terminated when a ride completes/cancels or after a disconnect grace period (`CALL_DISCONNECT_GRACE_MS`).
- **No Call Recording**: Audio streams are strictly ephemeral peer-to-peer / TURN-relayed media.

```mermaid
sequenceDiagram
  participant P as Passenger (Caller)
  participant S as Socket.IO Signalling Server
  participant D as Driver (Callee)

  P->>S: call:initiate { rideId }
  S-->>P: ack { callId, iceServers }
  S-->>D: call:incoming { callId, caller, iceServers }
  D->>S: call:accept { callId }
  S-->>P: call:accepted { callId }
  P->>S: call:offer { callId, sdp }
  S-->>D: call:offer { callId, payload }
  D->>S: call:answer { callId, sdp }
  S-->>P: call:answer { callId, payload }
  P<-->S: call:ice-candidate
  D<-->S: call:ice-candidate
  Note over P,D: Encrypted WebRTC Audio (STUN/TURN)
  D->>S: call:end { callId }
  S-->>P: call:ended { callId, durationSeconds }
```

---

## 8. REST & WebSocket Contracts

### REST Endpoints Added / Updated

| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `PUT` | `/api/joinRequests/:requestId/arriving` | Driver | Transition `ACCEPTED → ARRIVING` |
| `GET` | `/api/joinRequests/:requestId/pickup-pin` | Passenger | Retrieve decrypted active 6-digit pickup PIN |
| `POST` | `/api/joinRequests/:requestId/pickup-pin/regenerate` | Passenger | Issue a fresh pickup PIN |
| `POST` | `/api/joinRequests/:requestId/verify-pickup` | Driver | Verify pickup PIN and transition `ARRIVING → IN_PROGRESS` |
| `PUT` | `/api/joinRequests/:requestId/pickup` | Driver | Enforces `{ pin }` verification before pickup |
| `PUT` | `/api/joinRequests/:requestId/location-sharing` | Passenger | Toggle live GPS sharing consent (`{ enabled }`) |
| `POST` | `/api/rides/:rideId/arriving` | Driver | Mark arrival for booking(s) on ride |
| `POST` | `/api/rides/:rideId/cancel` | Driver | Cancel ride, invalidate PINs, clear tracking/calls |
| `GET` | `/api/driver/ride/:rideId/status` | Driver | Poll ride & passenger lifecycle state |
| `GET` | `/api/rides/:rideId/locations` | Participant | Snapshot of peer locations + `isStale` flag |
| `POST` | `/api/rides/:rideId/locations` | Participant | REST fallback for live GPS update |
| `GET` | `/api/realtime/rtc-config` | Authenticated | Fetch server-configured STUN/TURN ICE servers |
| `GET` | `/api/rides/:rideId/call/active` | Participant | Check active call session on ride |
| `POST` | `/api/chat/:rideId/messages/ack` | Participant | Mark messages `delivered` or `read` |

### WebSocket Events (`socket/index.js`)

- **Client → Server (with ACK)**:
  - `ride:join` / `ride:leave` `{ rideId }`
  - `location:update` `{ rideId, lat, lng, accuracy?, heading?, speed?, timestamp? }`
  - `location:request_snapshot` `{ rideId }`
  - `chat:send` `{ rideId, content, clientMessageId? }`
  - `chat:sync` `{ rideId, afterSeq?, since?, limit? }`
  - `chat:ack` `{ rideId, messageIds, type }`
  - `call:initiate` `{ rideId, targetUserId? }`
  - `call:accept`, `call:reject`, `call:cancel`, `call:end` `{ callId, reason? }`
  - `call:offer`, `call:answer` `{ callId, sdp }`
  - `call:ice-candidate` `{ callId, candidate }`
- **Server → Client**:
  - `location:updated`, `location:sharing_updated`
  - `chat:new_message`, `chat:new_message_notification`, `chat:message_status`
  - `ride:status_updated`, `ride:cancelled`, `join_request:new`
  - `pickup:pin_issued`, `pickup:verified`
  - `call:incoming`, `call:accepted`, `call:rejected`, `call:cancelled`, `call:offer`, `call:answer`, `call:ice-candidate`, `call:ended`

---

## 9. Environment Variables & External Setup

Configure `tariqi-backend/.env` (see `.env.example`):

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `3000` | HTTP + WebSocket listen port |
| `MONGO_URI` | Yes | — | MongoDB Atlas / local connection URI |
| `JWT_SECRET` | Yes | — | Signing secret for JWTs |
| `OTP_HMAC_SECRET` | Recommended | `JWT_SECRET` | Dedicated HMAC/AES key for pickup PINs |
| `OTP_LENGTH` | No | `6` | Numeric PIN length |
| `OTP_TTL_MS` | No | `1800000` | PIN expiration window (30 min) |
| `OTP_MAX_ATTEMPTS` | No | `5` | Failed attempts before lockout |
| `OTP_LOCKOUT_MS` | No | `900000` | Lockout duration (15 min) |
| `GPS_MIN_INTERVAL_MS` | No | `3000` | Minimum interval between stored GPS updates |
| `GPS_MIN_DISTANCE_METERS` | No | `10` | Minimum movement filter |
| `GPS_STALE_THRESHOLD_MS` | No | `20000` | Age threshold after which GPS is flagged stale |
| `STUN_URLS` | No | Google STUN | Comma-separated STUN server URLs |
| `TURN_URLS` | Prod | `""` | Comma-separated TURN relay URLs (e.g. coturn / Metered / Twilio NTS) |
| `TURN_USERNAME` | Prod | `""` | TURN username |
| `TURN_CREDENTIAL` | Prod | `""` | TURN credential |
| `CALL_RING_TIMEOUT_MS` | No | `45000` | Ring timeout before marking call missed |

### External Infrastructure for Production Calling
- Direct P2P WebRTC works over STUN on permissive networks, but **symmetric NAT / strict cellular carriers require a TURN relay** (e.g. self-hosted `coturn` or a managed TURN service). Populate `TURN_URLS`, `TURN_USERNAME`, and `TURN_CREDENTIAL` on the backend—never embed TURN credentials in Flutter source code.
- If using Nginx or a reverse proxy (`nginx.conf`), ensure WebSocket upgrade headers (`Upgrade`, `Connection "upgrade"`) are forwarded.

---

## 10. Local Setup & Testing

### Backend
```bash
cd tariqi-backend
npm install
cp .env.example .env
npm run dev
npm test
```

### Flutter Frontend
```bash
cd tariqi-frontend
flutter pub get
flutter test
flutter run
```

Update `tariqi-frontend/lib/const/app_config.dart` (`baseUrl` and `socketUrl`) when testing from an Android emulator (`10.0.2.2:3000`) or physical device (`<LAN-IP>:3000`).

---

## 11. Known Limitations

1. **In-Memory Ephemeral GPS & Rate-Limit Store**: Suitable for single-instance Node.js deployments (e.g., Render free tier). Horizontal multi-instance scaling would require configuring a Socket.IO Redis adapter and moving `locationStore` / `sharedRateLimiter` to Redis.
2. **Background Call Ringing When App Is Killed**: In-app Socket.IO delivers `call:incoming` while the app is active or backgrounded with a live socket. Receiving incoming calls when the OS terminates the app requires integrating FCM / APNs VoIP push notifications (PushKit / ConnectionService).
3. **TURN Relay Provisioning**: Public STUN servers are configured by default; production cellular reliability requires setting `TURN_URLS` / credentials in backend environment variables.
4. **Flutter CLI Verification**: Flutter/Dart SDK is not installed in the current Windows shell environment, so `flutter pub get` / `flutter test` could not be executed in this workspace and must be run in a Flutter-enabled environment.
