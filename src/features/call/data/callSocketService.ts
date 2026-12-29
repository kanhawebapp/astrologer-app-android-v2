import { socketClient } from '../../../services/socket/socketClient';
import { callCallbackManager } from './callCallbackManager';
import { setupEventHandlers, removeEventHandlers } from './callEventHandlers';

class CallSocketService {
  private static instance: CallSocketService;
  private isListenerSetup: boolean = false;
  private setupPromise: Promise<void> | null = null;
  private globalCallbacks: any = null;
  private currentSocket: import('../../../services/socket/socketClient').Socket | null = null;

  private constructor() {}

  static getInstance(): CallSocketService {
    if (!CallSocketService.instance) {
      CallSocketService.instance = new CallSocketService();
    }
    return CallSocketService.instance;
  }

  addCallbacks(callbacks: any): void {
    callCallbackManager.addCallbacks(callbacks);
  }

  removeCallbacks(callbacks: any): void {
    callCallbackManager.removeCallbacks(callbacks);
  }

  setCallbacks(callbacks: any): void {
    this.globalCallbacks = callbacks;
    callCallbackManager.setCallbacks(callbacks);
  }

  clearCallbacks(): void {
    callCallbackManager.clearCallbacks();
  }

  setupListeners(): Promise<void> {
    // Concurrent callers share one setup so listeners are never bound twice.
    if (!this.setupPromise) {
      this.setupPromise = this.bindListeners().finally(() => {
        this.setupPromise = null;
      });
    }
    return this.setupPromise;
  }

  private async bindListeners(): Promise<void> {
    const socket = await socketClient.getSocket();

    // Reconnect replaces the Socket.IO instance.
    // If the socket object changed, we must rebind listeners to the new instance.
    if (this.currentSocket !== socket) {
      if (this.isListenerSetup) {
        await this.removeListeners();
        if (this.globalCallbacks) {
          callCallbackManager.setCallbacks(this.globalCallbacks);
        }
      }
      this.currentSocket = socket;
      this.isListenerSetup = false;
    }

    if (this.isListenerSetup) {
      return;
    }

    await setupEventHandlers();
    this.isListenerSetup = true;
  }

  async removeListeners(): Promise<void> {
    await removeEventHandlers();
    this.isListenerSetup = false;
    this.clearCallbacks();
  }
}

export const callSocketService = CallSocketService.getInstance();
export default callSocketService;