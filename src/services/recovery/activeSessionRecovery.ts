import {store, type RootState} from '../../store';
import type {RootStackParamList} from '../../navigation/types';
import {
  applyActiveChatDetails,
  setActiveSession,
} from '../../store/slices/chatSlice';
import {getActiveSessionByAstrologerId} from '../../features/chat/data/chatRepository';
import type {
  ActiveCallSession,
  ActiveSession,
  RecoveredChatSession,
} from '../../features/chat/domain/chatTypes';
import {
  expireCall,
  isCallLive,
  releaseEndedCallRecovery,
  restoreCall,
  stopCallRecovery,
  syncLiveCall,
} from '../../features/call/data/callRecovery';
import {getRootRouteNames} from '../navigation/navigationService';
import {getRemainingSeconds} from '../../utils/sessionDeadline';
import {
  acquireSessionTimer,
  holdSessionExpiry,
  releaseSessionExpiry,
  setSessionTimerHandlers,
} from './sessionTimer';
import {inBackground, withTimeout} from './recoveryUtils';

export type RecoveryTrigger =
  | 'launch'
  | 'foreground'
  | 'reconnect'
  | 'deadline'
  | 'retry';

const REQUEST_TIMEOUT_MS = 10000;
export const STARTUP_WAIT_MS = 5000;
// Covers backend lag after a call ends before we learned its sessionId.
const UNIDENTIFIED_END_WINDOW_MS = 60000;

type FetchResult = {ok: true; session: ActiveSession | null} | {ok: false};

let inFlight: {
  key: string;
  trigger: RecoveryTrigger;
  promise: Promise<void>;
} | null = null;
let startup: {key: string; promise: Promise<void>; failed: boolean} | null =
  null;
const endedSessions = new Set<string>();
const endedCalls = new Map<string, number>();

const authKey = () => {
  const {token, user} = store.getState().auth;
  return token && user?.id ? `${user.id}|${token}` : null;
};

export type RecoveredRoute =
  | {name: 'ChatScreen'; params: RootStackParamList['ChatScreen']}
  | {name: 'CallScreen'; params: RootStackParamList['CallScreen']};

export const getRecoveredCallRoute = (
  state: RootState = store.getState(),
): Extract<RecoveredRoute, {name: 'CallScreen'}> | null => {
  const call = state.call;
  if (
    !call.syncedSession?.recovered ||
    !call.roomId ||
    (call.callState !== 'connecting' && call.callState !== 'connected')
  ) {
    return null;
  }
  return {
    name: 'CallScreen',
    params: {
      roomId: call.roomId,
      callId: call.callId ?? undefined,
      callerId: call.callerId ?? '',
      callerName: call.participant?.name || 'Unknown',
    },
  };
};

/** The screen that should be showing for the live session, if any. */
export const getActiveSessionRoute = (
  state: RootState = store.getState(),
): RecoveredRoute | null => {
  const callRoute = getRecoveredCallRoute(state);
  if (callRoute) {
    return callRoute;
  }
  const {activeSession, chatStatus} = state.chat;
  if (
    !activeSession ||
    chatStatus !== 'ACTIVE' ||
    activeSession.astrologerId !== state.auth.user?.id
  ) {
    return null;
  }
  return {
    name: 'ChatScreen',
    params: {
      roomId: activeSession.roomId,
      userId: activeSession.userId,
      userName: activeSession.userName,
      maximumTime: activeSession.maximumTime,
    },
  };
};

const liveChat = () => {
  const {activeSession, chatStatus} = store.getState().chat;
  return chatStatus === 'ACTIVE' ? activeSession : null;
};

const localSessionKey = () => {
  const chat = liveChat();
  if (chat) {
    return `chat:${chat.roomId}`;
  }
  return isCallLive() ? `call:${store.getState().call.roomId}` : null;
};

const canOpenSession = () => {
  const {chat, call} = store.getState();
  if (liveChat() || isCallLive() || call.callState === 'ringing') {
    return false;
  }
  if (
    chat.chatStatus === 'REQUEST' &&
    (chat.activeSession || chat.chatRequests.length > 0)
  ) {
    return false;
  }
  return !getRootRouteNames().some(name =>
    ['IncomingCallFullscreen', 'CallScreen', 'LiveBroadcast'].includes(name),
  );
};

const hasTimeLeft = (session: ActiveSession) =>
  !session.isExpired && getRemainingSeconds(session.endAt) > 0;

const recoverChat = (
  session: RecoveredChatSession,
  trigger: RecoveryTrigger,
) => {
  const current = liveChat();
  if (current) {
    // Keep the customer card of a normally accepted chat as it was.
    const includeProfile = trigger === 'launch' || !!current.customerProfile;
    store.dispatch(
      applyActiveChatDetails(
        includeProfile ? session : {...session, customerProfile: undefined},
      ),
    );
    // At zero, ChatViewModel runs its existing completion flow.
    return;
  }
  if (
    !hasTimeLeft(session) ||
    endedSessions.has(`CHAT:${session.sessionId}`) ||
    !canOpenSession()
  ) {
    return;
  }
  const {auth, chat} = store.getState();
  const cached = chat.chats.find(room => room.roomId === session.roomId);
  store.dispatch(
    setActiveSession({
      ...session,
      remainingTime: getRemainingSeconds(session.endAt),
      userName:
        session.customerProfile?.userName ||
        cached?.userName ||
        session.userName,
      astrologerName: auth.user?.name || session.astrologerName,
    }),
  );
};

const callKey = (callId: string | null | undefined, roomId: string) =>
  callId || roomId;

const recoverCall = (session: ActiveCallSession) => {
  const call = store.getState().call;
  if (isCallLive()) {
    const sameCall =
      call.roomId === session.roomId &&
      (!call.syncedSession ||
        call.syncedSession.sessionId === session.sessionId);
    if (!sameCall) {
      return;
    }
    if (hasTimeLeft(session)) {
      inBackground(syncLiveCall(session));
    } else {
      expireCall();
    }
    return;
  }
  const endedAt = endedCalls.get(callKey(session.callId, session.roomId));
  if (
    !hasTimeLeft(session) ||
    endedSessions.has(`CALL:${session.sessionId}`) ||
    (endedAt !== undefined &&
      Date.now() - endedAt < UNIDENTIFIED_END_WINDOW_MS) ||
    !canOpenSession()
  ) {
    return;
  }
  inBackground(restoreCall(session));
};

const fetchSession = async (
  token: string,
  astrologerId: string,
): Promise<FetchResult> => {
  try {
    return await withTimeout<FetchResult, FetchResult>(
      getActiveSessionByAstrologerId(token, astrologerId).then(session => ({
        ok: true as const,
        session,
      })),
      REQUEST_TIMEOUT_MS,
      {ok: false},
    );
  } catch (error) {
    console.warn('[Recovery] Active session lookup failed', error);
    return {ok: false};
  }
};

const run = async (key: string, trigger: RecoveryTrigger) => {
  const {token, user} = store.getState().auth;
  if (!token || !user?.id) {
    return;
  }
  const before = localSessionKey();
  if (before) {
    holdSessionExpiry();
  }
  const result = await fetchSession(token, user.id);
  if (authKey() !== key) {
    releaseSessionExpiry();
    return;
  }
  if (startup?.key === key) {
    startup.failed = !result.ok;
  }

  const session = result.ok ? result.session : null;
  const endedWhileFetching = !!before && !localSessionKey();
  if (session && !endedWhileFetching) {
    if (session.type === 'CALL') {
      recoverCall(session);
    } else {
      recoverChat(session, trigger);
    }
  }

  const synced = store.getState().call.syncedSession;
  if (
    trigger === 'deadline' &&
    isCallLive() &&
    synced?.recovered &&
    getRemainingSeconds(synced.endAt) === 0
  ) {
    // Calls accepted in this process still end through their socket events.
    expireCall();
  }
  releaseSessionExpiry();
};

export const recoverActiveSession = (
  trigger: RecoveryTrigger,
): Promise<void> => {
  const key = authKey();
  if (!key) {
    return Promise.resolve();
  }
  if (inFlight?.key === key) {
    if (trigger === 'deadline' && inFlight.trigger !== 'deadline') {
      return inFlight.promise.then(() => {
        const synced = store.getState().call.syncedSession;
        if (isCallLive() && synced && getRemainingSeconds(synced.endAt) === 0) {
          return recoverActiveSession('deadline');
        }
      });
    }
    return inFlight.promise;
  }
  const promise: Promise<void> = Promise.resolve()
    .then(() => run(key, trigger))
    .catch(error => console.warn('[Recovery] Failed', error))
    .finally(() => {
      if (inFlight?.promise === promise) {
        inFlight = null;
      }
    });
  inFlight = {key, trigger, promise};
  return promise;
};

/** Runs the launch check once per signed-in astrologer. */
export const startActiveSessionRecovery = (): Promise<void> => {
  const key = authKey();
  if (!key) {
    return Promise.resolve();
  }
  const userId = key.split('|')[0];
  if (startup?.key.split('|')[0] === userId) {
    startup.key = key;
    return startup.promise;
  }
  startup = {key, failed: false, promise: recoverActiveSession('launch')};
  return startup.promise;
};

export const waitForStartupRecovery = (): Promise<void> =>
  withTimeout(startActiveSessionRecovery(), STARTUP_WAIT_MS, undefined);

/** Retries a launch check that failed, as the dashboard used to on focus. */
export const retryStartupRecovery = () =>
  startup?.failed && !localSessionKey()
    ? recoverActiveSession('retry')
    : startActiveSessionRecovery();

const observeEndedSessions = () => {
  let previous = store.getState();
  return store.subscribe(() => {
    const state = store.getState();
    const lastChat = previous.chat;
    const lastCall = previous.call;
    previous = state;

    if (
      lastChat.chatStatus === 'ACTIVE' &&
      lastChat.activeSession &&
      (state.chat.chatStatus !== 'ACTIVE' || !state.chat.activeSession)
    ) {
      // A pending request flips the status but keeps the session alive.
      if (!(state.chat.chatStatus === 'REQUEST' && state.chat.activeSession)) {
        endedSessions.add(`CHAT:${lastChat.activeSession.sessionId}`);
      }
    }

    const wasLive =
      lastCall.callState === 'connecting' || lastCall.callState === 'connected';
    if (wasLive && lastCall.roomId && !isCallLive()) {
      if (lastCall.syncedSession) {
        endedSessions.add(`CALL:${lastCall.syncedSession.sessionId}`);
      } else {
        endedCalls.set(callKey(lastCall.callId, lastCall.roomId), Date.now());
      }
    }
    releaseEndedCallRecovery();
  });
};

export const mountActiveSessionRecovery = (): (() => void) => {
  setSessionTimerHandlers({
    onCallDeadline: () => {
      inBackground(recoverActiveSession('deadline'));
    },
    onOverdueDeadline: () => {
      holdSessionExpiry();
      inBackground(
        recoverActiveSession('foreground').then(() => {
          releaseSessionExpiry();
        }),
      );
    },
  });
  const releaseTimer = acquireSessionTimer();
  const unsubscribe = observeEndedSessions();
  return () => {
    unsubscribe();
    setSessionTimerHandlers(null);
    releaseTimer();
    stopCallRecovery();
    inFlight = null;
    startup = null;
    endedSessions.clear();
    endedCalls.clear();
  };
};
