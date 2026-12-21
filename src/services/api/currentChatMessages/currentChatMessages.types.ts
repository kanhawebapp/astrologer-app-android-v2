export interface CurrentChatMessage {
  id: string | null;
  msgId: string | null;
  roomId: string | null;
  senderId: string | null;
  receiverId: string | null;
  message: string | null;
  image: string | null;
  sender: string | null;
  // Scalar on the backend; may arrive as an object or a JSON string.
  replyTo: unknown;
  // Time-of-day only, e.g. "06:25:55 PM" (no date component).
  createdAt: string | null;
  __typename?: string;
}

export interface GetCurrentChatMessagesResult {
  success: boolean;
  totalCount: number;
  data: CurrentChatMessage[] | null;
  __typename?: string;
}

export interface GetCurrentChatMessagesVariables {
  roomId: string;
}

export interface GetCurrentChatMessagesData {
  getCurrentChatMessages: GetCurrentChatMessagesResult | null;
}
