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

## Multiplayer availability

A create or join action starts a WebSocket handshake. Each attempt has a five-second
deadline. Failed handshakes can retry three times, waiting a random 0.5–1, 1–2,
then 2–4 seconds. Cancel or Play Solo stops pending attempts. After sending a room
request the client waits up to eight seconds for confirmation. Retrying that request
requires player input because a lost reply can leave the result uncertain.

An unexpected disconnect returns the player to the menu with the previous room
code filled in. Joining again creates a new player if the room is still open.
The existing ping timer checks for 30 seconds of server silence. An outage does
not prevent an already loaded client from starting solo practice.

## Usage monitoring

Search for `multiplayer_usage` in the **Observability** tab of the ZoomersHub
namespace in Cloudflare's Durable Objects dashboard after deployment. Wrangler
enables custom logs and disables automatic invocation logs. On Node, filter
the server's JSON output by the same event name. A log collector can forward
this output to CloudWatch when hosting on AWS.

Each server reports one summary per minute, starting with the first connection.
The final window includes sessions that ended before the report, then the timer
stops while idle. No per-player identifiers or input contents appear in summaries.

- `connections`, `connectedPlayers`, `activeRooms`, and `activeMatches` are
  end-of-window counts. Connections include sockets waiting for a room.
  Matches include countdowns, paused test drives and breaks between rounds.
- `peakConnections`, `connectionsOpened`, `roomsCreated`, `matchesStarted`,
  `incomingMessages`, `outgoingMessages`, `outgoingPayloadBytes`, `gameplayInputs`,
  `invalidMessages`, `rateLimitedMessages` and `abuseDisconnects` cover the window.
  Bytes measure JSON payloads sent to all recipients before transport overhead.
- `inputsPerSecond` counts applied inputs across all rooms over the full window.
  `tickRateHz` uses elapsed time between active ticks across rooms and is null
  without samples. `maxTickGapMs` highlights stalls, including delays beyond
  the simulation's time-step cap.
- On Cloudflare, `estimatedDoRequests` adds registered WebSocket connections
  and incoming application messages divided by 20. This estimate excludes
  failed upgrades, other operations and any unreported windows on restart.
  Check Cloudflare's account usage for real quota consumption and duration.

Run `npm test -w @zoomers/client` (Node 22.18+ with TypeScript support)
and `npm test -w @zoomers/shared` to verify connection handling and monitoring.
