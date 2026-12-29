import {graphqlRequest} from '../../../services/graphqlClient';
import {createSessionDeadline} from '../../../utils/sessionDeadline';
import {
  ActiveCallSession,
  ActiveCustomerProfile,
  ActiveChatSession,
  ActiveSession,
  ActiveSessionApiData,
  ActiveSessionType,
  ChatRoomUI,
  GetActiveChatByAstrologerIdResponse,
} from '../domain/chatTypes';

const GET_CHAT_HISTORY_QUERY = `
  query GetChatHistory($page: Int, $limit: Int) {
    getUserChatHistory(page: $page, limit: $limit) {
      roomId
      sessionId
      startedAt
      endedAt
      status
      user {
        id
        name
        mobile
      }
      astrologer {
        id
        name
        profilePic
        experience
        price
      }
      lastMessage {
        message
        sender
        createdAt
      }
    }
  }
`;

interface ApiChatRoom {
  roomId: string;
  sessionId: string;
  startedAt: string;
  endedAt: string | null;
  status: string;
  user: {id: string; name: string; mobile: string} | null;
  astrologer: {
    id: string;
    name: string;
    profilePic: string;
    experience: number;
    price: number;
  } | null;
  lastMessage: {message: string; sender: string; createdAt: string} | null;
}

interface GetChatHistoryResponse {
  getUserChatHistory: ApiChatRoom[];
}

const mapChatRoomToUI = (chat: ApiChatRoom): ChatRoomUI => {
  return {
    id: chat.sessionId,
    roomId: chat.roomId,
    sessionId: chat.sessionId,
    userName: chat.user?.name ?? 'Unknown User',
    astrologerName: chat.astrologer?.name ?? 'Unknown Astrologer',
    astrologerProfilePic: chat.astrologer?.profilePic ?? '',
    astrologerExperience: chat.astrologer?.experience ?? 0,
    astrologerPrice: chat.astrologer?.price ?? 0,
    lastMessage: chat.lastMessage?.message ?? '',
    startedAt: chat.startedAt,
    endedAt: chat.endedAt,
    status: chat.status as 'active' | 'completed' | 'missed',
    unreadCount: 0,
  };
};

export const getChatHistory = async (
  page: number = 1,
  limit: number = 20,
  token?: string,
): Promise<ChatRoomUI[]> => {
  console.log('=== getChatHistory CALLED ===');
  console.log('page:', page, 'limit:', limit);
  console.log('token present:', !!token);
  console.log(
    'token value:',
    token ? `${token.substring(0, 20)}...` : 'undefined/null',
  );
  console.log('================================');

  const response = await graphqlRequest<GetChatHistoryResponse>({
    // query: ' https://dhwaniastro.com/userAuth/graphql',
    query: GET_CHAT_HISTORY_QUERY,
    variables: {page, limit},
    token,
  });

  if (!response.getUserChatHistory) {
    return [];
  }

  const chats = response.getUserChatHistory;
  return chats.map(mapChatRoomToUI);
};

export {mapChatRoomToUI};

const GET_ACTIVE_CHAT_QUERY = `
  query GetActiveChatByAstrologerId {
    getActiveChatByAstrologerId {
      success
      message
      data {
        type roomId callId sessionId userId astrologerId intakeId
        userName gender occupation dob birthTime birthPlace latitude longitude
        startTime endTime appliedOffer ratePerMin chatTime callTime
        totalSeconds elapsedSeconds remainingSeconds remainingMinutes isExpired
      }
    }
  }
`;

const timestampMs = (value: string | number | null) => {
  if (!value) return NaN;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return Date.parse(String(value));
  return numeric < 1e12 ? numeric * 1000 : numeric;
};

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export const classifyActiveSession = (
  data: Partial<ActiveSessionApiData> | null | undefined,
): ActiveSessionType | null => {
  if (!data) return null;
  if (data.type === 'CHAT' || data.type === 'CALL') return data.type;
  // Payloads from before `type` existed were always chats.
  if (data.type == null && !data.callId) return 'CHAT';
  return null;
};

export const getActiveSessionByAstrologerId = async (
  token: string,
  astrologerId: string,
): Promise<ActiveSession | null> => {
  const response = await graphqlRequest<GetActiveChatByAstrologerIdResponse>({
    query: GET_ACTIVE_CHAT_QUERY,
    token,
  });
  const result = response?.getActiveChatByAstrologerId;
  const data = result?.data;
  console.log('data>>>>>>>', result);
  const type = classifyActiveSession(data);
  if (
    result?.success !== true ||
    !data ||
    !type ||
    typeof data.isExpired !== 'boolean' ||
    data.astrologerId !== astrologerId ||
    !isId(data.roomId) ||
    !isId(data.sessionId) ||
    !isId(data.userId)
  )
    return null;

  const remainingSeconds = finiteOrNull(data.remainingSeconds);
  if (!data.isExpired && (remainingSeconds === null || remainingSeconds < 0))
    return null;

  const {roomId, sessionId, userId, endTime, elapsedSeconds, totalSeconds} =
    data;
  const now = Date.now();
  const remainingTime = data.isExpired
    ? 0
    : Math.floor(remainingSeconds as number);
  const endAt = createSessionDeadline(remainingTime, now);
  const isExpired = data.isExpired || remainingTime <= 0;
  const intakeId = isId(data.intakeId) ? data.intakeId : null;
  const customerProfile: ActiveCustomerProfile = {};
  for (const key of [
    'userName',
    'gender',
    'occupation',
    'dob',
    'birthTime',
    'birthPlace',
  ] as const) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) {
      customerProfile[key] = value.trim();
    }
  }

  if (type === 'CALL') {
    const callId = data.callId;
    if (!isId(callId)) return null;
    const elapsed = Math.max(0, Math.floor(finiteOrNull(elapsedSeconds) ?? 0));
    const call: ActiveCallSession = {
      type: 'CALL',
      callId,
      roomId,
      sessionId,
      userId,
      astrologerId,
      userName: customerProfile.userName || 'User',
      intakeId,
      callTime: finiteOrNull(data.callTime),
      ratePerMin: finiteOrNull(data.ratePerMin),
      elapsedSeconds: elapsed,
      // Derived from elapsedSeconds so clock skew cannot shift the duration.
      startedAt:
        finiteOrNull(elapsedSeconds) !== null ||
        !Number.isFinite(timestampMs(data.startTime))
          ? now - elapsed * 1000
          : timestampMs(data.startTime),
      isExpired,
      remainingTime,
      endAt,
    };
    return call;
  }

  const {chatTime} = data;
  return {
    type: 'CHAT',
    roomId,
    sessionId,
    userId,
    intakeId,
    userName: customerProfile.userName || 'User',
    // An empty profile still marks a successful lookup for the customer card.
    customerProfile,
    astrologerId,
    astrologerName: 'Astrologer',
    startedAt:
      timestampMs(data.startTime) || now - (elapsedSeconds || 0) * 1000,
    maximumTime:
      totalSeconds && totalSeconds > 0
        ? totalSeconds / 60
        : chatTime || remainingTime / 60,
    pricePerMinute: finiteOrNull(data.ratePerMin) ?? 0,
    appliedOffer: data.appliedOffer,
    restoredTiming: {endTime, elapsedSeconds, totalSeconds, chatTime},
    remainingTime,
    endAt,
    isExpired,
  };
};

export const getActiveChatByAstrologerId = async (
  token: string,
  astrologerId: string,
): Promise<ActiveChatSession | null> => {
  const session = await getActiveSessionByAstrologerId(token, astrologerId);
  return session?.type === 'CHAT' ? session : null;
};
