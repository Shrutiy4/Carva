let ioInstance = null;

const setIo = (io) => {
  ioInstance = io;
};

const getIo = () => ioInstance;

const rideRoom = (rideId) => `ride:${String(rideId)}`;
const userRoom = (userId) => `user:${String(userId)}`;

const emitToRide = (rideId, event, payload) => {
  if (!ioInstance || !rideId) return;
  ioInstance.to(rideRoom(rideId)).emit(event, payload);
};

const emitToUser = (userId, event, payload) => {
  if (!ioInstance || !userId) return;
  ioInstance.to(userRoom(userId)).emit(event, payload);
};

const emitToUsers = (userIds, event, payload) => {
  if (!ioInstance || !Array.isArray(userIds)) return;
  const unique = new Set(userIds.map((id) => String(id)).filter(Boolean));
  for (const userId of unique) {
    ioInstance.to(userRoom(userId)).emit(event, payload);
  }
};

module.exports = {
  setIo,
  getIo,
  rideRoom,
  userRoom,
  emitToRide,
  emitToUser,
  emitToUsers,
};
