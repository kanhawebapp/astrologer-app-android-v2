import {graphqlRequest} from '../../../services/graphqlClient';
import {
  ActiveCustomerProfile,
  ActiveChatSession,
  ChatRoomUI,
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
        roomId sessionId userId astrologerId intakeId
        userName gender occupation dob birthTime birthPlace latitude longitude
        startTime endTime appliedOffer ratePerMin chatTime
        totalSeconds elapsedSeconds remainingSeconds remainingMinutes isExpired
      }
    }
  }
`;

interface ActiveChatData
  extends ActiveCustomerProfile,
    NonNullable<ActiveChatSession['restoredTiming']> {
  roomId: string;
  sessionId: string;
  userId: string;
  astrologerId: string;
  startTime: string | number;
  appliedOffer: unknown;
  ratePerMin: number;
  remainingSeconds: number;
  isExpired: boolean;
}

const timestampMs = (value: string | number | null) => {
  if (!value) return NaN;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return Date.parse(String(value));
  return numeric < 1e12 ? numeric * 1000 : numeric;
};

export const getActiveChatByAstrologerId = async (
  token: string,
  astrologerId: string,
): Promise<ActiveChatSession | null> => {
  const response = await graphqlRequest<{
    getActiveChatByAstrologerId: {
      success: boolean;
      message: string;
      data: ActiveChatData | null;
    } | null;
  }>({query: GET_ACTIVE_CHAT_QUERY, token});
  const result = response?.getActiveChatByAstrologerId;
  const data = result?.data;
  console.log('data>>>>>>>', result?.data);
  if (
    result?.success !== true ||
    !data ||
    typeof data.isExpired !== 'boolean' ||
    data.astrologerId !== astrologerId ||
    ![data.roomId, data.sessionId, data.userId].every(
      id => typeof id === 'string' && id.trim().length > 0,
    ) ||
    (!data.isExpired &&
      (!Number.isFinite(data.remainingSeconds) || data.remainingSeconds < 0))
  )
    return null;

  const {endTime, elapsedSeconds, totalSeconds, chatTime} = data;
  const now = Date.now();
  const remainingTime = data.isExpired ? 0 : Math.floor(data.remainingSeconds);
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

  return {
    roomId: data.roomId,
    sessionId: data.sessionId,
    userId: data.userId,
    userName: customerProfile.userName || 'User',
    // An empty profile still marks a successful lookup for the customer card.
    customerProfile,
    astrologerId,
    astrologerName: 'Astrologer',
    startedAt:
      timestampMs(data.startTime) || now - (elapsedSeconds || 0) * 1000,
    maximumTime:
      totalSeconds > 0 ? totalSeconds / 60 : chatTime || remainingTime / 60,
    pricePerMinute: data.ratePerMin,
    appliedOffer: data.appliedOffer,
    restoredTiming: {endTime, elapsedSeconds, totalSeconds, chatTime},
    remainingTime,
  };
};
