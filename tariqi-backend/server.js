require("dotenv").config();

const express = require("express");
const cors = require("cors");
const http = require("http");
const connectDB = require("./config/db");
const authRoutes = require("./routes/auth");
const rideRoutes = require("./routes/rides");
const chatRoutes = require("./routes/chat");
const paymentRoutes = require("./routes/payment");
const notificationRoutes = require("./routes/notifications");
const joinRequestsRoutes = require("./routes/joinRequests");
const realtimeRoutes = require("./routes/realtime");
const { initSocketServer } = require("./socket");

const app = express();
const server = http.createServer(app);
const io = initSocketServer(server);

app.use(cors());
app.use(express.json({ limit: "256kb" }));
app.use("/api/auth", authRoutes);
app.use("/api", rideRoutes);
app.use("/api", realtimeRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/joinRequests", joinRequestsRoutes);

app.get("/", (req, res) => {
  res.send("Tariqi backend is running");
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

// Central safe error handler (never leaks stack traces to clients)
app.use((err, _req, res, _next) => {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ message: "Request payload too large" });
  }
  console.error("Unhandled Express error:", err?.message || err);
  return res.status(err?.statusCode || 500).json({
    message: err?.statusCode ? err.message : "Internal server error",
  });
});

app.httpServer = server;
app.io = io;

if (require.main === module) {
  connectDB();
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
}

module.exports = app;
