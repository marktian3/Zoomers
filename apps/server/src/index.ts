import { execSync } from 'node:child_process';
import Fastify from 'fastify';
import { WebSocketServer } from 'ws';
import {
  MAX_CLIENT_MESSAGE_BYTES,
  parseClientMessage,
  type ServerMessage,
} from '@zoomers/shared';
import { RoomManager } from '@zoomers/shared/room-manager';

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? '0.0.0.0';

function resolveBuildSha(): string {
  const ciSha = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA;
  if (ciSha) return ciSha.slice(0, 7);
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'dev';
  }
}

const BUILD_SHA = resolveBuildSha();

const app = Fastify({ logger: true });
const roomManager = new RoomManager();

app.get('/health', async () => {
  return {
    status: 'ok',
    build: BUILD_SHA,
  };
});

const wss = new WebSocketServer({
  server: app.server,
  path: '/ws',
  maxPayload: MAX_CLIENT_MESSAGE_BYTES,
});

wss.on('connection', (socket, req) => {
  req.socket.setNoDelay(true);
  roomManager.registerConnection(socket, (reason) => {
    socket.close(1008, reason);
    const closeDeadline = setTimeout(() => socket.terminate(), 1000);
    socket.once('close', () => clearTimeout(closeDeadline));
  });

  socket.on('message', (raw) => {
    const message = parseClientMessage(raw.toString());
    if (!message) {
      const errorMsg: ServerMessage = {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'Malformed message payload.',
      };
      socket.send(JSON.stringify(errorMsg));
      return;
    }

    if (!roomManager.recordMessage(socket)) return;

    try {
      switch (message.type) {
        case 'create_room':
          roomManager.createRoom(socket, message.playerName);
          break;
        case 'start_solo':
          socket.send(JSON.stringify({
            type: 'error',
            code: 'SOLO_LOCAL_ONLY',
            message: 'Solo practice runs locally. Refresh the game to continue.',
          } satisfies ServerMessage));
          break;
        case 'join_room':
          roomManager.joinRoom(socket, message.code, message.playerName);
          break;
        case 'set_ready':
          roomManager.setReady(socket, message.ready);
          break;
        case 'extend_lobby':
          roomManager.extendLobby(socket);
          break;
        case 'start_game':
          roomManager.startGame(socket);
          break;
        case 'set_paused':
          roomManager.setPaused(socket, message.paused);
          break;
        case 'return_to_lobby':
          roomManager.returnToLobby(socket);
          break;
        case 'leave_room':
          roomManager.leaveRoom(socket);
          break;
        case 'player_input':
          roomManager.handlePlayerInput(socket, message.targetYaw, message.boostPressed, message.seq);
          break;
        case 'ping': {
          const pong: ServerMessage = {
            type: 'pong',
            clientTime: message.clientTime,
            serverTime: Date.now(),
          };
          socket.send(JSON.stringify(pong));
          break;
        }
      }
    } catch (err) {
      app.log.error({ err }, 'Unhandled error while processing WebSocket message');
    }
  });

  socket.on('close', () => roomManager.disconnectConnection(socket));
  socket.on('error', () => {
    roomManager.disconnectConnection(socket);
    socket.terminate();
  });
});

await app.listen({ port: PORT, host: HOST });
app.log.info(`Zoomers WebSocket server listening on ws://${HOST}:${PORT}/ws`);
