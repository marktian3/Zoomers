import { execSync } from 'node:child_process';
import Fastify from 'fastify';
import { WebSocketServer } from 'ws';
import { MAX_CLIENT_MESSAGE_BYTES } from '@zoomers/shared';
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
const roomManager = new RoomManager({}, (summary) => {
  app.log.info({ ...summary, build: BUILD_SHA });
});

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
  const tabId = new URL(req.url ?? '/ws', 'http://localhost').searchParams.get('tab');
  const close = (reason: string) => {
    socket.close(1008, reason);
    const closeDeadline = setTimeout(() => socket.terminate(), 1000);
    socket.once('close', () => clearTimeout(closeDeadline));
  };
  // Do not trust forwarded addresses from arbitrary WebSocket clients.
  roomManager.registerConnection(socket, close, req.socket.remoteAddress ?? 'unknown', tabId);

  socket.on('message', (raw, isBinary) => {
    try {
      roomManager.handleMessage(socket, isBinary ? null : raw.toString());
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
