const express = require("express");
const router = express.Router();
const {
  createChatRoom,
  getChatMessages,
  sendMessage,
  acknowledgeMessages,
} = require("../controllers/chatController");
const { protect } = require("../middleware/auth");

// Create chat room for a ride
router.post("/:rideId", protect, createChatRoom);

// Get chat messages (supports ?limit=&beforeSeq=&afterSeq=&since=&paginated=true)
router.get("/:rideId/messages", protect, getChatMessages);

// Send message
router.post("/:rideId/messages", protect, sendMessage);

// Acknowledge message delivery/read receipts
router.post("/:rideId/messages/ack", protect, acknowledgeMessages);

module.exports = router;
