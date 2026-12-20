# AGENTS.md — Zoomers Project Guide

## Project Overview

**Zoomers** is a real-time multiplayer 3D web arena game. Players join shared rooms via 4-character codes, pilot constantly moving hover-cycles that leave segmented energy barriers behind them, and transition to a top-down full-arena spectator view upon elimination.

## Architecture & Tech Stack

- **Monorepo:** TypeScript + npm workspaces (`packages/*`, `apps/*`)
- **Shared (`packages/shared` / `@zoomers/shared`):** Authoritative protocol types, arena/room constants, and deterministic game simulation logic shared between client and server. Keep rendering code strictly out of this package.
- **Server (`apps/server` / `@zoomers/server`):** Node.js + Fastify + raw `ws` WebSockets (`ws://localhost:3001/ws`). Manages 4-character room codes, lobby state, and the authoritative 60Hz game tick loop.
- **Worker (`apps/worker` / `@zoomers/worker`):** Cloudflare Workers + SQLite Durable Objects (`ZoomersHub`) serving the built client assets, `/health`, and `/ws` in a single deployment.
- **Client (`apps/client` / `@zoomers/client`):** Vite + React (UI, menus, lobby, HUD) + Three.js (WebGL arena & camera engine). React must never drive the per-frame game loop; `ArenaScene` owns `requestAnimationFrame` and smooth transitions between the 3rd-person chase camera and the top-down spectator overview.

## Development Commands

- `npm install` — Install workspace dependencies
- `npm run dev` — Build `@zoomers/shared` and start shared watch, server, and client concurrently
- `npm run dev:cf` — Build shared/client and run the Cloudflare Worker locally via Wrangler
- `npm run deploy:cf` — Build shared/client and deploy the Cloudflare Worker + Durable Object
- `npm run build` — Build all workspaces (`shared`, `server`, `client`)
- `npm run typecheck` — Typecheck all workspaces (`shared`, `server`, `client`, `worker`)

> Note on Windows PowerShell: if script execution policy blocks `npm.ps1`, invoke `npm.cmd` directly.

## Engineering Standards

- **Best-practice architecture over quick fixes:** Default to standard, maintainable patterns (e.g., sequence-numbered client-side prediction + server reconciliation for netcode, native `<dialog>`/semantic HTML for UI, lookahead scheduling for Web Audio) rather than proposing or implementing temporary workarounds.
- **Surface tradeoffs upfront:** When a simpler shortcut exists alongside the proper solution, explicitly state what the shortcut sacrifices and recommend the proper pattern unless the user asks for a quick throwaway test.
- **Design for real-world deployments, not `localhost`:** Account for real-world network latency and jitter, mobile touch viewports, and cloud deployment constraints (Cloudflare Workers/Durable Objects and AWS) when making architectural decisions.
- **Keep `@zoomers/shared` deterministic:** Gameplay kinematics and rules belong in `@zoomers/shared` so client prediction and authoritative server simulation stay mathematically identical.

## Git & Commit Guidelines

- Follow **Conventional Commits** with concise, lowercase, descriptive messages explaining both *what* changed and *why*:
  - `feat: ...` — new user-facing capability
  - `fix: ...` — bug fix
  - `perf: ...` — performance improvement
  - `refactor: ...` — structural code improvement with no behavior change
  - `docs: ...` — documentation updates
  - `chore: ...` — build, tooling, or config maintenance
- **One atomic unit of work per commit:** Each commit should represent a single feature, bug fix, performance improvement, or refactor so any individual change can be cleanly rolled back without affecting unrelated work.
- Always run `npm run typecheck` and `npm run build` before committing code changes.
