# Tariqi — Real-Time Ride Sharing

![Flutter](https://img.shields.io/badge/Flutter-3.x-02569B?logo=flutter&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-Express-339933?logo=nodedotjs&logoColor=white)
![MongoDB](https://img.shields.io/badge/Database-MongoDB%20Atlas-47A248?logo=mongodb&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-lightgrey)

Tariqi is a ride-sharing application with a Flutter mobile client and a Node.js/Express backend. It supports ride creation and discovery, driver-passenger join requests, live ride updates, and ride-specific chat.

> **Project provenance:** This repository is a derivative of [PeterKameel18/tariqi](https://github.com/PeterKameel18/tariqi). The original project's MIT license and copyright notice are retained in [`LICENSE`](LICENSE). Changes and additions in this repository should be documented accurately as they are made.

## Demo

| Login, ride creation, and search | Ride request, pickup/drop-off, and chat |
|---|---|
| ![Demo: login, ride creation, and search](assets/demo/demo.gif) | ![Demo: ride request and chat](assets/demo/demo1.gif) |

The included GIFs are inherited project assets. Replace them with updated captures if the application UI or behavior changes.

## Features

- **Phone authentication:** OTP-based phone authentication using Firebase, with JWT-protected API routes.
- **Ride creation:** Drivers publish pickup and destination details along with available seats.
- **Ride discovery:** Passengers search for rides using location-aware matching backed by MongoDB geospatial queries.
- **Join-request workflow:** Drivers can accept or decline passenger requests.
- **Live ride tracking:** WebSocket events deliver location and ride-status updates to participants.
- **In-ride chat:** Ride participants can exchange messages through a ride-specific real-time channel.

## Architecture and technology

### Backend

- Node.js and Express.js
- MongoDB Atlas and Mongoose
- MongoDB `2dsphere` geospatial indexes
- WebSockets for live location, ride-status, and chat events
- JWT-based API protection
- Firebase Admin SDK for authentication-related server operations

### Mobile client

- Flutter and Dart
- GetX for state management and routing
- `flutter_map` with OpenStreetMap
- Dio for HTTP requests
- Geolocator for location access
- Firebase Authentication for phone OTP flows

## Repository structure

```text
Tariqi-main/
├── tariqi-backend/
│   ├── controllers/
│   ├── models/
│   ├── routes/
│   ├── middleware/
│   ├── config/
│   └── utils/
├── tariqi-frontend/
│   └── lib/
│       ├── controller/
│       ├── models/
│       ├── view/
│       ├── services/
│       ├── const/
│       └── utils/
├── assets/demo/
├── docs/
├── LICENSE
└── README.md
```

## Getting started

### Prerequisites

- Node.js version supported by `tariqi-backend/.node-version`
- Flutter SDK compatible with the project
- A MongoDB database
- A Firebase project configured for the authentication flow

### 1. Clone your repository

After you create your own GitHub repository, replace `YOUR-USERNAME` with your GitHub username:

```bash
git clone https://github.com/Shrutiy4/Tariqi.git
cd Tariqi
```

If your repository has a different name, use its actual URL and directory name.

### 2. Configure and run the backend

```bash
cd tariqi-backend
npm install
```

Create a local `.env` file from the example:

```bash
cp .env.example .env
```

On Windows PowerShell, you can use:

```powershell
Copy-Item .env.example .env
```

Fill in the required values using your own development credentials. Do not commit `.env` or publish credentials, private keys, tokens, or database connection strings.

Start the backend using the script defined in `tariqi-backend/package.json` (for example, `npm run dev` if that script is available).

### 3. Configure and run the Flutter app

Open a second terminal:

```bash
cd tariqi-frontend
flutter pub get
flutter run
```

Ensure the app's API configuration points to the backend instance you are authorized to use. Emulator and physical-device networking may require a different host address than `localhost`.

## Environment configuration

Use `tariqi-backend/.env.example` as the source of truth for the backend's environment-variable names. Typical configuration includes a server port, database connection string, JWT secret, and Firebase settings. The exact values depend on the code and your Firebase setup.

Never commit real secrets. Use local environment files for development and your hosting provider's secret manager for deployment.

## API & Real-Time Overview

The backend includes routes for authentication, rides, join requests, pickup verification, live GPS snapshots, voice calling configuration, and real-time events. See [`docs/REALTIME_ARCHITECTURE.md`](docs/REALTIME_ARCHITECTURE.md) for full architecture diagrams, REST contracts, WebSocket event schemas, and environment configuration.

Common real-time event categories include:

| Event | Purpose |
|---|---|
| `location:update` / `location:updated` | Share authorized ride-participant GPS updates |
| `ride:status_updated` / `ride:cancelled` | Notify participants about validated ride/booking state transitions |
| `chat:send` / `chat:new_message` / `chat:sync` | Deliver and synchronize persisted in-ride chat messages |
| `pickup:pin_issued` / `pickup:verified` | Deliver passenger pickup PIN and verification confirmation |
| `call:initiate` / `call:offer` / `call:answer` / `call:ice-candidate` | WebRTC voice-call signalling between ride participants |

## Testing

The backend contains unit, integration, and end-to-end tests under `tariqi-backend/__tests__/`. Run the test command defined in `tariqi-backend/package.json` and report measured results only after running the suite in your own environment.

Performance and concurrency figures should be added here only when supported by reproducible benchmarks, including the test setup, workload, and environment.

## Deployment

Deployment requires your own backend hosting, database, and Firebase configuration. Review `render.yaml` and the backend configuration before deploying. Do not assume that an inherited hosted API is yours to operate; use a deployment you control or have permission to use.

## License and attribution

This project includes the MIT license and copyright notice supplied with the source. See [`LICENSE`](LICENSE) for the full terms. Preserve applicable copyright and license notices when redistributing or modifying the project.
