import {
  ARENA_VISUAL_SIZE,
  MAX_PLAYERS_PER_ROOM,
  PLAYER_COLORS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROUND_COUNTDOWN_SECONDS,
  ROUND_END_PAUSE_MS,
  SERVER_TICK_MS,
  WINS_TO_VICTORY,
  createRoundSimulation,
  normalizeAngle,
  serializeCycleState,
  stepSimulation,
  type EliminationEvent,
  type PlayerSummary,
  type RoomPhase,
  type RoomStateSnapshot,
  type RoundSimulation,
  type ServerMessage,
  type SimCollision,
} from '@zoomers/shared';

const SOCKET_OPEN = 1;

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
}

interface ConnectedPlayer extends PlayerSummary {
  socket: SocketLike;
}

interface ScheduledTimer {
  handle: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAtPerfMs: number;
  fn: () => void;
}

interface Room {
  code: string;
  isSoloOnly: boolean;
  isPaused: boolean;
  phase: RoomPhase;
  round: number;
  arenaSize: number;
  winnerIds: string[];
  players: Map<string, ConnectedPlayer>;
  sim: RoundSimulation | null;
  isSoloPractice: boolean;
  tickInterval: ReturnType<typeof setInterval> | null;
  timers: Set<ScheduledTimer>;
  lastTickPerfMs: number;
  simClockMs: number;
}

export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private readonly socketMembership = new Map<SocketLike, { roomCode: string; playerId: string }>();

  createRoom(socket: SocketLike, rawName: string): void {
    this.leaveCurrentRoom(socket);

    const code = this.generateUniqueCode();
    const playerId = crypto.randomUUID();
    const player: ConnectedPlayer = {
      id: playerId,
      name: this.sanitizeName(rawName, 'Host'),
      color: PLAYER_COLORS[0],
      isHost: true,
      isReady: true,
      isAlive: true,
      score: 0,
      socket,
    };

    const room: Room = {
      code,
      isSoloOnly: false,
      isPaused: false,
      phase: 'lobby',
      round: 0,
      arenaSize: ARENA_VISUAL_SIZE,
      winnerIds: [],
      players: new Map([[playerId, player]]),
      sim: null,
      isSoloPractice: false,
      tickInterval: null,
      timers: new Set(),
      lastTickPerfMs: performance.now(),
      simClockMs: 0,
    };

    this.rooms.set(code, room);
    this.socketMembership.set(socket, { roomCode: code, playerId });

    this.send(socket, {
      type: 'room_joined',
      playerId,
      room: this.toSnapshot(room),
    });
  }

  startSolo(socket: SocketLike, rawName: string): void {
    this.leaveCurrentRoom(socket);

    const code = this.generateUniqueCode();
    const playerId = crypto.randomUUID();
    const player: ConnectedPlayer = {
      id: playerId,
      name: this.sanitizeName(rawName, 'Rider'),
      color: PLAYER_COLORS[0],
      isHost: true,
      isReady: true,
      isAlive: true,
      score: 0,
      socket,
    };

    const room: Room = {
      code,
      isSoloOnly: true,
      isPaused: false,
      phase: 'lobby',
      round: 0,
      arenaSize: ARENA_VISUAL_SIZE,
      winnerIds: [],
      players: new Map([[playerId, player]]),
      sim: null,
      isSoloPractice: true,
      tickInterval: null,
      timers: new Set(),
      lastTickPerfMs: performance.now(),
      simClockMs: 0,
    };

    this.rooms.set(code, room);
    this.socketMembership.set(socket, { roomCode: code, playerId });

    this.send(socket, {
      type: 'room_joined',
      playerId,
      room: this.toSnapshot(room),
    });

    this.startNextRound(room);
  }

  joinRoom(socket: SocketLike, rawCode: string, rawName: string): void {
    this.leaveCurrentRoom(socket);

    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    const room = this.rooms.get(code);
    if (!room || room.isSoloOnly) {
      this.send(socket, {
        type: 'error',
        code: 'ROOM_NOT_FOUND',
        message: `Room "${code}" does not exist.`,
      });
      return;
    }

    if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
      this.send(socket, {
        type: 'error',
        code: 'ROOM_FULL',
        message: `Room "${code}" is full (${MAX_PLAYERS_PER_ROOM} players max).`,
      });
      return;
    }

    const playerId = crypto.randomUUID();
    const color = this.pickNextColor(room);
    const inActiveRound = room.phase === 'countdown' || room.phase === 'playing';
    const player: ConnectedPlayer = {
      id: playerId,
      name: this.sanitizeName(rawName, `Player ${room.players.size + 1}`),
      color,
      isHost: false,
      isReady: false,
      isAlive: !inActiveRound,
      score: 0,
      socket,
    };

    room.players.set(playerId, player);
    this.socketMembership.set(socket, { roomCode: code, playerId });

    // Auto-resume if host had paused a 1-player lobby test drive before a friend joined
    if (room.isPaused) {
      this.setRoomPaused(room, false);
    }

    const snapshot = this.toSnapshot(room);
    this.send(socket, {
      type: 'room_joined',
      playerId,
      room: snapshot,
    });
    this.broadcast(room, { type: 'room_updated', room: snapshot }, playerId);

    // Sync late joiners directly into the live top-down spectator view
    if (room.sim && (room.phase === 'countdown' || room.phase === 'playing' || room.phase === 'round_over')) {
      this.send(socket, {
        type: 'round_started',
        round: room.round,
        countdownSeconds: room.phase === 'countdown' ? ROUND_COUNTDOWN_SECONDS : 0,
        cycles: Array.from(room.sim.cycles.values(), serializeCycleState),
        barriers: room.sim.barriers,
      });
    }
  }

  setReady(socket: SocketLike, ready: boolean): void {
    const ctx = this.getContext(socket);
    if (!ctx || ctx.room.phase !== 'lobby') return;

    ctx.player.isReady = ready;
    this.broadcast(ctx.room, { type: 'room_updated', room: this.toSnapshot(ctx.room) });
  }

  startGame(socket: SocketLike): void {
    const ctx = this.getContext(socket);
    if (!ctx) return;

    const { room, player } = ctx;
    if (!player.isHost) {
      this.send(socket, {
        type: 'error',
        code: 'NOT_HOST',
        message: 'Only the room host can start the game.',
      });
      return;
    }

    if (room.phase !== 'lobby' && room.phase !== 'match_over') {
      return;
    }

    this.clearRoomTimers(room);
    room.isPaused = false;
    room.round = 0;
    room.winnerIds = [];
    for (const p of room.players.values()) {
      p.score = 0;
      p.isAlive = true;
    }

    this.startNextRound(room);
  }

  setPaused(socket: SocketLike, paused: boolean): void {
    const ctx = this.getContext(socket);
    if (!ctx) return;

    const { room, player } = ctx;
    const canPause =
      player.isHost &&
      (room.isSoloOnly || (room.isSoloPractice && room.players.size === 1)) &&
      (room.phase === 'countdown' || room.phase === 'playing' || room.phase === 'round_over');
    if (!canPause) return;

    this.setRoomPaused(room, Boolean(paused));
  }

  returnToLobby(socket: SocketLike): void {
    const ctx = this.getContext(socket);
    if (!ctx || !ctx.player.isHost) return;

    const { room } = ctx;
    this.clearRoomTimers(room);
    room.isPaused = false;
    room.phase = 'lobby';
    room.sim = null;
    room.round = 0;
    room.winnerIds = [];
    for (const p of room.players.values()) {
      p.score = 0;
      p.isAlive = true;
      p.isReady = p.isHost;
    }

    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
  }

  handlePlayerInput(
    socket: SocketLike,
    targetYaw: number,
    boostPressed: boolean,
    seq?: number,
  ): void {
    const ctx = this.getContext(socket);
    if (!ctx) return;

    const { room, player } = ctx;
    if (room.phase !== 'playing' || room.isPaused || !room.sim) return;
    if (!Number.isFinite(targetYaw)) return;

    const cycle = room.sim.cycles.get(player.id);
    if (!cycle || !cycle.alive) return;

    cycle.targetYaw = normalizeAngle(targetYaw);
    if (boostPressed) {
      cycle.boostRequested = true;
    }
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > cycle.lastInputSeq) {
      cycle.lastInputSeq = seq;
    }
  }

  leaveRoom(socket: SocketLike): void {
    this.leaveCurrentRoom(socket);
    this.send(socket, { type: 'room_left' });
  }

  leaveCurrentRoom(socket: SocketLike): void {
    const membership = this.socketMembership.get(socket);
    if (!membership) return;

    this.socketMembership.delete(socket);
    const room = this.rooms.get(membership.roomCode);
    if (!room) return;

    const departing = room.players.get(membership.playerId);
    room.players.delete(membership.playerId);

    if (room.players.size === 0) {
      this.clearRoomTimers(room);
      this.rooms.delete(room.code);
      return;
    }

    if (departing?.isHost) {
      const nextHost = room.players.values().next().value;
      if (nextHost) {
        nextHost.isHost = true;
        nextHost.isReady = true;
      }
    }

    // Eliminate departing player's active cycle if mid-round
    if (room.sim) {
      const cycle = room.sim.cycles.get(membership.playerId);
      if (cycle && cycle.alive) {
        cycle.alive = false;
        cycle.boosting = false;
        this.checkRoundCompletion(room);
      }
    }

    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
  }

  getStats(): { activeRooms: number; connectedPlayers: number } {
    return {
      activeRooms: this.rooms.size,
      connectedPlayers: this.socketMembership.size,
    };
  }

  private startNextRound(room: Room): void {
    this.clearRoomTimers(room);

    const playerIds = Array.from(room.players.keys());
    if (playerIds.length === 0) return;

    room.round += 1;
    room.phase = 'countdown';
    room.isSoloPractice = playerIds.length === 1;

    for (const p of room.players.values()) {
      p.isAlive = true;
    }

    const sim = createRoundSimulation(playerIds);
    room.sim = sim;

    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
    this.broadcast(room, {
      type: 'round_started',
      round: room.round,
      countdownSeconds: ROUND_COUNTDOWN_SECONDS,
      cycles: Array.from(sim.cycles.values(), serializeCycleState),
      barriers: [],
    });

    // Round start countdown: 3 -> 2 -> 1 -> GO!
    this.broadcast(room, { type: 'countdown_tick', value: 3 });

    this.schedule(room, 1000, () => {
      if (room.phase !== 'countdown') return;
      this.broadcast(room, { type: 'countdown_tick', value: 2 });
    });

    this.schedule(room, 2000, () => {
      if (room.phase !== 'countdown') return;
      this.broadcast(room, { type: 'countdown_tick', value: 1 });
    });

    this.schedule(room, 3000, () => {
      if (room.phase !== 'countdown' || !room.sim) return;
      room.phase = 'playing';
      room.sim.active = true;
      room.lastTickPerfMs = performance.now();
      room.simClockMs = 0;
      this.broadcast(room, { type: 'countdown_tick', value: 'GO' });
      this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });

      if (!room.isPaused) {
        room.tickInterval = setInterval(() => {
          this.tickRoom(room);
        }, SERVER_TICK_MS);
      }
    });
  }

  private tickRoom(room: Room): void {
    if (room.phase !== 'playing' || !room.sim) return;

    const nowPerf = performance.now();
    const dtReal = Math.min((nowPerf - room.lastTickPerfMs) / 1000, 0.05);
    room.lastTickPerfMs = nowPerf;
    room.simClockMs += dtReal * 1000;

    const { newBarriers, collisions } = stepSimulation(room.sim, dtReal);

    if (newBarriers.length > 0) {
      this.broadcast(room, {
        type: 'barriers_spawned',
        barriers: newBarriers,
      });
    }

    if (collisions.length > 0) {
      for (const col of collisions) {
        const victim = room.players.get(col.victimId);
        if (victim) {
          victim.isAlive = false;
        }
        const event = this.formatElimination(room, col);
        this.broadcast(room, { type: 'player_eliminated', event });
      }
      this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
    }

    this.broadcast(room, {
      type: 'game_state',
      snapshot: {
        serverTime: room.simClockMs,
        round: room.round,
        cycles: Array.from(room.sim.cycles.values(), serializeCycleState),
      },
    });

    if (collisions.length > 0) {
      this.checkRoundCompletion(room);
    }
  }

  private checkRoundCompletion(room: Room): void {
    if (room.phase !== 'playing' || !room.sim) return;

    const survivors = Array.from(room.sim.cycles.values()).filter((c) => c.alive);
    const shouldEnd = room.isSoloPractice ? survivors.length === 0 : survivors.length <= 1;
    if (!shouldEnd) return;

    this.stopTickLoop(room);
    room.sim.active = false;

    let winnerId: string | null = null;
    let winnerName: string | null = null;

    if (!room.isSoloPractice && survivors.length === 1) {
      const survivor = survivors[0]!;
      const winnerPlayer = room.players.get(survivor.playerId);
      if (winnerPlayer) {
        winnerPlayer.score += 1;
        winnerId = winnerPlayer.id;
        winnerName = winnerPlayer.name;
      }
    }

    const matchWinners = Array.from(room.players.values())
      .filter((p) => p.score >= WINS_TO_VICTORY)
      .map((p) => p.id);

    if (matchWinners.length > 0) {
      room.phase = 'match_over';
      room.winnerIds = matchWinners;
    } else {
      room.phase = 'round_over';
    }

    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
    this.broadcast(room, {
      type: 'round_ended',
      round: room.round,
      winnerId,
      winnerName,
      matchWinnerIds: matchWinners,
    });

    if (room.phase === 'round_over') {
      this.schedule(room, ROUND_END_PAUSE_MS, () => {
        if (room.phase === 'round_over' && room.players.size > 0) {
          this.startNextRound(room);
        }
      });
    }
  }

  private formatElimination(room: Room, col: SimCollision): EliminationEvent {
    const victimName = room.players.get(col.victimId)?.name ?? 'Cycle';
    const killerName = col.killerId ? (room.players.get(col.killerId)?.name ?? 'Opponent') : null;

    let message: string;
    switch (col.reason) {
      case 'border':
        message = `${victimName} drove into the arena wall.`;
        break;
      case 'self_barrier':
        message = `${victimName} slammed into their own barrier.`;
        break;
      case 'head_on':
        message = `${victimName} crashed head-on into ${killerName ?? 'another cycle'}.`;
        break;
      case 'enemy_barrier':
        message = `${victimName} crashed into ${killerName ?? 'an opponent'}'s barrier.`;
        break;
    }

    return {
      victimId: col.victimId,
      killerId: col.killerId,
      reason: col.reason,
      message,
    };
  }

  private schedule(room: Room, delayMs: number, fn: () => void): void {
    const entry: ScheduledTimer = {
      handle: null,
      remainingMs: Math.max(0, delayMs),
      startedAtPerfMs: performance.now(),
      fn: () => {
        room.timers.delete(entry);
        fn();
      },
    };
    if (!room.isPaused) {
      entry.handle = setTimeout(entry.fn, entry.remainingMs);
    }
    room.timers.add(entry);
  }

  private setRoomPaused(room: Room, paused: boolean): void {
    if (room.isPaused === paused) return;
    const nowPerf = performance.now();
    room.isPaused = paused;

    if (paused) {
      this.stopTickLoop(room);
      for (const entry of room.timers) {
        if (entry.handle !== null) {
          clearTimeout(entry.handle);
          entry.handle = null;
          entry.remainingMs = Math.max(1, entry.remainingMs - (nowPerf - entry.startedAtPerfMs));
        }
      }
      if (room.phase === 'playing' && room.sim) {
        this.broadcast(room, {
          type: 'game_state',
          snapshot: {
            serverTime: room.simClockMs,
            round: room.round,
            cycles: Array.from(room.sim.cycles.values(), serializeCycleState),
          },
        });
      }
    } else {
      for (const entry of room.timers) {
        if (entry.handle === null) {
          entry.startedAtPerfMs = nowPerf;
          entry.handle = setTimeout(entry.fn, entry.remainingMs);
        }
      }
      if (room.phase === 'playing' && room.sim) {
        room.lastTickPerfMs = nowPerf;
        this.broadcast(room, {
          type: 'game_state',
          snapshot: {
            serverTime: room.simClockMs,
            round: room.round,
            cycles: Array.from(room.sim.cycles.values(), serializeCycleState),
          },
        });
        room.tickInterval = setInterval(() => {
          this.tickRoom(room);
        }, SERVER_TICK_MS);
      }
    }

    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
  }

  private stopTickLoop(room: Room): void {
    if (room.tickInterval !== null) {
      clearInterval(room.tickInterval);
      room.tickInterval = null;
    }
  }

  private clearRoomTimers(room: Room): void {
    this.stopTickLoop(room);
    for (const entry of room.timers) {
      if (entry.handle !== null) {
        clearTimeout(entry.handle);
        entry.handle = null;
      }
    }
    room.timers.clear();
  }

  private getContext(socket: SocketLike): { room: Room; player: ConnectedPlayer } | null {
    const membership = this.socketMembership.get(socket);
    if (!membership) return null;
    const room = this.rooms.get(membership.roomCode);
    const player = room?.players.get(membership.playerId);
    if (!room || !player) return null;
    return { room, player };
  }

  private generateUniqueCode(): string {
    const randomBuf = new Uint32Array(1);
    for (let attempt = 0; attempt < 100; attempt++) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        crypto.getRandomValues(randomBuf);
        const index = randomBuf[0]! % ROOM_CODE_ALPHABET.length;
        code += ROOM_CODE_ALPHABET.charAt(index);
      }
      if (!this.rooms.has(code)) {
        return code;
      }
    }
    throw new Error('Unable to allocate unique room code');
  }

  private pickNextColor(room: Room): string {
    const used = new Set(Array.from(room.players.values(), (p) => p.color));
    const available = PLAYER_COLORS.find((color) => !used.has(color));
    return available ?? PLAYER_COLORS[room.players.size % PLAYER_COLORS.length]!;
  }

  private sanitizeName(raw: string, fallback: string): string {
    const trimmed = typeof raw === 'string' ? raw.trim().slice(0, 18) : '';
    return trimmed.length > 0 ? trimmed : fallback;
  }

  private toSnapshot(room: Room): RoomStateSnapshot {
    return {
      code: room.code,
      isSolo: room.isSoloOnly,
      isPaused: room.isPaused,
      phase: room.phase,
      round: room.round,
      winsToVictory: WINS_TO_VICTORY,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      arenaSize: room.arenaSize,
      winnerIds: room.winnerIds,
      players: Array.from(room.players.values(), ({ socket: _socket, ...summary }) => summary),
    };
  }

  private send(socket: SocketLike, message: ServerMessage): void {
    if (socket.readyState === SOCKET_OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private broadcast(room: Room, message: ServerMessage, excludePlayerId?: string): void {
    const encoded = JSON.stringify(message);
    for (const player of room.players.values()) {
      if (player.id !== excludePlayerId && player.socket.readyState === SOCKET_OPEN) {
        player.socket.send(encoded);
      }
    }
  }
}
