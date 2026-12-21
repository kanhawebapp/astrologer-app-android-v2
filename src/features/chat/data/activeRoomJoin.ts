import {socketClient} from '../../../services/socket/socketClient';

const DEBUG_PREFIX = '[RoomRejoin]';
const JOIN_ACK_TIMEOUT_MS = 5000;

export const roomDevLog = (
  message: string,
  details?: Record<string, unknown>,
) => {
  if (__DEV__) {
    console.log(`${DEBUG_PREFIX} ${message}`, details ?? '');
  }
};

// Socket.IO room membership belongs to one server-side connection, identified
// by socket.id. A new id (reconnect, new socket) means the room must be joined
// again even though `socket.connected` is true.
let joinedRoom: {roomId: string; socketId: string} | null = null;

const getConnectedSocket = () => {
  const socket = socketClient.getExistingSocket();
  return socket?.connected && socket.id ? socket : null;
};

export const markRoomJoined = (roomId: string): void => {
  const socket = getConnectedSocket();
  if (socket?.id) {
    joinedRoom = {roomId, socketId: socket.id};
    roomDevLog('Room marked joined', {roomId, socketId: socket.id});
  }
};

export const isRoomJoinedOnCurrentSocket = (roomId: string): boolean => {
  const socket = getConnectedSocket();
  return (
    !!socket &&
    joinedRoom?.roomId === roomId &&
    joinedRoom.socketId === socket.id
  );
};

/**
 * Joins `roomId` on the current connection using the existing events:
 * `joinChat` (as emitted by acceptChatAstrologer) and `join_room` (as emitted
 * by ChatScreen on mount). Returns false when there is no connected socket.
 */
export const joinActiveRoom = (
  roomId: string,
  reason: string,
  force: boolean,
): boolean => {
  const socket = getConnectedSocket();
  if (!socket || !socket.id) {
    roomDevLog('Join skipped - socket not connected', {roomId, reason});
    return false;
  }
  if (!force && isRoomJoinedOnCurrentSocket(roomId)) {
    roomDevLog('Join skipped - already joined on this connection', {
      roomId,
      socketId: socket.id,
      reason,
    });
    return true;
  }

  roomDevLog('Joining room', {roomId, socketId: socket.id, reason, force});
  // Payload must stay identical to the joinChat emit in acceptChatAstrologer.
  socket.timeout(JOIN_ACK_TIMEOUT_MS).emit(
    'joinChat',
    {
      username: 'astrologer',
      room_id: roomId,
      joinpersonid: 'ASTROLOGER_ID_HERE',
    },
    (error: Error | null, ack?: unknown) => {
      if (error) {
        roomDevLog('joinChat sent, no ack from server (none expected)', {
          roomId,
        });
      } else {
        roomDevLog('joinChat acknowledged', {
          roomId,
          hasAckPayload: ack !== undefined,
        });
      }
    },
  );
  socket.emit('join_room', {room_id: roomId});
  joinedRoom = {roomId, socketId: socket.id};
  return true;
};
