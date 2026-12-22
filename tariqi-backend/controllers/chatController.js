const chatService = require("../services/chatService");

const handleChatError = (res, error) => {
  const statusCode = error.statusCode || 500;
  return res.status(statusCode).json({
    code: error.code,
    message: error.message || "Server error",
  });
};

const createChatRoom = async (req, res) => {
  try {
    const chatRoom = await chatService.createOrGetChatRoom({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
    });
    res.status(201).json(chatRoom);
  } catch (error) {
    handleChatError(res, error);
  }
};

const getChatMessages = async (req, res) => {
  try {
    const { limit, beforeSeq, afterSeq, since, paginated } = req.query;
    const result = await chatService.getMessages({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
      limit,
      beforeSeq,
      afterSeq,
      since,
      paginated: paginated === "true",
    });
    res.json(result);
  } catch (error) {
    handleChatError(res, error);
  }
};

const sendMessage = async (req, res) => {
  try {
    const { content, clientMessageId } = req.body || {};
    const result = await chatService.sendMessage({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
      content,
      clientMessageId,
    });
    res.status(result.deduplicated ? 200 : 201).json(result.message);
  } catch (error) {
    handleChatError(res, error);
  }
};

const acknowledgeMessages = async (req, res) => {
  try {
    const { messageIds, type } = req.body || {};
    const result = await chatService.acknowledgeMessages({
      rideId: req.params.rideId,
      userId: req.user.id,
      role: req.user.role,
      messageIds,
      type,
    });
    res.status(200).json(result);
  } catch (error) {
    handleChatError(res, error);
  }
};

module.exports = {
  createChatRoom,
  getChatMessages,
  sendMessage,
  acknowledgeMessages,
};
