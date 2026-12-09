import { socketManager } from '../../../services/socket/socketManager';
import { clearChatRequests, endChatSession, resetChatStatus } from '../../../store/slices/chatSlice';
import { ChatSocketEvents } from '../domain/chatEvents';
import { useChatSocket } from '../presentation/hooks';


export class ChatSocketEmitters {
  async acceptChat(sessionId: string, roomId?: string): Promise<void> {
    await socketManager.emit(ChatSocketEvents.ACCEPT_CHAT, {
      sessionId,
      room_id: roomId,
    });
  }


 
async acceptChatAstrologer(
  sessionId: string,
  roomId: string,
  userId: string,
  astroId: string,
): Promise<void> {
  

  const emitPayload = {
    sessionId,
    room_id: roomId,
    userId,
    astroId,
  };

  // console.log(
  //   '[ACCEPT TRACE 6] FINAL SOCKET PAYLOAD:',
  //   JSON.stringify(emitPayload, null, 2),
  // );


  await socketManager.emit(
    ChatSocketEvents.CHAT_ACCEPTED_ASTROLOGER,
    emitPayload,
  );

  // console.log(
  //   '[ACCEPT TRACE 8] SOCKET EMIT COMPLETED',
  // );
}



  async rejectChat(sessionId: string, astrologerId: string, roomId?: string): Promise<void> {
    const connected = socketManager.isConnected();
    console.log(`[REJECT_CHAT_SOCKET] Socket Connected: ${connected}`);
    console.log('[REJECT_CHAT_SOCKET] emit chat_rejected_astrologer', {
      astro_id: astrologerId,
      room_id: roomId,
    });

    if (!connected) {
      console.log(
        '[REJECT_CHAT_SOCKET] ❌ Cannot emit — socket disconnected',
      );
      throw new Error(
        '[REJECT_CHAT_SOCKET] Socket not connected, cannot emit chat_rejected_astrologer',
      );
    }

    await socketManager.emit(ChatSocketEvents.REJECT_CHAT, {
      astro_id: astrologerId,
      room_id: roomId,
    });
  }

  async sendMessage(message: any): Promise<void> {
    await socketManager.emit(ChatSocketEvents.SEND_MESSAGE, message);
  }

  async sendTypingStart(roomId: string): Promise<void> {
    await socketManager.emit(ChatSocketEvents.TYPING_START, { roomId });
  }

  async sendTypingStop(roomId: string): Promise<void> {
    await socketManager.emit(ChatSocketEvents.TYPING_STOP, { roomId });
  }

  async completeChat(astroId: string, roomId: string, userId: string): Promise<void> {
    console.log('✅ [EMITTER] completeChat() called with:', {
      astroId,
      roomId,
      userId,
    });
    await socketManager.emit(ChatSocketEvents.COMPLETED_CHAT, {
      astroId,
      room_id: roomId,
      userId,
    });
  }

  async leaveChat(
    sessionId: string,
    roomId: string,
    reason: string,
  ): Promise<void> {
    await socketManager.emit(ChatSocketEvents.LEAVE_CHAT, {
      sessionId,
      roomId,
      reason,
    });
  }

  async markMessageRead(messageId: string, roomId: string): Promise<void> {
    await socketManager.emit(ChatSocketEvents.MESSAGE_READ, {
      messageId,
      roomId,
    });
  }

  async markMessageDelivered(messageId: string, roomId: string): Promise<void> {
    await socketManager.emit(ChatSocketEvents.MESSAGE_DELIVERED, {
      messageId,
      roomId,
    });
  }

  async joinChat(
    roomId: string,
    username: string,
    joinPersonId: string,
  ): Promise<void> {
    // Instrumentation ONLY
    console.log('[CHAT_ACCEPT_TRACE] before joinChat emit');
    console.log('timestamp:', new Date().toISOString());
    console.log(
      'payload:',
      JSON.stringify(
        { username, room_id: roomId, joinpersonid: joinPersonId },
        null,
        2,
      ),
    );

    await socketManager.emit('joinChat', {
      username,
      room_id: roomId,
      joinpersonid: joinPersonId,
    });

    console.log('[CHAT_ACCEPT_TRACE] after joinChat emit');
    console.log('timestamp:', new Date().toISOString());
  }
}

export const chatSocketEmitters = new ChatSocketEmitters();

