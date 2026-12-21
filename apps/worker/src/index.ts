import { RoomManager, type SocketLike } from '@zoomers/shared/room-manager';

declare const __BUILD_SHA__: string | undefined;

const BUILD_SHA =
  typeof __BUILD_SHA__ === 'string' && __BUILD_SHA__.length > 0 ? __BUILD_SHA__ : 'dev';

export interface Env {
  ASSETS: Fetcher;
  ZOOMERS_HUB: DurableObjectNamespace;
}

const HUB_NAME = 'global';

export class ZoomersHub implements DurableObject {
  private readonly roomManager = new RoomManager();

  constructor(_state: DurableObjectState, _env: Env) {}

  fetch(request: Request): Response {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const socket: SocketLike = {
        get readyState() {
          return server.readyState;
        },
        send(data: string) {
          if (server.readyState === 1) {
            try {
              server.send(data);
            } catch {
              // Ignore writes to closing connections
            }
          }
        },
      };

      this.roomManager.registerConnection(
        socket,
        (reason) => server.close(1008, reason),
        request.headers.get('CF-Connecting-IP') ?? 'unknown',
        url.searchParams.get('tab'),
      );

      server.addEventListener('message', (event) => {
        try {
          this.roomManager.handleMessage(socket, typeof event.data === 'string' ? event.data : null);
        } catch (err) {
          console.error('Unhandled error while processing WebSocket message', err);
        }
      });

      const cleanup = () => {
        this.roomManager.disconnectConnection(socket);
      };
      server.addEventListener('close', cleanup);
      server.addEventListener('error', () => {
        cleanup();
        if (server.readyState === 1) server.close(1011, 'Connection error');
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        build: BUILD_SHA,
      });
    }

    if (url.pathname === '/ws') {
      const id = env.ZOOMERS_HUB.idFromName(HUB_NAME);
      const stub = env.ZOOMERS_HUB.get(id);
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
