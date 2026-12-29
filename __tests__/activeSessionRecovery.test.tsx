/**
 * @jest-environment-options {"customExportConditions":["node","node-addons"]}
 */
import React from 'react';
import renderer, {act} from 'react-test-renderer';
import {Provider} from 'react-redux';
import {AppState, Platform} from 'react-native';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import {store} from '../src/store';
import {graphqlRequest} from '../src/services/graphqlClient';
import {
  classifyActiveSession,
  getActiveChatByAstrologerId,
  getActiveSessionByAstrologerId,
} from '../src/features/chat/data/chatRepository';
import {webrtcService} from '../src/services/call/webrtc.service';
import {
  mountActiveSessionRecovery,
  recoverActiveSession,
  startActiveSessionRecovery,
  waitForStartupRecovery,
} from '../src/services/recovery/activeSessionRecovery';
import {
  REJOIN_RETRY_MS,
  MAX_REJOIN_ATTEMPTS,
  CALL_MIC_ERROR,
} from '../src/features/call/data/callRecovery';
import {CALL_NEGOTIATION_ERROR} from '../src/features/call/data/callRenegotiation';
import {callSocketEmitters} from '../src/features/call/data/callSocketEmitters';
import {
  resetCall,
  setCallState,
  setCallTime,
  setRoomId,
} from '../src/store/slices/callSlice';
import {
  addMessage,
  clearAllChatData,
  endChatSession,
  mergeRoomMessages,
} from '../src/store/slices/chatSlice';
import {useActiveSessionRecovery} from '../src/hooks/useActiveSessionRecovery';
import {useChatTimer} from '../src/features/chat/presentation/hooks/useChatTimer';
import {SplashScreen} from '../src/screens/Splash/SplashScreen';
import {MainNavigator} from '../src/navigation/MainNavigator';
import {CallScreen} from '../src/features/call/presentation/screens/CallScreen';

jest.mock('../src/store', () => {
  const {configureStore} = require('@reduxjs/toolkit');
  return {
    store: configureStore({
      reducer: {
        auth: (
          state = {
            token: 'token',
            isAuthenticated: true,
            user: {id: 'a', name: 'Astro'},
          },
        ) => state,
        chat: require('../src/store/slices/chatSlice').default,
        call: require('../src/store/slices/callSlice').default,
      },
      middleware: (get: any) =>
        get({serializableCheck: false, immutableCheck: false}),
    }),
  };
});
jest.mock('../src/services/graphqlClient', () => ({graphqlRequest: jest.fn()}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {getItem: () => Promise.resolve('1')},
}));

const mockRtc: any = {peers: [], getUserMedia: jest.fn()};
jest.mock('react-native-webrtc', () => {
  class RTCPeerConnection {
    connectionState = 'new';
    iceConnectionState = 'new';
    signalingState = 'stable';
    remoteDescription: any = null;
    tracks: any[] = [];
    candidates: any[] = [];
    constructor() {
      mockRtc.peers.push(this);
    }
    addTrack(track: any) {
      this.tracks.push(track);
    }
    async setRemoteDescription(d: any) {
      this.remoteDescription = d;
      const track = {enabled: false};
      (this as any).ontrack?.({
        streams: [{getAudioTracks: () => [track], toURL: () => 's'}],
      });
    }
    async createAnswer() {
      return {type: 'answer', sdp: 'answer:' + this.remoteDescription.sdp};
    }
    async setLocalDescription() {}
    async addIceCandidate(c: any) {
      this.candidates.push(c.candidate);
    }
    close() {
      this.connectionState = 'closed';
      this.signalingState = 'closed';
    }
  }
  class Desc {
    constructor(d: any) {
      Object.assign(this, d);
    }
  }
  return {
    RTCPeerConnection,
    RTCIceCandidate: Desc,
    RTCSessionDescription: Desc,
    RTCView: () => null,
    mediaDevices: {getUserMedia: (...a: any[]) => mockRtc.getUserMedia(...a)},
  };
});
jest.mock('react-native-incall-manager', () => ({
  __esModule: true,
  default: {
    start: jest.fn(),
    stop: jest.fn(),
    setKeepScreenOn: jest.fn(),
    setForceSpeakerphoneOn: jest.fn(),
  },
}));
const inCall: any = require('react-native-incall-manager').default;
jest.mock('../src/services/call/ringtoneManager', () => ({
  ringtoneManager: {startRingtone: jest.fn(), stopRingtone: jest.fn()},
}));

const mockNet: any = {};
jest.mock('../src/services/socket/socketClient', () => ({
  socketClient: {
    getSocket: async () => mockNet.socket,
    getExistingSocket: () => mockNet.socket,
    isConnected: () => mockNet.socket.connected,
  },
}));
jest.mock('../src/services/socket/socketManager', () => ({
  socketManager: {
    isConnected: () => mockNet.socket.connected,
    emit: async (event: string, data: any) => {
      if (mockNet.socket.connected) {
        mockNet.sent.push({event, data});
      }
    },
    reconnect: (...a: any[]) => mockNet.reconnect(...a),
    waitUntilConnected: () =>
      mockNet.socket.connected
        ? Promise.resolve()
        : new Promise(resolve => mockNet.waiters.push(resolve)),
    waitForRegister: async () => {},
    onConnectionChange: (cb: any) => {
      mockNet.listeners.add(cb);
      return () => mockNet.listeners.delete(cb);
    },
  },
}));

const mockNav: any = {};
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => mockNav.navigation,
  useRoute: () => ({params: {roomId: 'call-room', callerName: 'Ada'}}),
  createNavigationContainerRef: () => ({
    isReady: () => true,
    getRootState: () => mockNav.navigation.getState(),
    navigate: (...a: any[]) => mockNav.navigation.navigate(...a),
  }),
}));

const mockTheme = {theme: {colors: {}}};
jest.mock('../src/hooks/useTheme', () => ({useTheme: () => mockTheme}));
jest.mock('../src/hooks/useAuth', () => ({
  useAuth: () => ({restore: mockNav.restore, isAuthenticated: true}),
}));
jest.mock('../src/screens/Splash/hooks/useSplash', () => ({
  useSplash: (done: any) => {
    mockNav.finishSplash = done;
    return {currentPage: 0, animations: {containerOpacity: 1}};
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({top: 0, bottom: 0}),
}));
jest.mock('react-native-vector-icons/MaterialIcons', () => () => null);
jest.mock('react-native-vector-icons/MaterialCommunityIcons', () => () => null);
jest.mock('../src/screens/Splash/components/BrandingScreen', () => ({
  BrandingScreen: () => null,
}));
jest.mock('../src/screens/Splash/components/WelcomeScreen', () => ({
  WelcomeScreen: () => null,
}));
jest.mock('../src/screens/Splash/components/PageIndicator', () => ({
  PageIndicator: () => null,
}));
jest.mock('../src/components/common/AppText', () => ({}));
jest.mock('../src/components/common/FloatingChatBubble', () => ({
  FloatingChatBubble: () => null,
}));
jest.mock(
  '../src/features/home/presentation/screens/HomeDashboardScreen',
  () => ({}),
);
jest.mock(
  '../src/features/sessions/presentation/screens/SessionsScreen',
  () => ({}),
);
jest.mock(
  '../src/features/availability/presentation/screens/AvailabilityScreen',
  () => ({}),
);
jest.mock(
  '../src/features/wallet/presentation/screens/WalletScreen',
  () => ({}),
);
jest.mock(
  '../src/features/account/presentation/screens/AccountScreen',
  () => ({}),
);
jest.mock('@react-navigation/bottom-tabs', () => ({
  createBottomTabNavigator: () => ({Navigator: () => null, Screen: () => null}),
}));

const socketHandlers = new Map<string, Set<any>>();
const socket: any = {
  id: 'sock-1',
  connected: true,
  onAny: () => {},
  on: (e: string, h: any) => {
    if (!socketHandlers.has(e)) {
      socketHandlers.set(e, new Set());
    }
    socketHandlers.get(e)!.add(h);
  },
  off: (e: string, h?: any) =>
    h ? socketHandlers.get(e)?.delete(h) : socketHandlers.delete(e),
};
mockNet.socket = socket;
mockNet.listeners = new Set();
mockNav.restore = () => Promise.resolve();

const base = {
  sessionId: '41d81b78-a38e-4c19-aa74-a2874994e146',
  userId: 'u',
  astrologerId: 'a',
  intakeId: 'intake',
  userName: 'Ada',
  dob: '1990-01-01',
  birthTime: null,
  gender: 'F',
  occupation: null,
  birthPlace: 'Pune',
  latitude: null,
  longitude: null,
  startTime: 1766980000000,
  endTime: null,
  appliedOffer: null,
  ratePerMin: 10,
  totalSeconds: 900,
  elapsedSeconds: 420,
  remainingSeconds: 480,
  remainingMinutes: 8,
  isExpired: false,
};
const callData = {
  ...base,
  type: 'CALL',
  roomId: 'call-room',
  callId: 'call-1',
  chatTime: null,
  callTime: 15,
};
const chatData = {
  ...base,
  type: 'CHAT',
  roomId: 'chat-room',
  callId: null,
  chatTime: 15,
  callTime: null,
};

let server: any;
const respond = (data: any) => ({
  getActiveChatByAstrologerId: {success: true, message: 'ok', data},
});
const fetchMock = jest.mocked(graphqlRequest);

let mic: any;
let unmount: (() => void) | undefined;
let trees: renderer.ReactTestRenderer[] = [];
let appStateListeners: Set<any>;

const flush = async (ms = 0) => {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
};
const receive = async (event: string, data: any) => {
  await act(async () => {
    await Promise.all(
      Array.from(socketHandlers.get(event) ?? []).map(h => h(data)),
    );
  });
};
const offer = (gen: string) => ({
  room_id: 'call-room',
  offer: {type: 'offer', sdp: `v=0\r\na=ice-ufrag:${gen}\r\n`},
});
const ice = (gen: string) => ({
  room_id: 'call-room',
  candidate: {
    candidate: `candidate:1 1 udp 1 1.1.1.1 9 typ host ufrag ${gen}`,
    sdpMid: '0',
    sdpMLineIndex: 0,
  },
});
const events = (name?: string) =>
  mockNet.sent.filter((m: any) => !name || m.event === name);
const peer = () => mockRtc.peers[mockRtc.peers.length - 1];
const connectMedia = () => {
  act(() => {
    peer().connectionState = 'connected';
    peer().iceConnectionState = 'connected';
    peer().onconnectionstatechange();
  });
};
const dropSocket = () => {
  socket.connected = false;
  socket.id = undefined;
  mockNet.listeners.forEach((l: any) => l(false));
};
const reconnectSocket = (id: string) => {
  socket.connected = true;
  socket.id = id;
  return receive('connect', undefined).then(() => {
    mockNet.listeners.forEach((l: any) => l(true));
    mockNet.waiters.splice(0).forEach((w: any) => w());
  });
};
const negotiate = async (gen = 'one') => {
  await receive('offer', offer(gen));
  connectMedia();
};
const call = () => store.getState().call;
const chat = () => store.getState().chat;

const mount = () => {
  unmount = mountActiveSessionRecovery();
};
const restore = async (data: any = callData) => {
  server = data;
  mount();
  await startActiveSessionRecovery();
  await flush();
};
const render = async (element: React.ReactElement) => {
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<Provider store={store}>{element}</Provider>);
  });
  trees.push(tree);
  await flush();
  return tree;
};
const Hook = ({use}: {use: () => unknown}) => {
  use();
  return null;
};
const foreground = async () => {
  await act(async () => {
    appStateListeners.forEach(l => l('background'));
    appStateListeners.forEach(l => l('active'));
  });
  await flush();
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-29T05:00:00Z'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  Platform.OS = 'android';
  jest.clearAllMocks();
  mockRtc.peers = [];
  mic = {readyState: 'live', enabled: true, stop: jest.fn()};
  mockRtc.getUserMedia.mockImplementation(async () => ({
    getTracks: () => [mic],
    getAudioTracks: () => [mic],
  }));
  Object.assign(mockNet, {
    sent: [],
    waiters: [],
    reconnect: jest.fn(async () => {}),
  });
  socket.connected = true;
  socket.id = 'sock-1';
  mockNav.routes = [{key: 'm', name: 'MainTabs'}];
  mockNav.navigation = {
    getState: () => ({routes: mockNav.routes}),
    navigate: jest.fn((name: string, params: any) => {
      mockNav.routes = [...mockNav.routes, {key: name, name, params}];
    }),
    reset: jest.fn(({routes}: any) => {
      mockNav.routes = routes;
    }),
    replace: jest.fn(),
    goBack: jest.fn(),
    addListener: () => () => {},
  };
  appStateListeners = new Set();
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _: any,
    l: any,
  ) => {
    appStateListeners.add(l);
    return {remove: () => appStateListeners.delete(l)};
  }) as any);
  server = callData;
  fetchMock.mockImplementation(async () => respond(server) as any);
});

afterEach(async () => {
  await act(async () => trees.forEach(t => t.unmount()));
  trees = [];
  unmount?.();
  unmount = undefined;
  store.dispatch(resetCall());
  store.dispatch(clearAllChatData());
  await webrtcService.cleanup('test', true);
  jest.useRealTimers();
});

describe('API classification', () => {
  test('classifies a CALL and keeps its original ids', async () => {
    expect(await getActiveSessionByAstrologerId('token', 'a')).toMatchObject({
      type: 'CALL',
      callId: 'call-1',
      roomId: 'call-room',
      sessionId: base.sessionId,
      userId: 'u',
      astrologerId: 'a',
      callTime: 15,
      remainingTime: 480,
      isExpired: false,
    });
    const {query, token} = fetchMock.mock.calls[0][0] as any;
    expect(token).toBe('token');
    for (const field of ['type', 'callId', 'callTime', 'chatTime']) {
      expect(query).toMatch(new RegExp(`\\s${field}\\s`));
    }
    expect(await getActiveChatByAstrologerId('token', 'a')).toBeNull();
  });

  test('classifies a CHAT with null call fields', async () => {
    server = chatData;
    expect(await getActiveSessionByAstrologerId('token', 'a')).toMatchObject({
      type: 'CHAT',
      roomId: 'chat-room',
      maximumTime: 15,
      restoredTiming: {chatTime: 15, totalSeconds: 900},
    });
  });

  test('handles nullable and invalid fields', async () => {
    const read = (data: any) => {
      server = data;
      return getActiveSessionByAstrologerId('token', 'a');
    };
    expect(await read({...callData, callId: null})).toBeNull();
    expect(await read({...callData, roomId: null})).toBeNull();
    expect(
      await read({...callData, remainingSeconds: null, totalSeconds: null}),
    ).toBeNull();
    expect(await read({...chatData, type: 'VIDEO'})).toBeNull();
    expect(classifyActiveSession({callId: 'x'})).toBeNull();
    expect(
      await read({
        ...callData,
        userName: null,
        callTime: null,
        totalSeconds: null,
      }),
    ).toMatchObject({
      userName: 'User',
      callTime: null,
      remainingTime: 480,
    });
    expect(
      await read({...callData, isExpired: true, remainingSeconds: null}),
    ).toMatchObject({
      isExpired: true,
      remainingTime: 0,
    });
  });
});

describe('CALL recovery', () => {
  test('restores identity, listeners and peer connection after process death', async () => {
    await restore();
    expect(call()).toMatchObject({
      callState: 'connecting',
      callId: 'call-1',
      roomId: 'call-room',
      callerId: 'u',
      participant: {id: 'u', name: 'Ada'},
      syncedSession: {
        sessionId: base.sessionId,
        userId: 'u',
        astrologerId: 'a',
        recovered: true,
      },
    });
    expect(mockRtc.peers).toHaveLength(1);
    expect(events()).toEqual([
      {event: 'join_call', data: {roomId: 'call-room'}},
    ]);
    for (const e of [
      'offer',
      'ice-candidate',
      'call_ended_by_user',
      'call_timeout',
    ]) {
      expect(socketHandlers.get(e)?.size).toBe(1);
    }
  });

  test('reconnects the socket before joining', async () => {
    dropSocket();
    await restore();
    expect(mockNet.reconnect).toHaveBeenCalledWith('token');
    expect(events()).toEqual([]);
    await reconnectSocket('sock-2');
    await flush();
    expect(events('join_call')).toHaveLength(1);
  });

  test('answers a fresh offer once and connects only when media is up', async () => {
    await restore();
    await Promise.all([
      receive('offer', offer('one')),
      receive('offer', offer('one')),
    ]);
    await receive('offer', offer('one'));
    expect(events('answer')).toHaveLength(1);
    expect(events('answer')[0].data.room_id).toBe('call-room');
    expect(call().callState).toBe('connecting');
    connectMedia();
    expect(call().callState).toBe('connected');

    const first = peer();
    await receive('offer', offer('two'));
    expect(first.connectionState).toBe('closed');
    expect(mockRtc.peers).toHaveLength(2);
    expect(peer().tracks).toEqual([mic]);
    expect(mic.stop).not.toHaveBeenCalled();
    expect(call().callState).toBe('connecting');
  });

  test('buffers early ICE and exchanges candidates both ways', async () => {
    await restore();
    await receive('ice-candidate', ice('one'));
    await receive('ice-candidate', ice('old'));
    expect(peer().candidates).toEqual([]);
    await negotiate('one');
    expect(peer().candidates).toEqual([ice('one').candidate.candidate]);

    peer().onicecandidate({candidate: {...ice('mine').candidate, extra: 1}});
    expect(events('ice-candidate')).toEqual([
      {event: 'ice-candidate', data: ice('mine')},
    ]);

    await receive('ice-candidate', ice('two'));
    await receive('offer', offer('two'));
    await receive('ice-candidate', ice('one'));
    expect(peer().candidates).toEqual([ice('two').candidate.candidate]);
  });

  test('restores microphone, remote audio and routing', async () => {
    mic.enabled = false;
    await restore();
    expect(mockRtc.getUserMedia).toHaveBeenCalledTimes(1);
    expect(mic.enabled).toBe(true);
    expect(peer().tracks).toEqual([mic]);
    expect(inCall.start).toHaveBeenCalledWith(
      expect.objectContaining({media: 'audio', auto: true}),
    );
    expect(inCall.setForceSpeakerphoneOn).toHaveBeenCalledWith(false);
    await negotiate();
    expect(webrtcService.getRemoteStream()!.getAudioTracks()[0].enabled).toBe(
      true,
    );
  });

  test('does not join when the microphone is denied', async () => {
    mockRtc.getUserMedia.mockImplementation(async () => {
      throw new Error('denied');
    });
    await restore();
    expect(call().error).toBe(CALL_MIC_ERROR);
    expect(events()).toEqual([]);
  });

  test('reports failure when no usable offer arrives', async () => {
    await restore();
    const tree = await render(<CallScreen />);
    await flush(REJOIN_RETRY_MS * (MAX_REJOIN_ATTEMPTS + 2));
    expect(events('join_call')).toHaveLength(MAX_REJOIN_ATTEMPTS);
    expect(call()).toMatchObject({
      callState: 'connecting',
      error: CALL_NEGOTIATION_ERROR,
    });
    expect(JSON.stringify(tree.toJSON())).toContain('Retry');

    await receive('offer', offer('late'));
    connectMedia();
    expect(call()).toMatchObject({callState: 'connected', error: null});
  });

  test('never accepts the call again', async () => {
    await restore();
    await negotiate();
    await callSocketEmitters.acceptCall('call-room', 'a', 8);
    await receive('incoming_call', {
      room_id: 'call-room',
      receiverId: 'a',
      callTime: 15,
    });
    await recoverActiveSession('foreground');
    expect(events('callAcceptedByAstrologer')).toEqual([]);
    expect(call().callState).toBe('connected');
  });

  test('keeps a healthy call after background and resyncs its timer', async () => {
    server = callData;
    await render(<Hook use={useActiveSessionRecovery} />);
    await negotiate();
    jest.setSystemTime(Date.now() + 60000);
    server = {...callData, remainingSeconds: 400, elapsedSeconds: 500};
    await foreground();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(call()).toMatchObject({
      callState: 'connected',
      callTime: 400,
      callDuration: 500,
    });
    expect(mockRtc.peers).toHaveLength(1);
    expect(events('join_call')).toHaveLength(1);
  });

  test('renegotiates a normally accepted call whose media died in background', async () => {
    server = null;
    await render(<Hook use={useActiveSessionRecovery} />);
    store.dispatch(setRoomId('call-room'));
    store.dispatch(setCallTime(900));
    store.dispatch(setCallState('connecting'));
    await require('../src/features/call/data/callSocketService').callSocketService.setupListeners();
    await receive('offer', offer('one'));
    connectMedia();
    expect(call().callState).toBe('connected');

    const first = peer();
    first.connectionState = 'failed';
    server = callData;
    await foreground();
    expect(events('join_call')).toHaveLength(1);
    await negotiate('two');
    expect(first.connectionState).toBe('closed');
    expect(call()).toMatchObject({
      callState: 'connected',
      callTime: 480,
      syncedSession: {recovered: false},
    });
    expect(events('callAcceptedByAstrologer')).toEqual([]);
  });

  test('rejoins once on a new socket and syncs with the API', async () => {
    await render(<Hook use={useActiveSessionRecovery} />);
    await negotiate();
    dropSocket();
    server = {...callData, remainingSeconds: 300};
    await reconnectSocket('sock-2');
    await flush();
    expect(events('join_call')).toHaveLength(2);
    expect(call()).toMatchObject({callState: 'connected', callTime: 300});
  });

  test('does not interrupt another live call', async () => {
    store.dispatch(setRoomId('other'));
    store.dispatch(setCallState('connected'));
    await restore();
    expect(call().roomId).toBe('other');
    expect(events()).toEqual([]);
  });
});

describe('shared timer', () => {
  test.each([
    ['CALL', callData, () => call().callTime],
    ['CHAT', chatData, () => chat().activeSession?.remainingTime],
  ])('%s counts down from remainingSeconds', async (_name, data, remaining) => {
    await restore(data);
    expect(remaining()).toBe(480);
    await flush(1000);
    expect(remaining()).toBe(479);
    // A suspended JS runtime catches up from the absolute deadline.
    jest.setSystemTime(Date.now() + 59000);
    server = null;
    await flush(1000);
    expect(remaining()).toBe(419);
  });

  test('CHAT timer hook shows the restored countdown and resyncs', async () => {
    let shown = '';
    await restore(chatData);
    await render(<Hook use={() => (shown = useChatTimer().formattedTime)} />);
    expect(shown).toBe('08:00');
    server = {...chatData, remainingSeconds: 120};
    await act(async () => recoverActiveSession('reconnect'));
    expect(shown).toBe('02:00');
  });

  test('a deadline that passed while suspended is confirmed with the server first', async () => {
    await restore(chatData);
    jest.setSystemTime(Date.now() + 600000);
    server = {...chatData, remainingSeconds: 30};
    await flush(1000);
    expect(chat().activeSession?.remainingTime).toBe(30);
  });
});

describe('expired CALL', () => {
  test('is not restored at startup', async () => {
    await restore({...callData, isExpired: true});
    expect(call().callState).toBe('idle');
    expect(events()).toEqual([]);
  });

  test('is cleaned up when the server reports expiry', async () => {
    await restore();
    await negotiate();
    server = {...callData, isExpired: true, remainingSeconds: 0};
    await recoverActiveSession('foreground');
    expect(call()).toMatchObject({callState: 'ended', error: 'Call timed out'});
    expect(webrtcService.getPeerConnection()).toBeNull();
    expect(mic.stop).toHaveBeenCalled();
    expect(inCall.stop).toHaveBeenCalled();
  });

  test('ends when the restored deadline runs out', async () => {
    await restore({...callData, remainingSeconds: 2});
    await negotiate();
    server = null;
    await flush(2000);
    expect(call().callState).toBe('ended');
    expect(webrtcService.getPeerConnection()).toBeNull();
    server = callData;
    await recoverActiveSession('foreground');
    expect(call().callState).toBe('ended');
  });

  test('releases audio when the customer ends a recovered call', async () => {
    await restore();
    await negotiate();
    await receive('call_ended_by_user', {room_id: 'call-room'});
    expect(webrtcService.getPeerConnection()).toBeNull();
  });
});

describe('navigation', () => {
  test.each([
    ['CallScreen', callData],
    ['ChatScreen', chatData],
  ])('Splash waits and opens %s once', async (name, data) => {
    let resolve!: (v: any) => void;
    fetchMock.mockImplementation(() => new Promise(r => (resolve = r)) as any);
    mockNav.routes = [{key: 's', name: 'Splash'}];
    mount();
    await render(<SplashScreen navigation={mockNav.navigation} />);
    await act(async () => {
      mockNav.finishSplash();
    });
    expect(mockNav.navigation.reset).not.toHaveBeenCalled();
    await act(async () => resolve(respond(data)));
    await flush();
    expect(mockNav.routes.map((r: any) => r.name)).toEqual(['MainTabs', name]);
    await render(<MainNavigator />);
    expect(mockNav.navigation.navigate).not.toHaveBeenCalled();
  });

  test('MainNavigator opens a late call only once', async () => {
    server = null;
    await restore(null);
    await render(<MainNavigator />);
    server = callData;
    await act(async () => {
      await Promise.all([
        recoverActiveSession('foreground'),
        recoverActiveSession('reconnect'),
      ]);
    });
    await flush(3000);
    await act(async () => recoverActiveSession('foreground'));
    expect(mockNav.navigation.navigate).toHaveBeenCalledTimes(1);
    expect(mockNav.navigation.navigate).toHaveBeenCalledWith('CallScreen', {
      roomId: 'call-room',
      callId: 'call-1',
      callerId: 'u',
      callerName: 'Ada',
    });
  });

  test('startup wait is bounded', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}) as any);
    mount();
    let done = false;
    waitForStartupRecovery().then(() => (done = true));
    await flush(5000);
    expect(done).toBe(true);
  });
});

describe('CHAT regression', () => {
  test('restores the same chat and leaves the call stack alone', async () => {
    await restore(chatData);
    expect(chat().chatStatus).toBe('ACTIVE');
    expect(chat().activeSession).toMatchObject({
      roomId: 'chat-room',
      sessionId: base.sessionId,
      userName: 'Ada',
      astrologerName: 'Astro',
      customerProfile: {dob: '1990-01-01', birthPlace: 'Pune'},
      restoredTiming: {chatTime: 15},
    });
    expect(events()).toEqual([]);
    expect(mockRtc.peers).toEqual([]);
  });

  test('rejoins the restored room through the existing events', async () => {
    const {
      joinActiveRoom,
    } = require('../src/features/chat/data/activeRoomJoin');
    const emit = jest.fn();
    Object.assign(socket, {emit, timeout: () => ({emit})});
    expect(joinActiveRoom('chat-room', 'focus', false)).toBe(true);
    joinActiveRoom('chat-room', 'again', false);
    expect(emit.mock.calls.map(c => c[0])).toEqual(['joinChat', 'join_room']);
    expect((emit.mock.calls[1] as any)[1]).toEqual({room_id: 'chat-room'});
  });

  test('deduplicates recovered messages', () => {
    const msg: any = {id: 'm1', msgId: 'm1', roomId: 'chat-room', text: 'hi'};
    store.dispatch(addMessage(msg));
    store.dispatch(
      mergeRoomMessages({
        roomId: 'chat-room',
        messages: [{...msg, id: 'srv', serverId: 'srv'}],
      }),
    );
    expect(chat().messages['chat-room']).toHaveLength(1);
  });

  test('expiry zeroes the countdown for ChatViewModel and ended chats stay ended', async () => {
    await restore(chatData);
    server = {...chatData, isExpired: true};
    await recoverActiveSession('foreground');
    expect(chat().activeSession?.remainingTime).toBe(0);
    store.dispatch(endChatSession());
    server = chatData;
    await recoverActiveSession('foreground');
    expect(chat().activeSession).toBeNull();
  });
});
