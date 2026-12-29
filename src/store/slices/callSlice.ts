import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import type { CallStateData, CallState, Participant, SyncedCallSession } from '../../features/call/domain/callTypes';
import type { ActiveCallSession } from '../../features/chat/domain/chatTypes';
import { getRemainingSeconds } from '../../utils/sessionDeadline';

const toSyncedSession = (
  session: ActiveCallSession,
  recovered: boolean,
): SyncedCallSession => ({
  sessionId: session.sessionId,
  userId: session.userId,
  astrologerId: session.astrologerId,
  startedAt: session.startedAt,
  endAt: session.endAt,
  recovered,
});

const initialState: CallStateData = {
   callState: 'idle',
   roomId: null,
   callId: null,
   callerId: null,
   participant: null,
   callTime: 0,
   isMuted: false,
   isSpeakerOn: false,
   callDuration: 0,
   error: null,
   syncedSession: null,
};

const callSlice = createSlice({
  name: 'call',
  initialState,
  reducers: {
    setCallState: (state, action: PayloadAction<CallState>) => {
      state.callState = action.payload;
    },
    restoreActiveCall: (_, action: PayloadAction<ActiveCallSession>): CallStateData => {
      const session = action.payload;
      return {
        ...initialState,
        callState: 'connecting',
        roomId: session.roomId,
        callId: session.callId,
        callerId: session.userId,
        participant: { id: session.userId, name: session.userName },
        callTime: getRemainingSeconds(session.endAt),
        callDuration: session.elapsedSeconds,
        syncedSession: toSyncedSession(session, true),
      };
    },
    syncActiveCall: (state, action: PayloadAction<ActiveCallSession>) => {
      const session = action.payload;
      if (state.roomId !== session.roomId) {
        return;
      }
      const recovered = state.syncedSession?.recovered ?? false;
      state.callId = session.callId;
      state.callerId = state.callerId || session.userId;
      state.callTime = getRemainingSeconds(session.endAt);
      if (recovered || state.callState === 'connected') {
        state.callDuration = session.elapsedSeconds;
      }
      state.syncedSession = toSyncedSession(session, recovered);
    },
    setRoomId: (state, action: PayloadAction<string | null>) => {
      state.roomId = action.payload;
      // Only an incoming call sets its room this way; drop any earlier sync.
      state.syncedSession = null;
    },
    setCallId: (state, action: PayloadAction<string | null>) => {
      state.callId = action.payload;
    },
    setCallerId: (state, action: PayloadAction<string | null>) => {
      state.callerId = action.payload;
    },
    setParticipant: (state, action: PayloadAction<Participant | null>) => {
      state.participant = action.payload;
    },
    toggleMute: (state) => {
      state.isMuted = !state.isMuted;
    },
    setMuted: (state, action: PayloadAction<boolean>) => {
      state.isMuted = action.payload;
    },
    toggleSpeaker: (state) => {
      state.isSpeakerOn = !state.isSpeakerOn;
    },
    setSpeakerOn: (state, action: PayloadAction<boolean>) => {
      state.isSpeakerOn = action.payload;
    },
setCallDuration: (state, action: PayloadAction<number>) => {
       state.callDuration = action.payload;
     },
    setCallTime: (state, action: PayloadAction<number>) => {
       state.callTime = action.payload;
     },
    incrementCallDuration: (state) => {
       state.callDuration += 1;
     },
    decrementCallTime: (state) => {
       state.callTime = Math.max(0, state.callTime - 1);
     },
    resetCallDuration: (state) => {
      state.callDuration = 0;
    },
    setError: (state, action: PayloadAction<string | null>) => {
      state.error = action.payload;
    },
    resetCall: () => initialState,
  },
});

export const {
   restoreActiveCall,
   syncActiveCall,
   setCallState,
   setRoomId,
   setCallId,
   setCallerId,
   setParticipant,
   setCallTime,
   toggleMute,
   setMuted,
   toggleSpeaker,
   setSpeakerOn,
   setCallDuration,
   incrementCallDuration,
   decrementCallTime,
   resetCallDuration,
   setError,
   resetCall,
} = callSlice.actions;

export default callSlice.reducer;
