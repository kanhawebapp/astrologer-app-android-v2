import {useEffect} from 'react';
import {AppState} from 'react-native';
import {useSelector} from 'react-redux';
import type {RootState} from '../store';
import {
  mountActiveSessionRecovery,
  recoverActiveSession,
  startActiveSessionRecovery,
} from '../services/recovery/activeSessionRecovery';
import {
  inBackground,
  watchSocketConnections,
} from '../services/recovery/recoveryUtils';

export const useActiveSessionRecovery = () => {
  const token = useSelector((state: RootState) => state.auth.token);
  const astrologerId = useSelector((state: RootState) => state.auth.user?.id);

  useEffect(() => mountActiveSessionRecovery(), []);

  useEffect(() => {
    if (!token || !astrologerId) {
      return;
    }
    let launched = false;
    inBackground(
      startActiveSessionRecovery().then(() => {
        launched = true;
      }),
    );

    let wasBackgrounded = AppState.currentState === 'background';
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'background') {
        wasBackgrounded = true;
      } else if (next === 'active' && wasBackgrounded) {
        wasBackgrounded = false;
        inBackground(recoverActiveSession('foreground'));
      }
    });

    // The first connection is already covered by the launch check.
    const stopWatching = watchSocketConnections(() => {
      if (launched) {
        inBackground(recoverActiveSession('reconnect'));
      }
    });

    return () => {
      subscription.remove();
      stopWatching();
    };
  }, [token, astrologerId]);
};
