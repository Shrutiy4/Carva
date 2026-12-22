const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/auth");
const {
  processLiveLocationUpdate,
  getRideLocationsSnapshot,
} = require("../services/locationService");
const callService = require("../services/callService");

const handleError = (res, err) => {
  return res.status(err.statusCode || 500).json({
    code: err.code,
    message: err.message || "Server error",
  });
};

// WebRTC ICE server config (STUN/TURN credentials never hardcoded in client)
router.get("/realtime/rtc-config", protect, (req, res) => {
  res.status(200).json(callService.getRtcConfig(req.user.id));
});

// Live ride location snapshot with staleness metadata
router.get("/rides/:rideId/locations", protect, async (req, res) => {
  try {
    const snapshot = await getRideLocationsSnapshot({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
    });
    res.status(200).json(snapshot);
  } catch (err) {
    handleError(res, err);
  }
});

// REST fallback for ride-scoped live location updates
router.post("/rides/:rideId/locations", protect, async (req, res) => {
  try {
    const result = await processLiveLocationUpdate({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
      payload: req.body,
    });
    res.status(200).json({
      accepted: result.accepted,
      throttled: result.throttled,
      deduplicated: result.deduplicated,
      timestamp: result.entry?.updatedAt || new Date().toISOString(),
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Check active call session on a ride (for reconnect / recovery)
router.get("/rides/:rideId/call/active", protect, async (req, res) => {
  try {
    const call = await callService.getActiveCallForRide({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
    });
    res.status(200).json({ activeCall: call });
  } catch (err) {
    handleError(res, err);
  }
});

module.exports = router;
