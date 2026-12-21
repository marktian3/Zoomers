import type { ClientMessage, ServerMessage } from '@zoomers/shared';

export type Admission = Extract<ClientMessage, { type: 'create_room' | 'join_room' }>;

interface Options {
  url: () => string;
  admission: Admission;
  pingMs: number;
  onRetry: (attempt: number, total: number) => void;
  onMessage: (message: ServerMessage) => void;
  onFailure: (reason: string, roomCode?: string) => void;
}

const MAX_ATTEMPTS = 4;
const OPEN_TIMEOUT_MS = 5_000;
const ADMISSION_TIMEOUT_MS = 8_000;
const SILENCE_TIMEOUT_MS = 30_000;
const UNAVAILABLE = 'Multiplayer is unavailable. Try again later or play solo.';
const OFFLINE = 'You’re offline. Reconnect to play multiplayer or try solo.';

// One user-initiated admission owns all attempts, timers and the resulting socket.
export function connectMultiplayer(options: Options) {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout>;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let attempts = 0;
  let sent = false;
  let roomCode: string | undefined;
  let stopped = false;

  function clearAttempt() {
    clearTimeout(timer);
    clearInterval(heartbeat);
    const old = socket;
    socket = null;
    old?.close();
  }

  function dispose() {
    stopped = true;
    clearAttempt();
  }

  function fail(reason: string) {
    dispose();
    options.onFailure(reason, roomCode);
  }

  function retry() {
    clearAttempt();
    if (navigator.onLine === false) return fail(OFFLINE);
    if (attempts >= MAX_ATTEMPTS) return fail(UNAVAILABLE);
    // Equal jitter spreads simultaneous reconnects while guaranteeing a minimum wait.
    const ceiling = 1000 * 2 ** (attempts - 1);
    const delay = ceiling * (0.5 + Math.random() * 0.5);
    options.onRetry(attempts + 1, MAX_ATTEMPTS);
    timer = setTimeout(connect, delay);
  }

  function connect() {
    if (stopped) return;
    if (navigator.onLine === false) return fail(OFFLINE);
    attempts++;
    let ws: WebSocket;
    try {
      ws = new WebSocket(options.url());
    } catch {
      return fail(UNAVAILABLE);
    }
    socket = ws;
    timer = setTimeout(retry, OPEN_TIMEOUT_MS);
    let lastReply = Date.now();

    function ping() {
      if (socket !== ws) return;
      const now = Date.now();
      if (now - lastReply >= SILENCE_TIMEOUT_MS) {
        return fail('The multiplayer server stopped responding. Try joining again.');
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping', clientTime: now } satisfies ClientMessage));
      }
    }

    ws.addEventListener('open', () => {
      if (socket !== ws) return;
      clearTimeout(timer);
      // Once sent, a create may have succeeded even if its reply never arrives.
      // Never automatically replay an admission or silently replace a live player.
      sent = true;
      ws.send(JSON.stringify(options.admission));
      timer = setTimeout(() => fail(UNAVAILABLE), ADMISSION_TIMEOUT_MS);
      lastReply = Date.now();
      ping();
      heartbeat = setInterval(ping, options.pingMs);
    });

    ws.addEventListener('message', (event) => {
      if (socket !== ws) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data);
        if (typeof message?.type !== 'string' ||
            (message.type === 'room_joined' && !message.room?.code)) {
          throw new Error('Invalid server message');
        }
      } catch {
        return fail('Unexpected multiplayer response. Refresh and try again.');
      }
      lastReply = Date.now();
      if (message.type === 'room_joined') {
        clearTimeout(timer);
        roomCode = message.room.code;
      } else if (message.type === 'room_left' || (!roomCode && message.type === 'error')) {
        dispose();
      }
      options.onMessage(message);
    });

    // Browser connection failures emit close after error. Handle them once.
    ws.addEventListener('close', (event) => {
      if (socket !== ws) return;
      if (event.code === 1008 || event.code === 1009) {
        return fail(event.reason || 'The server rejected this connection. Please try again later.');
      }
      if (event.code === 1013) return fail('Multiplayer is busy. Please try again later.');
      if (!sent) return retry();
      if (navigator.onLine === false) return fail(OFFLINE);
      fail(roomCode ? 'Connection lost. Try joining the room again.' : UNAVAILABLE);
    });
  }

  // React StrictMode may immediately dispose the first effect.
  timer = setTimeout(connect, 0);
  return {
    dispose,
    send(message: ClientMessage) {
      if (socket?.readyState === WebSocket.OPEN && roomCode) socket.send(JSON.stringify(message));
    },
  };
}
