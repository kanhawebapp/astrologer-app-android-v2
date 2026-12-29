import {store} from '../../../store';
import {setCallState, setError} from '../../../store/slices/callSlice';
import {webrtcService} from '../../../services/call/webrtc.service';
import {startCallAudio} from '../../../services/call/call.service';
import {callSocketEmitters} from './callSocketEmitters';

/**
 * Answers fresh SDP offers for a call that is being reconnected. The customer
 * app is always the offerer and does not listen for `offer`, so this side
 * stays the answerer, exactly as in the normal accept flow.
 */

interface Renegotiation {
  roomId: string;
  sessionId: string;
  answered: Set<string>;
  offering: string | null;
  pendingOffer: {type: string; sdp: string} | null;
  onMediaChange?: () => void;
}

let active: Renegotiation | null = null;

export const CALL_NEGOTIATION_ERROR =
  'Could not reconnect call audio. Retry or end the call.';

const isCurrent = (session: Renegotiation) => {
  const call = store.getState().call;
  return (
    active === session &&
    call.roomId === session.roomId &&
    call.syncedSession?.sessionId === session.sessionId &&
    (call.callState === 'connecting' || call.callState === 'connected')
  );
};

export const isRenegotiating = (roomId: string | null | undefined) =>
  !!active && active.roomId === roomId && isCurrent(active);

export const isAnsweringOffer = () => !!active?.offering;

const candidateUfrag = (candidate: any): string | undefined =>
  candidate?.usernameFragment ||
  /(?:^|\s)ufrag\s+(\S+)/.exec(String(candidate?.candidate ?? ''))?.[1];

const belongsTo = (candidate: any, sdp: string | undefined) => {
  const ufrag = candidateUfrag(candidate);
  return !ufrag || !sdp || sdp.split(/\r?\n/).includes(`a=ice-ufrag:${ufrag}`);
};

export const restoreCallAudio = () => {
  const {roomId, isMuted, isSpeakerOn} = store.getState().call;
  if (!roomId) {
    return;
  }
  try {
    startCallAudio(roomId);
  } catch (error) {
    console.warn('[CallRecovery] Audio routing failed', error);
  }
  webrtcService.restoreAudioSettings(isMuted, isSpeakerOn);
};

const syncMediaState = (session: Renegotiation) => {
  if (!isCurrent(session)) {
    return;
  }
  const {callState} = store.getState().call;
  const status = webrtcService.getConnectionStatus();
  if (webrtcService.isMediaConnected()) {
    if (callState !== 'connected') {
      store.dispatch(setError(null));
      store.dispatch(setCallState('connected'));
    }
  } else if (callState === 'connected') {
    const lost = [status?.connectionState, status?.iceConnectionState];
    if (!status || lost.includes('failed') || lost.includes('closed')) {
      store.dispatch(setCallState('connecting'));
    }
  }
  session.onMediaChange?.();
};

export const ensureRecoveryPeer = () => {
  const session = active;
  if (!session || !isCurrent(session)) {
    return null;
  }
  return webrtcService.createPeerConnection(
    (candidate: any) => {
      if (!isCurrent(session)) {
        return;
      }
      callSocketEmitters
        .sendIceCandidate(session.roomId, {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
        })
        .catch(error => console.warn('[CallRecovery] ICE send failed', error));
    },
    (event: any) => {
      if (!isCurrent(session)) {
        return;
      }
      event?.streams?.[0]?.getAudioTracks?.().forEach((track: any) => {
        track.enabled = true;
      });
      // ontrack fires when the offer is applied; audio needs a live transport.
      syncMediaState(session);
    },
    () => syncMediaState(session),
  );
};

export const beginRenegotiation = (
  roomId: string,
  sessionId: string,
  onMediaChange?: () => void,
) => {
  if (active?.roomId === roomId && active.sessionId === sessionId) {
    active.onMediaChange = onMediaChange;
    return;
  }
  const answered = new Set<string>();
  const previous = (webrtcService.getPeerConnection() as any)?.remoteDescription
    ?.sdp;
  if (previous) {
    answered.add(previous);
  }
  active = {
    roomId,
    sessionId,
    answered,
    offering: null,
    pendingOffer: null,
    onMediaChange,
  };
};

export const endRenegotiation = () => {
  active = null;
};

export const handleRecoveryCandidate = async (candidate: any) => {
  const session = active;
  if (!session) {
    return;
  }
  const remoteSdp: string | undefined = (
    webrtcService.getPeerConnection() as any
  )?.remoteDescription?.sdp;
  if (session.offering || !remoteSdp) {
    webrtcService.queueIceCandidate(candidate);
    return;
  }
  if (belongsTo(candidate, remoteSdp)) {
    await webrtcService.addIceCandidate(candidate);
    return;
  }
  // Candidates for an offer that has not arrived yet wait for that offer.
  const stale = Array.from(session.answered).some(sdp =>
    belongsTo(candidate, sdp),
  );
  if (!stale) {
    webrtcService.queueIceCandidate(candidate);
  }
};

const flushCandidates = async (sdp: string) => {
  for (const candidate of webrtcService.takeQueuedIceCandidates()) {
    if (belongsTo(candidate, sdp)) {
      await webrtcService.addIceCandidate(candidate);
    }
  }
};

export const answerRecoveryOffer = async (offer: {
  type: string;
  sdp: string;
}): Promise<void> => {
  const session = active;
  if (!session || !isCurrent(session) || !offer?.sdp) {
    return;
  }
  if (offer.sdp === session.offering || session.answered.has(offer.sdp)) {
    return;
  }
  if (session.offering) {
    session.pendingOffer = offer;
    return;
  }
  session.offering = offer.sdp;
  webrtcService.setNegotiation(true);

  try {
    await webrtcService.getLocalStream();
    if (!isCurrent(session)) {
      return;
    }
    if (webrtcService.isRemoteDescriptionReady()) {
      webrtcService.releasePeerConnection();
    }
    store.dispatch(setError(null));
    store.dispatch(setCallState('connecting'));
    restoreCallAudio();

    const pc = ensureRecoveryPeer();
    await webrtcService.setRemoteDescription(offer);
    if (!isCurrent(session)) {
      return;
    }
    await flushCandidates(offer.sdp);
    const answer = await webrtcService.createAnswer();
    if (!isCurrent(session) || pc !== webrtcService.getPeerConnection()) {
      return;
    }
    await callSocketEmitters.sendAnswer(session.roomId, answer);
    session.answered.add(offer.sdp);
    await flushCandidates(offer.sdp);
  } catch (error) {
    console.warn('[CallRecovery] Negotiation failed', error);
    if (isCurrent(session)) {
      webrtcService.releasePeerConnection();
      store.dispatch(setError(CALL_NEGOTIATION_ERROR));
    }
  } finally {
    session.offering = null;
    webrtcService.setNegotiation(false);
    const {callState} = store.getState().call;
    if (callState === 'idle' || callState === 'ended') {
      // The call ended while the microphone was still being opened.
      webrtcService.cleanup('recovery_ended', true);
    }
    const next = session.pendingOffer;
    session.pendingOffer = null;
    if (isCurrent(session)) {
      if (next) {
        await answerRecoveryOffer(next);
      } else {
        syncMediaState(session);
      }
    }
  }
};
