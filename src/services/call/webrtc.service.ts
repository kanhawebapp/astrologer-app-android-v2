import {
  RTCPeerConnection,
  RTCIceCandidate,
  RTCSessionDescription,
  MediaStream,
  mediaDevices,
} from 'react-native-webrtc';
import InCallManager from 'react-native-incall-manager';
import {Platform} from 'react-native';

const DEBUG_PREFIX = '[WebRTCService]';
const TURN_HOST = '161.248.37.244';
const TURN_PORT = 3478;

// Retain existing staging credentials / configuration. For production,
// provision time-limited TURN credentials through your authenticated API.
const TURN_USERNAME = 'dhwaniastro';
const TURN_CREDENTIAL = '123456';

const ICE_SERVERS = [
  {urls: `stun:${TURN_HOST}:${TURN_PORT}`},
  {
    urls: [
      `turn:${TURN_HOST}:${TURN_PORT}?transport=udp`,
      `turn:${TURN_HOST}:${TURN_PORT}?transport=tcp`,
    ],
    username: TURN_USERNAME,
    credential: TURN_CREDENTIAL,
  },
];

export const iceConfig: any = {
  iceServers: ICE_SERVERS,
  // Avoid pre-allocating large numbers of candidates on every fresh peer.
  iceCandidatePoolSize: 0,
};

type Description = {type: string; sdp: string};
type PeerCallbacks = {
  onIceCandidate?: (candidate: any, negotiationId?: string) => void;
  onRemoteTrack?: (event: any) => void;
  onStateChange?: () => void;
};
type IncomingOfferOptions = PeerCallbacks & {negotiationId?: string};
type AnswerResult = {answer: Description; negotiationId?: string};

type QueuedCandidate = {
  candidate: any;
  negotiationId?: string;
};

const MAX_QUEUED_CANDIDATES = 128;
const MAX_RETIRED_IDS = 32;

function candidateUfrag(candidate: any): string | undefined {
  return (
    candidate?.usernameFragment ||
    candidate?.candidate?.match(/(?:^|\s)ufrag\s+(\S+)/)?.[1]
  );
}

function matchesUfrag(candidate: any, sdp?: string): boolean {
  const ufrag = candidateUfrag(candidate);
  if (!ufrag || !sdp) {
    return true; // Some older ICE implementations do not expose ufrag.
  }
  const remoteUfrags = Array.from(
    sdp.matchAll(/^a=ice-ufrag:([^\r\n]+)/gm),
    match => match[1].trim(),
  );
  return remoteUfrags.length === 0 || remoteUfrags.includes(ufrag);
}

function isLiveAudio(stream: MediaStream | null): boolean {
  return !!stream?.getAudioTracks().some(track => track.readyState === 'live');
}

class WebRTCService {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private queuedIceCandidates: QueuedCandidate[] = [];
  private pendingLocalStreamPromise: Promise<MediaStream> | null = null;

  private negotiationInProgress = false;
  private offerInProgressGeneration: number | null = null;
  private pendingCleanup: {
    peer: RTCPeerConnection | null;
    generation: number;
  } | null = null;

  private generation = 0;
  private micGeneration = 0;
  private currentNegotiationId: string | undefined;
  private retiredNegotiationIds = new Set<string>();
  private callbacks: PeerCallbacks = {};
  private attachedTracks = new Set<string>();

  private activeOffer: {
    id: string | undefined;
    sdp: string;
    promise: Promise<AnswerResult>;
  } | null = null;

  private audioConstraints: any = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  };

  private _speakerOn = false;
  private muted = false;

  async getLocalStream(): Promise<MediaStream> {
    if (isLiveAudio(this.localStream)) {
      console.log(DEBUG_PREFIX, 'Reusing microphone');
      return this.localStream!;
    }
    if (this.pendingLocalStreamPromise) {
      return this.pendingLocalStreamPromise;
    }

    const micGeneration = this.micGeneration;
    const promise = (async () => {
      const stream = await mediaDevices.getUserMedia(this.audioConstraints);

      // A getUserMedia promise may resolve after final hangup.
      if (micGeneration !== this.micGeneration) {
        stream.getTracks().forEach(track => track.stop());
        throw new Error('Microphone request belongs to an ended call');
      }

      this.localStream?.getTracks().forEach(track => track.stop());
      this.localStream = stream;
      stream.getAudioTracks().forEach(track => {
        track.enabled = !this.muted;
      });

      if (this.pc && !this.isPcClosed(this.pc)) {
        this.attachLocalTracks(this.pc);
      }
      return stream;
    })();

    this.pendingLocalStreamPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.pendingLocalStreamPromise === promise) {
        this.pendingLocalStreamPromise = null;
      }
    }
  }

  private isPcClosed(peer: RTCPeerConnection | null = this.pc): boolean {
    return (
      !peer ||
      (peer as any).connectionState === 'closed' ||
      (peer as any).signalingState === 'closed'
    );
  }

  private isCurrent(peer: RTCPeerConnection, generation: number): boolean {
    return (
      this.pc === peer &&
      this.generation === generation &&
      !this.isPcClosed(peer)
    );
  }

  private assertCurrent(peer: RTCPeerConnection, generation: number): void {
    if (!this.isCurrent(peer, generation)) {
      throw new Error('WebRTC negotiation superseded by a newer offer');
    }
  }

  private attachLocalTracks(peer: RTCPeerConnection): void {
    if (!this.localStream || this.isPcClosed(peer)) {
      return;
    }
    this.localStream.getAudioTracks().forEach(track => {
      if (track.readyState !== 'live' || this.attachedTracks.has(track.id)) {
        return;
      }
      peer.addTrack(track, this.localStream!);
      this.attachedTracks.add(track.id);
    });
  }

  private retireNegotiation(id: string | undefined): void {
    if (!id) {
      return;
    }
    this.retiredNegotiationIds.add(id);
    if (this.retiredNegotiationIds.size > MAX_RETIRED_IDS) {
      const oldest = this.retiredNegotiationIds.values().next().value;
      if (oldest) {
        this.retiredNegotiationIds.delete(oldest);
      }
    }
  }

  private closePeerOnly(): void {
    const peer = this.pc as any;
    this.pc = null;
    this.remoteStream = null;
    this.attachedTracks.clear();
    if (!peer) {
      return;
    }
    peer.onicecandidate = null;
    peer.ontrack = null;
    peer.onconnectionstatechange = null;
    peer.oniceconnectionstatechange = null;
    peer.onicegatheringstatechange = null;
    peer.onsignalingstatechange = null;
    try {
      peer.close();
    } catch (error) {
      console.warn(DEBUG_PREFIX, 'Peer close failed', error);
    }
  }

  // Legacy interface retained. For incoming offers/rejoins, use
  // acceptIncomingOffer() below instead of reusing a previous peer.
  createPeerConnection(
    onIceCandidate?: (candidate: any) => void,
    onRemoteTrack?: (event: any) => void,
    onStateChange?: () => void,
    forceNew = false,
  ): RTCPeerConnection {
    this.callbacks = {onIceCandidate, onRemoteTrack, onStateChange};

    if (
      this.pc &&
      !forceNew &&
      !this.isPcClosed(this.pc) &&
      (this.pc as any).connectionState !== 'failed' &&
      (this.pc as any).iceConnectionState !== 'failed'
    ) {
      return this.pc;
    }

    if (this.pc) {
      this.releasePeerConnection();
    }
    return this.createFreshPeer(this.generation);
  }

  private createFreshPeer(generation: number): RTCPeerConnection {
    const peer = new RTCPeerConnection(iceConfig);
    this.pc = peer;
    this.attachedTracks.clear();

    try {
      this.attachLocalTracks(peer);

      (peer as any).onicecandidate = (event: any) => {
        if (!this.isCurrent(peer, generation) || !event.candidate) {
          return;
        }
        const candidate =
          typeof event.candidate.toJSON === 'function'
            ? event.candidate.toJSON()
            : event.candidate;

        console.log(DEBUG_PREFIX, 'LOCAL ICE', {
          negotiationId: this.currentNegotiationId,
          type: candidate.type,
        });
        this.callbacks.onIceCandidate?.(candidate, this.currentNegotiationId);
      };

      (peer as any).ontrack = (event: any) => {
        if (
          !this.isCurrent(peer, generation) ||
          event.track?.kind !== 'audio'
        ) {
          return;
        }
        // Native WebRTC can deliver a track without a stream.
        const stream = event.streams?.[0] || new MediaStream([event.track]);
        this.remoteStream = stream;
        stream.getAudioTracks().forEach(track => {
          track.enabled = true;
        });
        console.log(
          DEBUG_PREFIX,
          'REMOTE AUDIO TRACK',
          this.currentNegotiationId,
        );
        this.callbacks.onRemoteTrack?.({
          ...event,
          track: event.track,
          streams: [stream],
        });
      };

      (peer as any).onconnectionstatechange = () => {
        if (!this.isCurrent(peer, generation)) {
          return;
        }
        console.log(DEBUG_PREFIX, 'PEER STATE', {
          negotiationId: this.currentNegotiationId,
          state: peer.connectionState,
        });
        this.callbacks.onStateChange?.();
      };

      (peer as any).oniceconnectionstatechange = () => {
        if (!this.isCurrent(peer, generation)) {
          return;
        }
        console.log(DEBUG_PREFIX, 'ICE STATE', {
          negotiationId: this.currentNegotiationId,
          state: peer.iceConnectionState,
        });
        this.callbacks.onStateChange?.();
      };
      (peer as any).onicegatheringstatechange = () => {
        if (this.isCurrent(peer, generation)) {
          console.log(DEBUG_PREFIX, 'ICE GATHERING', peer.iceGatheringState);
        }
      };
      (peer as any).onsignalingstatechange = () => {
        if (this.isCurrent(peer, generation)) {
          console.log(DEBUG_PREFIX, 'SIGNALING', (peer as any).signalingState);
        }
      };

      return peer;
    } catch (error) {
      if (this.pc === peer) {
        this.closePeerOnly();
      }
      throw error;
    }
  }

  /**
   * Call this from the socket "offer" listener on both the FIRST offer and
   * every genuine rejoin offer. It intentionally replaces the old native
   * peer for a new SDP / negotiationId, while retaining the microphone.
   * Repeated copies of a single offer share the same answer promise.
   */
  acceptIncomingOffer(
    offer: Description,
    options: IncomingOfferOptions = {},
  ): Promise<AnswerResult> {
    if (offer?.type !== 'offer' || !offer.sdp) {
      return Promise.reject(new Error('Missing or invalid SDP offer'));
    }

    const id = options.negotiationId;
    const existing = this.activeOffer;
    if (existing && existing.id === id && existing.sdp === offer.sdp) {
      // Update callbacks if the screen/socket reattached.
      this.callbacks = options;
      return existing.promise;
    }
    if (id && existing?.id === id && existing.sdp !== offer.sdp) {
      return Promise.reject(new Error('Different offers reused negotiationId'));
    }
    if (id && this.retiredNegotiationIds.has(id)) {
      return Promise.reject(new Error('Stale offer negotiationId'));
    }

    if (this.currentNegotiationId !== id) {
      this.retireNegotiation(this.currentNegotiationId);
    }
    this.generation += 1;
    const generation = this.generation;
    this.pendingCleanup = null; // Old-peer cleanup must not affect new peer.
    this.activeOffer = null;
    this.closePeerOnly();
    this.currentNegotiationId = id;
    this.offerInProgressGeneration = generation;
    this.callbacks = options;
    // Remove old tagged candidates, retain compatible pre-offer candidates.
    this.queuedIceCandidates = this.queuedIceCandidates.filter(entry =>
      entry.negotiationId
        ? !this.retiredNegotiationIds.has(entry.negotiationId)
        : matchesUfrag(entry.candidate, offer.sdp),
    );

    console.log(DEBUG_PREFIX, 'NEW OFFER', {negotiationId: id, generation});

    const promise = (async (): Promise<AnswerResult> => {
      await this.getLocalStream();
      if (this.generation !== generation) {
        throw new Error('Offer superseded before creating peer');
      }

      const peer = this.createFreshPeer(generation);
      await peer.setRemoteDescription(new RTCSessionDescription(offer as any));
      this.assertCurrent(peer, generation);

      await this.processQueuedIceCandidates();
      this.assertCurrent(peer, generation);

      const answer = await peer.createAnswer();
      this.assertCurrent(peer, generation);
      await peer.setLocalDescription(answer);
      this.assertCurrent(peer, generation);

      const localDescription = (peer as any).localDescription || answer;
      console.log(DEBUG_PREFIX, 'ANSWER READY', {negotiationId: id});
      return {
        answer: {type: localDescription.type, sdp: localDescription.sdp},
        negotiationId: id,
      };
    })()
      .catch(error => {
        // A failed old negotiation must never close a newer peer.
        if (this.generation === generation) {
          this.activeOffer = null;
          this.closePeerOnly();
        }
        console.warn(DEBUG_PREFIX, 'OFFER FAILED', {negotiationId: id, error});
        throw error;
      })
      .finally(() => {
        if (this.offerInProgressGeneration === generation) {
          this.offerInProgressGeneration = null;
        }
      });

    this.activeOffer = {id, sdp: offer.sdp, promise};
    return promise;
  }

  // Legacy individual SDP methods retained for other call paths.
  async setRemoteDescription(description: any): Promise<void> {
    const peer = this.pc;
    const generation = this.generation;
    if (!peer || this.isPcClosed(peer)) {
      throw new Error('PeerConnection not created or already closed');
    }
    await peer.setRemoteDescription(new RTCSessionDescription(description));
    this.assertCurrent(peer, generation);
  }

  async createAnswer(): Promise<Description> {
    const peer = this.pc;
    const generation = this.generation;
    if (!peer || this.isPcClosed(peer)) {
      throw new Error('PeerConnection not created or already closed');
    }
    const answer = await peer.createAnswer();
    this.assertCurrent(peer, generation);
    await peer.setLocalDescription(answer);
    this.assertCurrent(peer, generation);
    const localDescription = (peer as any).localDescription || answer;
    return {type: localDescription.type, sdp: localDescription.sdp};
  }

  async setLocalDescription(description: any): Promise<void> {
    const peer = this.pc;
    const generation = this.generation;
    if (!peer || this.isPcClosed(peer)) {
      throw new Error('PeerConnection not created or already closed');
    }
    await peer.setLocalDescription(new RTCSessionDescription(description));
    this.assertCurrent(peer, generation);
  }

  queueIceCandidate(candidate: any, negotiationId?: string): void {
    if (
      !candidate ||
      (negotiationId && this.retiredNegotiationIds.has(negotiationId))
    ) {
      return;
    }
    if (this.queuedIceCandidates.length >= MAX_QUEUED_CANDIDATES) {
      this.queuedIceCandidates.shift();
    }
    this.queuedIceCandidates.push({candidate, negotiationId});
  }

  private takeCurrentCandidates(): QueuedCandidate[] {
    const ready: QueuedCandidate[] = [];
    const remaining: QueuedCandidate[] = [];
    for (const entry of this.queuedIceCandidates) {
      if (
        entry.negotiationId &&
        this.retiredNegotiationIds.has(entry.negotiationId)
      ) {
        continue;
      }
      if (
        !entry.negotiationId ||
        entry.negotiationId === this.currentNegotiationId
      ) {
        ready.push(entry);
      } else {
        remaining.push(entry);
      }
    }
    this.queuedIceCandidates = remaining;
    return ready;
  }

  // Retains the existing callers' raw-candidate return shape.
  takeQueuedIceCandidates(): any[] {
    return this.takeCurrentCandidates().map(entry => entry.candidate);
  }

  async addIceCandidate(candidate: any, negotiationId?: string): Promise<void> {
    if (!candidate) {
      return;
    }
    if (negotiationId && this.retiredNegotiationIds.has(negotiationId)) {
      console.log(DEBUG_PREFIX, 'STALE ICE IGNORED', negotiationId);
      return;
    }

    const peer = this.pc;
    const generation = this.generation;
    if (
      !peer ||
      this.isPcClosed(peer) ||
      !(peer as any).remoteDescription ||
      (negotiationId && negotiationId !== this.currentNegotiationId)
    ) {
      this.queueIceCandidate(candidate, negotiationId);
      return;
    }

    if (!matchesUfrag(candidate, (peer as any).remoteDescription?.sdp)) {
      // A tagged stale candidate is discarded. An untagged candidate may
      // have arrived just before a new legacy offer, so hold it until SDP.
      if (!negotiationId) {
        this.queueIceCandidate(candidate);
      }
      return;
    }

    try {
      await peer.addIceCandidate(new RTCIceCandidate(candidate));
      if (this.isCurrent(peer, generation)) {
        console.log(
          DEBUG_PREFIX,
          'REMOTE ICE ADDED',
          this.currentNegotiationId,
        );
      }
    } catch (error) {
      if (this.isCurrent(peer, generation)) {
        console.warn(DEBUG_PREFIX, 'REMOTE ICE FAILED', error);
      }
    }
  }

  async processQueuedIceCandidates(): Promise<void> {
    const peer = this.pc;
    const generation = this.generation;
    if (!peer || this.isPcClosed(peer) || !(peer as any).remoteDescription) {
      return;
    }

    for (const entry of this.takeCurrentCandidates()) {
      if (!this.isCurrent(peer, generation)) {
        return;
      }
      if (!matchesUfrag(entry.candidate, (peer as any).remoteDescription.sdp)) {
        continue;
      }
      try {
        await peer.addIceCandidate(new RTCIceCandidate(entry.candidate));
      } catch (error) {
        if (this.isCurrent(peer, generation)) {
          console.warn(DEBUG_PREFIX, 'QUEUED ICE FAILED', error);
        }
      }
    }
  }

  getNegotiationId(): string | undefined {
    return this.currentNegotiationId;
  }

  setNegotiation(inProgress: boolean): void {
    this.negotiationInProgress = inProgress;
    if (!inProgress && this.pendingCleanup) {
      const pending = this.pendingCleanup;
      this.pendingCleanup = null;
      // Only the same peer/generation may be affected by deferred cleanup.
      if (pending.peer === this.pc && pending.generation === this.generation) {
        void this.cleanup('deferred_after_negotiation', true);
      }
    }
  }

  isNegotiating(): boolean {
    return (
      this.negotiationInProgress || this.offerInProgressGeneration !== null
    );
  }

  hasLivePeerConnection(): boolean {
    return (
      !!this.pc &&
      !this.isPcClosed(this.pc) &&
      (this.pc as any).connectionState !== 'failed' &&
      (this.pc as any).iceConnectionState !== 'failed'
    );
  }

  isMediaConnected(): boolean {
    const status = this.getConnectionStatus();
    if (!status) {
      return false;
    }
    const {connectionState, iceConnectionState} = status;
    if (
      ['failed', 'closed', 'disconnected'].includes(connectionState) ||
      ['failed', 'closed', 'disconnected'].includes(iceConnectionState)
    ) {
      return false;
    }
    // Retain the existing compatibility check for native WebRTC versions.
    // This is connection status, not proof of RTP arriving.
    return (
      connectionState === 'connected' ||
      ['connected', 'completed'].includes(iceConnectionState)
    );
  }

  /** For background/foreground recovery only; never stops the microphone. */
  releasePeerConnection(): void {
    this.retireNegotiation(this.currentNegotiationId);
    this.currentNegotiationId = undefined;
    this.generation += 1;
    this.activeOffer = null;
    this.offerInProgressGeneration = null;
    this.pendingCleanup = null;
    this.closePeerOnly();
    this.queuedIceCandidates = this.queuedIceCandidates.filter(
      entry =>
        !entry.negotiationId ||
        !this.retiredNegotiationIds.has(entry.negotiationId),
    );
  }

  isRemoteDescriptionReady(): boolean {
    return !!(this.pc as any)?.remoteDescription;
  }

  getLocalStreamValue(): MediaStream | null {
    return this.localStream;
  }

  getRemoteStream(): MediaStream | null {
    return this.remoteStream;
  }

  getPeerConnection(): RTCPeerConnection | null {
    return this.pc;
  }

  getConnectionStatus(): {
    connectionState: string;
    iceConnectionState: string;
    signalingState: string;
  } | null {
    const peer = this.pc as any;
    if (!peer) {
      return null;
    }
    return {
      connectionState: peer.connectionState,
      iceConnectionState: peer.iceConnectionState,
      signalingState: peer.signalingState,
    };
  }

  /**
   * FINAL call cleanup only. Do not call cleanup from AppState changes or
   * WebRTC disconnected/failed events; those are recovery paths.
   * For real hangup use cleanup('call_ended', true).
   */
  async cleanup(source?: string, force = false): Promise<void> {
    if (!force && this.negotiationInProgress) {
      this.pendingCleanup = {peer: this.pc, generation: this.generation};
      return;
    }

    console.log(DEBUG_PREFIX, 'FINAL CLEANUP', {source, force});
    this.negotiationInProgress = false;
    this.pendingCleanup = null;
    this.releasePeerConnection();
    this.micGeneration += 1;
    this.pendingLocalStreamPromise = null;
    this.localStream?.getTracks().forEach(track => track.stop());
    this.localStream = null;
    this.remoteStream = null;
    this.queuedIceCandidates = [];
    this.retiredNegotiationIds.clear();
    this.callbacks = {};
    this.muted = false;
    this._speakerOn = false;
  }

  async toggleMute(): Promise<boolean> {
    this.muted = !this.muted;
    this.localStream?.getAudioTracks().forEach(track => {
      track.enabled = !this.muted;
    });
    return this.muted;
  }

  // The original method's enabled argument means microphone enabled,
  // not muted. Preserve that contract.
  setMute(enabled: boolean): boolean {
    this.muted = !enabled;
    this.localStream?.getAudioTracks().forEach(track => {
      track.enabled = enabled;
    });
    return !!this.localStream?.getAudioTracks().length;
  }

  async toggleAudioRoute(): Promise<boolean> {
    try {
      if (Platform.OS !== 'android') {
        return false;
      }
      const next = !this._speakerOn;
      InCallManager.setForceSpeakerphoneOn(next);
      this._speakerOn = next;
      return next;
    } catch (error) {
      console.warn(DEBUG_PREFIX, 'Audio route failed', error);
      return false;
    }
  }

  restoreAudioSettings(muted: boolean, speakerOn: boolean): void {
    this.muted = muted;
    this.localStream?.getAudioTracks().forEach(track => {
      track.enabled = !muted;
    });
    this.remoteStream?.getAudioTracks().forEach(track => {
      track.enabled = true;
    });

    if (Platform.OS === 'android') {
      InCallManager.setForceSpeakerphoneOn(speakerOn);
      this._speakerOn = speakerOn;
    } else {
      this._speakerOn = false;
    }
  }

  async isSpeakerOn(): Promise<boolean> {
    return this._speakerOn;
  }
}

export const webrtcService = new WebRTCService();
