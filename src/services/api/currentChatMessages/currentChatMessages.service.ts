import {graphqlRequest} from '../../graphqlClient';
import {GET_CURRENT_CHAT_MESSAGES_QUERY} from './currentChatMessages.query';
import {
  GetCurrentChatMessagesData,
  GetCurrentChatMessagesVariables,
} from './currentChatMessages.types';

export const currentChatMessagesApi = {
  getCurrentChatMessages: async (
    variables: GetCurrentChatMessagesVariables,
    token?: string,
  ) => {
    return graphqlRequest<GetCurrentChatMessagesData>({
      query: GET_CURRENT_CHAT_MESSAGES_QUERY,
      variables: variables as unknown as Record<string, unknown>,
      token,
    });
  },
};
