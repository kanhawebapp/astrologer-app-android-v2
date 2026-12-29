import {store} from '../../../store';
import {
  restoreActiveCall,
  setCallState,
  setError,
  syncActiveCall,
} from '../../../store/slices/callSlice';
import {webrtcService} from '../../../services/call/webrtc.service';
import {ringtoneManager} from '../../../services/call/ringtoneManager';
import {socketClient} from '../../../services/socket/socketClient';
import {socketManager} from '../../../services/socket/socketManager';
import {
  inBackground,
  watchSocketConnections,
  withTimeout,
} from '../../../services/recovery/recoveryUtils';
import type {ActiveCallSession} from '../../chat/domain/chatTypes';
import {callSocketEmitters} from './callSocketEmitters';
import {callSocketService} from './callSocketService';
import {handleCallTimeout} from './callEventHandlers';
import {
  beginRenegotiation,
  CALL_NEGOTIATION_ERROR,
  endRenegotiation,
  ensureRecoveryPeer,
  isAnsweringOffer,
  restoreCallAudio,
} from './callRenegotiation';

const SOCKET_TIMEOUT_MS = 15000;
const REGISTER_GRACE_MS = 3000;
// Longer than the customer app's 6s window for an unanswered offer.
export const REJOIN_RETRY_MS = 8000;
export const MAX_REJOIN_ATTEMPTS = 3;

export const CALL_MIC_ERROR =
  'Please allow microphone access, then retry the call.';
export const CALL_SOCKET_ERROR =
  'Waiting for the network to reconnect the call.';

interface Recovery {
  roomId: string;
  sessionId: string;
  joinedSocketId: string | null;
  attempts: number;
  running: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  stopWatching: () => void;
}

let recovery: Recovery | null = null;
let joinedNormalCall: {roomId: string; socketId: string} | null = null;

const connectedSocketId = () => {
  const socket = socketClient.getExistingSocket();
  return socket?.connected && socket.id ? socket.id : null;
};

export const isCallLive = () => {
  const {callState} = store.getState().call;
  return callState === 'connecting' || callState === 'connected';
};

const isCurrent = (session: Recovery) => {
  const call = store.getState().call;
  return (
    recovery === session &&
    isCallLive() &&
    call.roomId === session.roomId &&
    call.syncedSession?.sessionId === session.sessionId
  );
};

const clearRetry = (session: Recovery) => {
  if (session.retryTimer) {
    clearTimeout(session.retryTimer);
    session.retryTimer = null;
  }
};

export const stopCallRecovery = () => {
  if (recovery) {
    clearRetry(recovery);
    recovery.stopWatching();
    recovery = null;
  }
  endRenegotiation();
};

/** Remembers which socket a normally accepted call joined on. */
export const trackNormalCallJoin = () => {
  const {roomId, syncedSession} = store.getState().call;
  if (!isCallLive() || !roomId) {
    joinedNormalCall = null;
    return;
  }
  const socketId = connectedSocketId();
  if (
    !syncedSession?.recovered &&
    socketId &&
    joinedNormalCall?.roomId !== roomId
  ) {
    joinedNormalCall = {roomId, socketId};
  }
};

export const releaseEndedCallRecovery = () => {
  trackNormalCallJoin();
  if (!recovery || isCurrent(recovery)) {
    return;
  }
  stopCallRecovery();
  // Socket-driven endings only flip the state for some events.
  if (!isCallLive() && store.getState().call.callState !== 'ringing') {
    webrtcService.cleanup('call_recovery_ended');
  }
};

const ensureSocket = async (): Promise<string | null> => {
  if (!connectedSocketId()) {
    const token = store.getState().auth.token ?? undefined;
    await withTimeout(
      socketManager
        .reconnect(token)
        .then(() => socketManager.waitUntilConnected())
        .catch(() => undefined),
      SOCKET_TIMEOUT_MS,
      undefined,
    );
  }
  if (!connectedSocketId()) {
    return null;
  }
  // Registration needs a OneSignal id, which may be unavailable.
  await withTimeout(
    socketManager.waitForRegister(),
    REGISTER_GRACE_MS,
    undefined,
  );
  await callSocketService.setupListeners();
  return connectedSocketId();
};

const scheduleRetry = (session: Recovery) => {
  clearRetry(session);
  session.retryTimer = setTimeout(() => {
    session.retryTimer = null;
    if (!isCurrent(session) || webrtcService.isMediaConnected()) {
      return;
    }
    if (isAnsweringOffer()) {
      scheduleRetry(session);
      return;
    }
    if (session.attempts >= MAX_REJOIN_ATTEMPTS) {
      console.warn(
        '[CallRecovery] No media after rejoining; the peer sent no usable offer',
      );
      store.dispatch(setError(CALL_NEGOTIATION_ERROR));
      return;
    }
    inBackground(connectRecoveredCall(session));
  }, REJOIN_RETRY_MS);
};

const onMediaChange = (session: Recovery) => {
  if (!isCurrent(session)) {
    return;
  }
  if (webrtcService.isMediaConnected()) {
    clearRetry(session);
    session.attempts = 0;
  } else if (
    store.getState().call.callState === 'connecting' &&
    !session.retryTimer &&
    !session.running &&
    session.attempts < MAX_REJOIN_ATTEMPTS
  ) {
    scheduleRetry(session);
  }
};

const connectRecoveredCall = async (session: Recovery): Promise<void> => {
  if (!isCurrent(session) || session.running) {
    return;
  }
  session.running = true;
  clearRetry(session);
  try {
    try {
      // getUserMedia requests microphone permission, as in the accept flow.
      await webrtcService.getLocalStream();
    } catch (error) {
      if (isCurrent(session)) {
        store.dispatch(setError(CALL_MIC_ERROR));
      }
      return;
    }
    if (!isCurrent(session)) {
      const {callState} = store.getState().call;
      if (callState === 'idle' || callState === 'ended') {
        webrtcService.cleanup('call_recovery_ended');
      }
      return;
    }

    restoreCallAudio();
    if (!webrtcService.isMediaConnected() && !isAnsweringOffer()) {
      store.dispatch(setCallState('connecting'));
    }
    ensureRecoveryPeer();

    const socketId = await ensureSocket();
    if (!isCurrent(session)) {
      return;
    }
    if (!socketId) {
      store.dispatch(setError(CALL_SOCKET_ERROR));
      return;
    }
    restoreCallAudio();
    store.dispatch(setError(null));

    // Only rejoin the existing room. Accepting again could start a new call.
    session.attempts += 1;
    session.joinedSocketId = socketId;
    await callSocketEmitters.joinCall(session.roomId);
    if (isCurrent(session) && !webrtcService.isMediaConnected()) {
      scheduleRetry(session);
    }
  } catch (error) {
    console.warn('[CallRecovery] Reconnect failed', error);
    if (isCurrent(session)) {
      store.dispatch(setError(CALL_NEGOTIATION_ERROR));
    }
  } finally {
    session.running = false;
  }
};

const startRecovery = (
  roomId: string,
  sessionId: string,
  joinedSocketId: string | null,
): Recovery => {
  const session: Recovery = {
    roomId,
    sessionId,
    joinedSocketId,
    attempts: 0,
    running: false,
    retryTimer: null,
    stopWatching: () => {},
  };
  session.stopWatching = watchSocketConnections(socketId => {
    if (!isCurrent(session) || socketId === session.joinedSocketId) {
      return;
    }
    session.attempts = 0;
    inBackground(rejoinOnNewSocket(session));
  });
  recovery = session;
  beginRenegotiation(roomId, sessionId, () => onMediaChange(session));
  return session;
};

const rejoinOnNewSocket = async (session: Recovery) => {
  if (!webrtcService.isMediaConnected()) {
    await connectRecoveredCall(session);
    return;
  }
  // Audio survived; only restore room membership for signaling.
  if (session.running) {
    return;
  }
  session.running = true;
  try {
    const socketId = await ensureSocket();
    if (socketId && isCurrent(session) && socketId !== session.joinedSocketId) {
      session.joinedSocketId = socketId;
      restoreCallAudio();
      await callSocketEmitters.joinCall(session.roomId);
    }
  } catch (error) {
    console.warn('[CallRecovery] Rejoin failed', error);
  } finally {
    session.running = false;
  }
};

export const restoreCall = (call: ActiveCallSession): Promise<void> => {
  stopCallRecovery();
  ringtoneManager.stopRingtone();
  webrtcService.cleanup('call_recovery_start', true);
  store.dispatch(restoreActiveCall(call));
  return connectRecoveredCall(startRecovery(call.roomId, call.sessionId, null));
};

/** Reconciles a call that is already live in this process. */
export const syncLiveCall = async (call: ActiveCallSession): Promise<void> => {
  store.dispatch(syncActiveCall(call));
  const socketId = connectedSocketId();

  let session = recovery && isCurrent(recovery) ? recovery : null;
  const healthy = webrtcService.isMediaConnected();
  const status = webrtcService.getConnectionStatus();
  const lost =
    !status ||
    [status.connectionState, status.iceConnectionState].some(
      state =>
        state === 'failed' || state === 'closed' || state === 'disconnected',
    );

  if (!session) {
    const joinedId =
      joinedNormalCall?.roomId === call.roomId
        ? joinedNormalCall.socketId
        : null;
    const socketChanged = !!joinedId && joinedId !== socketId;
    // A just-accepted call is still negotiating through the normal path.
    const settled =
      store.getState().call.callState === 'connected' &&
      !webrtcService.isNegotiating();
    if (!settled || (!socketChanged && !lost)) {
      return;
    }
    stopCallRecovery();
    session = startRecovery(call.roomId, call.sessionId, joinedId);
  }

  if (healthy) {
    restoreMediaSettings();
    if (socketId !== session.joinedSocketId) {
      await rejoinOnNewSocket(session);
    }
    return;
  }
  if (session.running || session.retryTimer || isAnsweringOffer()) {
    return;
  }
  session.attempts = 0;
  await connectRecoveredCall(session);
};

const restoreMediaSettings = () => {
  const {isMuted, isSpeakerOn} = store.getState().call;
  webrtcService.restoreAudioSettings(isMuted, isSpeakerOn);
};

export const retryCallRecovery = async () => {
  if (recovery && isCurrent(recovery) && !recovery.running) {
    recovery.attempts = 0;
    await connectRecoveredCall(recovery);
  }
};

export const isCallRecoveryError = (error: string | null) =>
  error === CALL_NEGOTIATION_ERROR ||
  error === CALL_MIC_ERROR ||
  error === CALL_SOCKET_ERROR;

/** Ends the call locally through the existing timeout flow. */
export const expireCall = () => {
  const {roomId, syncedSession} = store.getState().call;
  stopCallRecovery();
  handleCallTimeout({roomId});
  if (!syncedSession) {
    webrtcService.cleanup('call_expired');
  }
};
