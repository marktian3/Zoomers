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
