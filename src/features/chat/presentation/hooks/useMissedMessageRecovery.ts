import {useCallback, useEffect, useRef} from 'react';
import {AppState, AppStateStatus} from 'react-native';
import {useFocusEffect} from '@react-navigation/native';
import {useDispatch, useSelector, shallowEqual} from 'react-redux';
import {RootState, AppDispatch} from '../../../../store';
import {mergeRoomMessages} from '../../../../store/slices/chatSlice';
import {socketManager} from '../../../../services/socket/socketManager';
import {socketClient} from '../../../../services/socket/socketClient';
import {
  isRoomJoinedOnCurrentSocket,
  joinActiveRoom,
  roomDevLog,
} from '../../data/activeRoomJoin';
import {currentChatMessagesApi} from '../../../../services/api/currentChatMessages/currentChatMessages.service';
import type {CurrentChatMessage} from '../../../../services/api/currentChatMessages/currentChatMessages.types';
import type {
  ActiveChatSession,
  ChatMessage,
  ReplyToData,
} from '../../domain/chatTypes';

const DEBUG_PREFIX = '[MissedMessageRecovery]';
const CONNECT_WAIT_TIMEOUT_MS = 15000;

// Resolves true on the socket's actual `connect` event (or immediately if
// already connected), false after the timeout. Always unsubscribes.
const waitForSocketConnection = (timeoutMs: number): Promise<boolean> =>
  new Promise(resolve => {
    if (socketManager.isConnected()) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (connected: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(connected);
    };
    const unsubscribe = socketManager.onConnectionChange(connected => {
      if (connected) {
        finish(true);
      }
    });
    const timer = setTimeout(
      () => finish(socketManager.isConnected()),
      timeoutMs,
    );
  });

const TIME_ONLY_PATTERN = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/;

// createdAt is a time of day without a date ("06:25:55 PM"). It is only used
// to render the bubble time, so it is anchored to the most recent occurrence
// of that time (today, or yesterday if it would otherwise be in the future).
const toDisplayTimestamp = (createdAt: string | null): number => {
  const match = createdAt ? TIME_ONLY_PATTERN.exec(createdAt.trim()) : null;
  if (!match) {
    return Date.now();
  }
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] || 0);
  const meridiem = match[4]?.toUpperCase();
  if (meridiem === 'PM' && hours < 12) {
    hours += 12;
  } else if (meridiem === 'AM' && hours === 12) {
    hours = 0;
  }
  const now = new Date();
  const date = new Date(now);
  date.setHours(hours, minutes, seconds, 0);
  if (date.getTime() - now.getTime() > 60 * 1000) {
    date.setDate(date.getDate() - 1);
  }
  return date.getTime();
};

const toReplyTo = (raw: unknown): ReplyToData | null => {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  const reply = value as Record<string, unknown>;
  if (!reply.sender && !reply.message && !reply.image) {
    return null;
  }
  return {
    sender: String(reply.sender || ''),
    message: String(reply.message || ''),
    image: (reply.image as string) || null,
  };
};

interface MappingContext {
  authUserId?: string;
  activeSession: ActiveChatSession | null;
}

const mapCurrentChatMessage = (
  raw: CurrentChatMessage,
  roomId: string,
  {authUserId, activeSession}: MappingContext,
): ChatMessage | null => {
  const msgId = raw.msgId ? String(raw.msgId) : undefined;
  const serverId = raw.id ? String(raw.id) : undefined;
  const id = msgId || serverId;
  if (!id) {
    return null;
  }

  const senderId = raw.senderId ? String(raw.senderId) : '';
  const isOwn =
    !!senderId &&
    (senderId === authUserId || senderId === activeSession?.astrologerId);
  const userName = activeSession?.userName || 'User';
  const astrologerName = activeSession?.astrologerName || '';
  const senderRole = raw.sender?.toUpperCase();
  const senderName =
    senderRole === 'USER'
      ? userName
      : senderRole === 'ASTROLOGER'
      ? astrologerName
      : raw.sender || (isOwn ? astrologerName : userName);
  const image = raw.image || null;

  return {
    type: 'TEXT',
    id,
    msgId,
    serverId,
    roomId,
    sessionId: activeSession?.sessionId || `session_${roomId}`,
    senderId,
    senderName,
    receiverId: raw.receiverId ? String(raw.receiverId) : '',
    receiverName: isOwn ? userName : astrologerName,
    text: raw.message || '[EMPTY]',
    imageUrl: image || undefined,
    image,
    replyTo: toReplyTo(raw.replyTo),
    timestamp: toDisplayTimestamp(raw.createdAt),
    createdAt: raw.createdAt || undefined,
    status: isOwn ? 'sent' : 'delivered',
    isOwn,
  };
};

/**
 * Recovers messages missed while ChatScreen was not receiving socket events
 * (app backgrounded, screen unfocused, socket dropped) by fetching
 * getCurrentChatMessages and merging it into the room's Redux messages.
 */
export const useMissedMessageRecovery = (roomId?: string) => {
  const dispatch = useDispatch<AppDispatch>();
  const authUserId = useSelector((state: RootState) => state.auth.user?.id);
  const activeSession = useSelector(
    (state: RootState) => state.chat.activeSession,
    shallowEqual,
  );

  const roomIdRef = useRef(roomId);
  roomIdRef.current = roomId;
  const contextRef = useRef<MappingContext>({authUserId, activeSession});
  contextRef.current = {authUserId, activeSession};

  const mountedRef = useRef(true);
  const inFlightRoomRef = useRef<string | null>(null);
  // A recovery requested while one is running is coalesced into a single
  // follow-up request, so messages persisted after the first request's
  // snapshot are still fetched.
  const refetchRequestedRef = useRef(false);

  const recoverRef = useRef<(reason: string) => Promise<void>>(async () => {});

  recoverRef.current = async (reason: string) => {
    const targetRoomId = roomIdRef.current;
    if (!targetRoomId || !mountedRef.current) {
      return;
    }
    if (inFlightRoomRef.current === targetRoomId) {
      refetchRequestedRef.current = true;
      return;
    }
    inFlightRoomRef.current = targetRoomId;
    roomDevLog('getCurrentChatMessages request', {
      reason,
      roomId: targetRoomId,
    });

    try {
      const response = await currentChatMessagesApi.getCurrentChatMessages({
        roomId: targetRoomId,
      });
      const result = response?.getCurrentChatMessages;
      if (!mountedRef.current || roomIdRef.current !== targetRoomId) {
        roomDevLog('Discarded history for inactive room', {
          roomId: targetRoomId,
        });
        return;
      }
      if (!result || result.success !== true) {
        roomDevLog('getCurrentChatMessages unsuccessful', {
          roomId: targetRoomId,
          success: result?.success,
        });
        return;
      }
      const apiMessages = Array.isArray(result.data) ? result.data : [];
      const mapped = apiMessages
        .map(raw =>
          mapCurrentChatMessage(raw, targetRoomId, contextRef.current),
        )
        .filter((message): message is ChatMessage => message !== null);

      roomDevLog('getCurrentChatMessages response', {
        roomId: targetRoomId,
        received: apiMessages.length,
        totalCount: result.totalCount,
      });
      dispatch(mergeRoomMessages({roomId: targetRoomId, messages: mapped}));
    } catch (error) {
      console.log(`${DEBUG_PREFIX} Failed to fetch messages:`, error);
    } finally {
      if (inFlightRoomRef.current === targetRoomId) {
        inFlightRoomRef.current = null;
      }
      if (refetchRequestedRef.current && mountedRef.current) {
        refetchRequestedRef.current = false;
        recoverRef.current('coalesced');
      }
    }
  };

  const recoverHistory = useCallback((reason: string) => {
    recoverRef.current(reason);
  }, []);

  // Only one connection/rejoin sequence runs at a time; triggers arriving
  // meanwhile collapse into one follow-up run (keeping the strongest `force`).
  const socketRecoveryRunningRef = useRef(false);
  const queuedSocketRecoveryRef = useRef<{
    reason: string;
    force: boolean;
  } | null>(null);
  const socketRecoveryRef = useRef<
    (reason: string, forceRejoin: boolean) => Promise<void>
  >(async () => {});

  socketRecoveryRef.current = async (reason: string, forceRejoin: boolean) => {
    if (socketRecoveryRunningRef.current) {
      const queued = queuedSocketRecoveryRef.current;
      queuedSocketRecoveryRef.current = {
        reason,
        force: forceRejoin || !!queued?.force,
      };
      roomDevLog('Recovery already running - queued', {reason});
      return;
    }
    const targetRoomId = roomIdRef.current;
    if (!targetRoomId || !mountedRef.current) {
      return;
    }
    socketRecoveryRunningRef.current = true;

    try {
      let connected = socketManager.isConnected();
      roomDevLog('Recovery started', {
        reason,
        roomId: targetRoomId,
        socketConnected: connected,
        joinedOnCurrentSocket: isRoomJoinedOnCurrentSocket(targetRoomId),
      });

      if (!connected) {
        // Show missed messages right away; fetched again after the rejoin.
        recoverHistory(`${reason}:pre-reconnect`);
        roomDevLog('Reconnect attempt', {reason});
        socketManager.reconnect().catch(error => {
          roomDevLog('Reconnect request failed', {error: String(error)});
        });
        connected = await waitForSocketConnection(CONNECT_WAIT_TIMEOUT_MS);
        roomDevLog(connected ? 'Reconnect success' : 'Reconnect timed out', {
          reason,
        });
      }

      if (!mountedRef.current || roomIdRef.current !== targetRoomId) {
        roomDevLog('Recovery aborted - room changed or screen left', {
          reason,
        });
        return;
      }

      if (connected) {
        joinActiveRoom(targetRoomId, reason, forceRejoin);
      }
      recoverHistory(reason);
    } finally {
      socketRecoveryRunningRef.current = false;
      const queued = queuedSocketRecoveryRef.current;
      queuedSocketRecoveryRef.current = null;
      if (queued && mountedRef.current) {
        socketRecoveryRef.current(`${queued.reason}:queued`, queued.force);
      }
    }
  };

  const recoverSocketAndHistory = useCallback(
    (reason: string, forceRejoin: boolean) => {
      socketRecoveryRef.current(reason, forceRejoin);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Initial open, returning to ChatScreen, and the room id becoming known or
  // changing. Rejoins only if this connection has not joined the room yet.
  useFocusEffect(
    useCallback(() => {
      if (roomId) {
        recoverSocketAndHistory('focus', false);
      }
    }, [roomId, recoverSocketAndHistory]),
  );

  // Background/inactive -> active. The server may have dropped the room while
  // the socket stayed connected, so the rejoin is forced.
  useEffect(() => {
    let previousState: AppStateStatus = AppState.currentState;
    const subscription = AppState.addEventListener('change', nextState => {
      roomDevLog('AppState transition', {
        from: previousState,
        to: nextState,
        socketConnected: socketManager.isConnected(),
      });
      const cameFromBackground =
        previousState === 'background' || previousState === 'inactive';
      previousState = nextState;
      if (!cameFromBackground || nextState !== 'active' || !roomIdRef.current) {
        return;
      }
      recoverSocketAndHistory('foreground', true);
    });
    return () => subscription.remove();
  }, [recoverSocketAndHistory]);

  // Every new connection has a new socket.id and no room membership.
  useEffect(() => {
    const unsubscribe = socketManager.onConnectionChange(connected => {
      roomDevLog(
        connected ? 'Socket connect event' : 'Socket disconnect event',
        {
          roomId: roomIdRef.current,
        },
      );
      if (connected && roomIdRef.current) {
        recoverSocketAndHistory('socket-connect', false);
      }
    });
    return unsubscribe;
  }, [recoverSocketAndHistory]);

  // Development visibility into Socket.IO's own reconnection loop.
  useEffect(() => {
    if (!__DEV__) {
      return;
    }
    const manager = socketClient.getExistingSocket()?.io;
    if (!manager) {
      return;
    }
    const onAttempt = (attempt: number) =>
      roomDevLog('Socket.IO reconnect_attempt', {attempt});
    const onReconnect = (attempt: number) =>
      roomDevLog('Socket.IO reconnect', {attempt});
    const onFailed = () => roomDevLog('Socket.IO reconnect_failed');
    manager.on('reconnect_attempt', onAttempt);
    manager.on('reconnect', onReconnect);
    manager.on('reconnect_failed', onFailed);
    return () => {
      manager.off('reconnect_attempt', onAttempt);
      manager.off('reconnect', onReconnect);
      manager.off('reconnect_failed', onFailed);
    };
  }, []);
};
