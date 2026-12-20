import { execSync } from 'node:child_process';
import Fastify from 'fastify';
import { WebSocketServer } from 'ws';
import type { ClientMessage, ServerMessage } from '@zoomers/shared';
import { RoomManager } from './rooms/roomManager.js';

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
});

wss.on('connection', (socket, req) => {
  req.socket.setNoDelay(true);

  socket.on('message', (raw) => {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      const errorMsg: ServerMessage = {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'Malformed message payload.',
      };
      socket.send(JSON.stringify(errorMsg));
      return;
    }

    switch (message.type) {
      case 'create_room':
        roomManager.createRoom(socket, message.playerName);
        break;
      case 'start_solo':
        roomManager.startSolo(socket, message.playerName);
        break;
      case 'join_room':
        roomManager.joinRoom(socket, message.code, message.playerName);
        break;
      case 'set_ready':
        roomManager.setReady(socket, message.ready);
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
  });

  socket.on('close', () => {
    roomManager.leaveCurrentRoom(socket);
  });
});

await app.listen({ port: PORT, host: HOST });
app.log.info(`Zoomers WebSocket server listening on ws://${HOST}:${PORT}/ws`);
