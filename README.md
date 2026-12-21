# Zoomers

A real-time multiplayer 3D web arena game with 4-character room codes, a behind-the-cycle chase camera, segmented energy barriers, turbo boost, and a top-down full-arena spectator view after elimination.

## Tech Stack

- **Monorepo:** TypeScript + npm workspaces
- **Client (`apps/client`):** Vite + React (UI/Lobby/HUD) + Three.js (WebGL arena & camera engine)
- **Server (`apps/server`):** Node.js + Fastify + `ws` (authoritative 60Hz game server & 4-character room manager)
- **Shared (`packages/shared`):** Shared protocol types, physics constants, and deterministic simulation logic

## Development

```bash
npm install
npm run dev
```

- Client dev server: `http://localhost:5273`
- Server HTTP / WebSocket: `http://localhost:3001` (`ws://localhost:3001/ws`)

## Scripts

- `npm run dev` — Build shared package and run shared watcher, server, and client together
- `npm run build` — Build all workspaces (`shared`, `server`, `client`)
- `npm run typecheck` — Typecheck all workspaces

## WebSocket limits

Node and Cloudflare share the policy in [messageLimits.ts](packages/shared/src/messageLimits.ts).
Each browser tab has independent token buckets for inputs (90/s), room creation
(3/min), joins (10/min), lobby controls (5/s), match starts (6/min) and pings (2/s).
Buckets start full and refill continuously. A 120/s ceiling applies before JSON
parsing. Excess inputs and pings are dropped silently. Sustained excess can
disconnect a client. The sixth invalid message in a rolling minute closes the
socket. Node also closes oversized frames at the transport layer.

The tab ID is an untrusted hint. All tabs sharing an IP have a combined allowance
of one full room (12 times the individual rates). The server retains idle budgets
for up to one minute of reuse, with at most 4,096 idle entries per pool. These
limits are local to one Node process or Durable Object and reset on restart.
Cloudflare uses CF-Connecting-IP. Node uses the direct peer address, so a reverse
proxy can group multiple users under one IP. Configure trusted client addressing
before scaling a proxied Node deployment.

Run `npm test -w @zoomers/shared` for rate-limit and lifecycle tests.
