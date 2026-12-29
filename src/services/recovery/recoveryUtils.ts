import {socketClient} from '../socket/socketClient';
import {socketManager} from '../socket/socketManager';

export const withTimeout = <T, F>(
  promise: Promise<T>,
  ms: number,
  fallback: F,
): Promise<T | F> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

export const inBackground = (promise: Promise<unknown>): void => {
  promise.catch(error => console.warn('[Recovery]', error));
};

type AppSocket = NonNullable<ReturnType<typeof socketClient.getExistingSocket>>;

/** Calls `onConnect` once per new socket id, even if socketManager missed it. */
export const watchSocketConnections = (onConnect: (id: string) => void) => {
  let lastId = socketClient.getExistingSocket()?.id;
  let watched: AppSocket | null = null;

  const notify = () => {
    const socket = socketClient.getExistingSocket();
    if (!socket?.connected || !socket.id || socket.id === lastId) {
      return;
    }
    lastId = socket.id;
    onConnect(socket.id);
  };

  const attach = () => {
    const socket = socketClient.getExistingSocket();
    if (socket && socket !== watched) {
      watched?.off('connect', notify);
      watched = socket;
      socket.on('connect', notify);
    }
  };
  attach();

  const unsubscribe = socketManager.onConnectionChange(connected => {
    attach();
    if (connected) {
      notify();
    }
  });

  return () => {
    unsubscribe();
    watched?.off('connect', notify);
  };
};
