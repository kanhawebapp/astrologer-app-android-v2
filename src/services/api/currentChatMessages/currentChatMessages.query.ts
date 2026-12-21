export const GET_CURRENT_CHAT_MESSAGES_QUERY = `
  query getCurrentChatMessages($roomId: String!) {
    getCurrentChatMessages(roomId: $roomId) {
      success
      totalCount
      data {
        id
        msgId
        roomId
        senderId
        receiverId
        message
        image
        sender
        replyTo
        createdAt
        __typename
      }
      __typename
    }
  }
`;
