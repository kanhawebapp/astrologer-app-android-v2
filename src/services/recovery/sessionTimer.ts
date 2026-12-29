import {store} from '../../store';
import {
  setSessionDeadline,
  updateSessionTime,
} from '../../store/slices/chatSlice';
import {setCallDuration, setCallTime} from '../../store/slices/callSlice';
import {
  createSessionDeadline,
  getRemainingSeconds,
} from '../../utils/sessionDeadline';

const TICK_MS = 1000;
const SUSPENDED_GAP_MS = 3000;
export const MAX_EXPIRY_HOLD_MS = 5000;

let users = 0;
let interval: ReturnType<typeof setInterval> | null = null;
let unsubscribe: (() => void) | null = null;
let lastTickAt = 0;
let heldUntil = 0;
let onCallDeadline: (() => void) | null = null;
let onOverdueDeadline: (() => void) | null = null;
let firedCallDeadline: string | null = null;

const getChat = () => {
  const {chatStatus, activeSession} = store.getState().chat;
  return chatStatus === 'ACTIVE' ? activeSession : null;
};

const getCall = () => {
  const call = store.getState().call;
  return call.callState === 'connecting' || call.callState === 'connected'
    ? call
    : null;
};

export const setSessionTimerHandlers = (
  handlers: {
    onCallDeadline: () => void;
    onOverdueDeadline: () => void;
  } | null,
) => {
  onCallDeadline = handlers?.onCallDeadline ?? null;
  onOverdueDeadline = handlers?.onOverdueDeadline ?? null;
};

/** Defers local expiry while the server is asked for the latest deadline. */
export const holdSessionExpiry = () => {
  heldUntil = Date.now() + MAX_EXPIRY_HOLD_MS;
};

export const releaseSessionExpiry = () => {
  heldUntil = 0;
  tickSessionTimer();
};

const isPastDeadline = (now: number) => {
  const chatEnd = getChat()?.endAt;
  const callEnd = getCall()?.syncedSession?.endAt;
  return (
    (chatEnd != null && chatEnd <= now) || (callEnd != null && callEnd <= now)
  );
};

export const tickSessionTimer = () => {
  const now = Date.now();
  const held = now < heldUntil;

  const chat = getChat();
  if (chat) {
    if (chat.endAt == null) {
      if (chat.remainingTime > 0) {
        store.dispatch(
          setSessionDeadline(
            createSessionDeadline(Number(chat.remainingTime), now),
          ),
        );
      }
    } else {
      const remaining = getRemainingSeconds(chat.endAt, now);
      if (remaining !== chat.remainingTime && !(held && remaining === 0)) {
        store.dispatch(updateSessionTime(remaining));
      }
    }
  }

  const call = getCall();
  const synced = call?.syncedSession;
  if (call && synced) {
    const remaining = getRemainingSeconds(synced.endAt, now);
    const elapsed = Math.max(0, Math.floor((now - synced.startedAt) / 1000));
    if (remaining > 0 || !held) {
      if (remaining !== call.callTime) {
        store.dispatch(setCallTime(remaining));
      }
      if (
        (synced.recovered || call.callState === 'connected') &&
        elapsed !== call.callDuration
      ) {
        store.dispatch(setCallDuration(elapsed));
      }
    }
    const key = `${synced.sessionId}:${synced.endAt}`;
    if (remaining === 0 && !held && firedCallDeadline !== key) {
      firedCallDeadline = key;
      onCallDeadline?.();
    }
  }
};

const hasCountdown = () =>
  (getChat()?.remainingTime ?? 0) > 0 || !!getCall()?.syncedSession;

const stopInterval = () => {
  if (interval) {
    clearInterval(interval);
    interval = null;
  }
};

const reconcile = () => {
  if (!hasCountdown()) {
    stopInterval();
    return;
  }
  if (interval) {
    return;
  }
  lastTickAt = Date.now();
  interval = setInterval(() => {
    const now = Date.now();
    // After suspension this tick can run before AppState reports 'active'.
    if (now - lastTickAt > SUSPENDED_GAP_MS && isPastDeadline(now)) {
      onOverdueDeadline?.();
    }
    lastTickAt = now;
    tickSessionTimer();
  }, TICK_MS);
  tickSessionTimer();
};

/** Shares one store-driven countdown between every caller. */
export const acquireSessionTimer = (): (() => void) => {
  users += 1;
  if (!unsubscribe) {
    unsubscribe = store.subscribe(reconcile);
    reconcile();
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    users -= 1;
    if (users === 0) {
      unsubscribe?.();
      unsubscribe = null;
      stopInterval();
      heldUntil = 0;
      firedCallDeadline = null;
    }
  };
};
