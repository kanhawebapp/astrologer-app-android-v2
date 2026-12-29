import { useEffect, useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import { useSelector, shallowEqual } from 'react-redux';
import { RootState } from '../../../../store';
import {
  acquireSessionTimer,
  tickSessionTimer,
} from '../../../../services/recovery/sessionTimer';

export const useChatTimer = () => {
  const releaseRef = useRef<(() => void) | null>(null);

  const activeSession = useSelector(
    (state: RootState) => state.chat.activeSession,
    shallowEqual,
  );
  const chatStatus = useSelector(
    (state: RootState) => state.chat.chatStatus,
    shallowEqual,
  );

  // The countdown itself is driven by the shared session deadline timer.
  const startTimer = useCallback(() => {
    if (!releaseRef.current) {
      releaseRef.current = acquireSessionTimer();
    }
  }, []);

  const stopTimer = useCallback(() => {
    releaseRef.current?.();
    releaseRef.current = null;
  }, []);

  const pauseTimer = useCallback(() => {
    stopTimer();
  }, [stopTimer]);

  const resumeTimer = useCallback(() => {
    if (activeSession && activeSession.remainingTime > 0) {
      startTimer();
    }
  }, [activeSession, startTimer]);

  const shouldRun = chatStatus === 'ACTIVE' && (activeSession?.remainingTime ?? 0) > 0;

  useEffect(() => {
    if (shouldRun) {
      startTimer();
    } else {
      stopTimer();
    }
    return stopTimer;
  }, [shouldRun, activeSession?.sessionId, startTimer, stopTimer]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState === 'active') {
        tickSessionTimer();
      }
    });
    return () => subscription.remove();
  }, []);

  const formatTime = useCallback((seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }, []);

  const isTimeLow = useCallback((): boolean => {
    return activeSession !== null && activeSession.remainingTime <= 60;
  }, [activeSession]);

  const isTimeCritical = useCallback((): boolean => {
    return activeSession !== null && activeSession.remainingTime <= 30;
  }, [activeSession]);

  const getProgress = useCallback((): number => {
    if (!activeSession || activeSession.maximumTime === 0) return 0;
    return (activeSession.remainingTime / activeSession.maximumTime) * 100;
  }, [activeSession]);

  return {
    remainingTime: activeSession?.remainingTime ?? 0,
    maximumTime: activeSession?.maximumTime ?? 0,
    formattedTime: formatTime(activeSession?.remainingTime ?? 0),
    isTimeLow: isTimeLow(),
    isTimeCritical: isTimeCritical(),
    progress: getProgress(),
    isActive: chatStatus === 'ACTIVE',
    startTimer,
    stopTimer,
    pauseTimer,
    resumeTimer,
    formatTime,
  };
};
