import {
  ARENA_VISUAL_SIZE,
  DEFAULT_VEHICLE_ACCESS,
  type VehicleAccess,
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
  parseClientMessage,
  serializeCycleState,
  stepSimulation,
  type EliminationEvent,
  type PlayerSummary,
  type RoomPhase,
  type RoomStateSnapshot,
  type RoundSimulation,
  type ServerMessage,
  type SimCollision,
} from './index.js';
import { actionFor, MessageLimits } from './messageLimits.js';
import { UsageMonitor, type UsageSummary } from './usage.js';

const encoder = new TextEncoder();

// Server-generated cycle snapshots and barriers contain only ASCII numbers,
// keys and IDs. Measure other payloads once per broadcast, including Unicode names.
function payloadBytes(message: ServerMessage, encoded: string): number {
  return message.type === 'game_state' || message.type === 'barriers_spawned'
    ? encoded.length
    : encoder.encode(encoded).length;
}

const SOCKET_OPEN = 1;

export const DEFAULT_ROOM_LIFECYCLE = {
  unassignedTimeoutMs: 10_000,
  unresponsiveTimeoutMs: 60_000,
  lobbyTimeoutMs: 10 * 60_000,
  postMatchTimeoutMs: 5 * 60_000,
  pausedTestDriveTimeoutMs: 5 * 60_000,
  warningMs: 60_000,
};

export type RoomLifecycleSettings = typeof DEFAULT_ROOM_LIFECYCLE;

interface Connection {
  vehicleAccess: VehicleAccess;
  limits: ReturnType<MessageLimits['connect']>;
  close: (reason: string) => void;
  lastSeenAt: number;
  unassignedSince: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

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
  expiryTimer: ReturnType<typeof setTimeout> | null;
  expiresAt: number | null;
  expiryWarning: boolean;
}

export class RoomManager {
  private readonly messageLimits = new MessageLimits();
  private readonly rooms = new Map<string, Room>();
  private readonly connections = new Map<SocketLike, Connection>();
  private readonly lifecycle: RoomLifecycleSettings;
  private readonly socketMembership = new Map<SocketLike, { roomCode: string; playerId: string }>();

  private readonly usage?: UsageMonitor;

  constructor(
    settings: Partial<RoomLifecycleSettings> = {},
    reportUsage?: (summary: UsageSummary) => void,
  ) {
    this.lifecycle = { ...DEFAULT_ROOM_LIFECYCLE, ...settings };
    if (reportUsage) {
      this.usage = new UsageMonitor(() => {
        let activeMatches = 0;
        for (const room of this.rooms.values()) {
          if (room.phase !== 'lobby' && room.phase !== 'match_over') activeMatches++;
        }
        return { ...this.getStats(), connections: this.connections.size, activeMatches };
      }, reportUsage);
    }
  }

  registerConnection(
    socket: SocketLike,
    close: Connection['close'],
    address: string,
    tabId?: string | null,
    // Resolved by the server, independent of client messages and the untrusted tab ID.
    vehicleAccess: VehicleAccess = DEFAULT_VEHICLE_ACCESS,
  ): void {
    if (this.connections.has(socket)) return;
    const now = Date.now();
    const connection: Connection = {
      vehicleAccess,
      limits: this.messageLimits.connect(address, tabId),
      close,
      lastSeenAt: now,
      unassignedSince: now,
      timer: null,
    };
    this.connections.set(socket, connection);
    this.usage?.connected(now, this.connections.size);
    this.scheduleConnectionCheck(socket, connection);
  }

  /** Both transports submit text here, or null for unsupported binary data. */
  handleMessage(socket: SocketLike, raw: string | null): void {
    const connection = this.connections.get(socket);
    if (!connection || socket.readyState !== SOCKET_OPEN) return;
    const { limits } = connection;
    const counts = this.usage?.counts;
    if (counts) counts.incomingMessages++;
    const now = Date.now();

    // Limit the complete stream before JSON parsing, including malformed messages.
    if (!limits.allow('overall', now)) {
      if (counts) counts.rateLimitedMessages++;
      if (!limits.tolerateExcess(now)) {
        if (counts) counts.abuseDisconnects++;
        this.closeConnection(socket, 'Too many messages.');
      }
      return;
    }
    const message = raw === null ? null : parseClientMessage(raw);
    if (!message) {
      if (counts) counts.invalidMessages++;
      if (!limits.allow('invalid', now)) {
        if (counts) counts.abuseDisconnects++;
        this.closeConnection(socket, 'Too many invalid messages.');
      } else {
        this.send(socket, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Malformed message payload.',
        });
      }
      return;
    }

    const action = actionFor(message.type);
    if (!limits.allow(action, now)) {
      if (counts) counts.rateLimitedMessages++;
      if (!limits.tolerateExcess(now)) {
        if (counts) counts.abuseDisconnects++;
        this.closeConnection(socket, 'Too many messages.');
      } else if (action !== 'player_input' && action !== 'ping' && limits.notify(now)) {
        this.send(socket, {
          type: 'error',
          code: 'RATE_LIMITED',
          message: 'Too many attempts. Please wait before trying again.',
        });
      }
      return;
    }
    if (!this.recordMessage(socket, now)) return;

    switch (message.type) {
      case 'create_room':
        return this.createRoom(socket, message.playerName);
      case 'start_solo':
        return this.send(socket, {
          type: 'error',
          code: 'SOLO_LOCAL_ONLY',
          message: 'Solo practice runs locally. Refresh the game to continue.',
        });
      case 'join_room':
        return this.joinRoom(socket, message.code, message.playerName);
      case 'set_color':
      case 'set_vehicle': {
        const ctx = this.getContext(socket);
        if (!ctx || ctx.room.phase !== 'lobby') return;
        if (message.type === 'set_color') {
          if (ctx.player.color === message.color) return;
          for (const player of ctx.room.players.values()) {
            if (player.color === message.color) {
              return this.send(socket, {
                type: 'error',
                code: 'COLOR_TAKEN',
                message: 'Another rider just picked that color. Choose an available one.',
              });
            }
          }
          ctx.player.color = message.color;
        } else {
          if (connection.vehicleAccess[message.vehicleId] !== 'available') {
            return this.send(socket, {
              type: 'error',
              code: 'VEHICLE_LOCKED',
              message: 'This vehicle is locked. Choose an available vehicle.',
            });
          }
          if (ctx.player.vehicleId === message.vehicleId) return;
          ctx.player.vehicleId = message.vehicleId;
        }
        this.refreshRoomExpiry(ctx.room);
        return this.broadcast(ctx.room, { type: 'room_updated', room: this.toSnapshot(ctx.room) });
      }
      case 'set_ready':
        return this.setReady(socket, message.ready);
      case 'extend_lobby':
        return this.extendLobby(socket);
      case 'start_game':
        return this.startGame(socket);
      case 'set_paused':
        return this.setPaused(socket, message.paused);
      case 'return_to_lobby':
        return this.returnToLobby(socket);
      case 'leave_room':
        return this.leaveRoom(socket);
      case 'player_input':
        return this.handlePlayerInput(socket, message.targetYaw, message.boostPressed, message.seq);
      case 'ping':
        return this.send(socket, { type: 'pong', clientTime: message.clientTime, serverTime: now });
    }
  }

  /** Called only for valid incoming client messages. Pings affect connection health alone. */
  recordMessage(socket: SocketLike, now = Date.now()): boolean {
    const connection = this.connections.get(socket);
    if (!connection) return false;
    if (this.expireConnectionIfDue(socket, connection)) return false;
    const room = this.getContext(socket)?.room;
    if (room && this.expireRoomIfDue(room)) return false;
    connection.lastSeenAt = now;
    return true;
  }

  disconnectConnection(socket: SocketLike): void {
    const connection = this.connections.get(socket);
    if (connection) {
      if (connection.timer !== null) clearTimeout(connection.timer);
      connection.limits.release();
      this.connections.delete(socket);
    }
    this.leaveCurrentRoom(socket);
  }

  createRoom(socket: SocketLike, rawName: string): void {
    this.leaveCurrentRoom(socket);

    const code = this.generateUniqueCode();
    const playerId = crypto.randomUUID();
    const player: ConnectedPlayer = {
      id: playerId,
      name: this.sanitizeName(rawName, 'Host'),
      color: PLAYER_COLORS[0],
      isHost: true,
      vehicleId: 'classic',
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
      expiryTimer: null,
      expiresAt: null,
      expiryWarning: false,
    };

    this.rooms.set(code, room);
    if (this.usage) this.usage.counts.roomsCreated++;
    this.assignPlayer(socket, room, playerId);
    this.refreshRoomExpiry(room);

    this.send(socket, {
      type: 'room_joined',
      vehicleAccess: this.connections.get(socket)?.vehicleAccess,
      playerId,
      room: this.toSnapshot(room),
    });
  }

  startSolo(socket: SocketLike, rawName: string): void {
    this.leaveCurrentRoom(socket);

    const code = this.generateUniqueCode();
    const playerId = `solo-${code}`;
    const player: ConnectedPlayer = {
      id: playerId,
      name: this.sanitizeName(rawName, 'Rider'),
      color: PLAYER_COLORS[0],
      isHost: true,
      vehicleId: 'classic',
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
      expiryTimer: null,
      expiresAt: null,
      expiryWarning: false,
    };

    this.rooms.set(code, room);
    this.assignPlayer(socket, room, playerId);

    this.send(socket, {
      type: 'room_joined',
      vehicleAccess: this.connections.get(socket)?.vehicleAccess,
      playerId,
      room: this.toSnapshot(room),
    });

    this.startNextRound(room);
  }

  joinRoom(socket: SocketLike, rawCode: string, rawName: string): void {
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    const room = this.rooms.get(code);
    if (!room || room.isSoloOnly || this.expireRoomIfDue(room)) {
      this.send(socket, {
        type: 'error',
        code: 'ROOM_NOT_FOUND',
        message: `Room "${code}" does not exist.`,
      });
      return;
    }

    const existingPlayer = this.getContext(socket);
    if (existingPlayer?.room === room) return;

    const color = this.pickNextColor(room);
    if (room.players.size >= MAX_PLAYERS_PER_ROOM || !color) {
      this.send(socket, {
        type: 'error',
        code: 'ROOM_FULL',
        message: `Room "${code}" is full (${MAX_PLAYERS_PER_ROOM} players max).`,
      });
      return;
    }

    this.leaveCurrentRoom(socket);
    const playerId = crypto.randomUUID();
    const inActiveRound = room.phase === 'countdown' || room.phase === 'playing';
    const player: ConnectedPlayer = {
      id: playerId,
      name: this.sanitizeName(rawName, `Player ${room.players.size + 1}`),
      color,
      isHost: false,
      vehicleId: 'classic',
      isReady: false,
      isAlive: !inActiveRound,
      score: 0,
      socket,
    };

    room.players.set(playerId, player);
    this.assignPlayer(socket, room, playerId);
    if (room.phase === 'lobby' || room.phase === 'match_over') this.refreshRoomExpiry(room);

    // Auto-resume if host had paused a 1-player lobby test drive before a friend joined
    if (room.isPaused) {
      this.setRoomPaused(room, false);
    }

    const snapshot = this.toSnapshot(room);
    this.send(socket, {
      type: 'room_joined',
      vehicleAccess: this.connections.get(socket)?.vehicleAccess,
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
    if (!ctx || ctx.room.phase !== 'lobby' || ctx.player.isReady === ready) return;

    ctx.player.isReady = ready;
    this.refreshRoomExpiry(ctx.room);
    this.broadcast(ctx.room, { type: 'room_updated', room: this.toSnapshot(ctx.room) });
  }

  extendLobby(socket: SocketLike): void {
    const ctx = this.getContext(socket);
    if (!ctx || !ctx.room.expiryWarning) return;
    const { room } = ctx;
    if (room.phase !== 'lobby' && room.phase !== 'match_over') return;
    if (this.expireRoomIfDue(room)) return;
    this.refreshRoomExpiry(room);
    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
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

    if (this.usage) this.usage.counts.matchesStarted++;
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
    if (room.phase === 'lobby') return;
    this.resetToLobby(room);
  }

  private resetToLobby(room: Room, notice?: string): void {
    this.clearRoomTimers(room);
    room.isPaused = false;
    room.phase = 'lobby';
    room.sim = null;
    room.isSoloPractice = false;
    room.round = 0;
    room.winnerIds = [];
    for (const p of room.players.values()) {
      p.score = 0;
      p.isAlive = true;
      p.isReady = p.isHost;
    }

    this.refreshRoomExpiry(room);
    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room), notice });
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

    if (this.usage) this.usage.counts.gameplayInputs++;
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

    this.unassignPlayer(socket);
    const room = this.rooms.get(membership.roomCode);
    if (!room) return;

    const departing = room.players.get(membership.playerId);
    room.players.delete(membership.playerId);

    if (room.players.size === 0) {
      this.destroyRoom(room);
      return;
    }

    if (departing?.isHost) {
      const nextHost = room.players.values().next().value;
      if (nextHost) {
        nextHost.isHost = true;
        nextHost.isReady = true;
      }
    }

    // A departing rider can leave a countdown or active round with no participants.
    const cycle = room.sim?.cycles.get(membership.playerId);
    if (cycle?.alive) {
      cycle.alive = false;
      cycle.boosting = false;
    }

    const livingRiders = Array.from(room.sim?.cycles.values() ?? []).filter((c) => c.alive).length;
    if (room.phase === 'countdown' && livingRiders < (room.isSoloPractice ? 1 : 2)) {
      this.resetToLobby(room, 'The round was cancelled because riders left during the countdown.');
      return;
    }
    if (room.phase === 'playing' && livingRiders === 0) {
      this.resetToLobby(room, 'The other riders left. You can start again when ready.');
      return;
    }
    if (room.phase === 'round_over' && !room.isSoloPractice && room.players.size < 2) {
      this.resetToLobby(room, 'The other riders left. You can start again when ready.');
      return;
    }
    if (room.phase === 'playing' && cycle) this.checkRoundCompletion(room);

    this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
  }

  getStats(): { activeRooms: number; connectedPlayers: number } {
    return {
      activeRooms: this.rooms.size,
      connectedPlayers: this.socketMembership.size,
    };
  }

  private assignPlayer(socket: SocketLike, room: Room, playerId: string): void {
    this.socketMembership.set(socket, { roomCode: room.code, playerId });
    const connection = this.connections.get(socket);
    if (connection) {
      connection.unassignedSince = null;
      this.scheduleConnectionCheck(socket, connection);
    }
  }

  private unassignPlayer(socket: SocketLike): void {
    if (!this.socketMembership.delete(socket)) return;
    const connection = this.connections.get(socket);
    if (connection) {
      connection.unassignedSince = Date.now();
      this.scheduleConnectionCheck(socket, connection);
    }
  }

  private connectionDeadline(connection: Connection): number {
    return connection.unassignedSince === null
      ? connection.lastSeenAt + this.lifecycle.unresponsiveTimeoutMs
      : connection.unassignedSince + this.lifecycle.unassignedTimeoutMs;
  }

  private scheduleConnectionCheck(socket: SocketLike, connection: Connection): void {
    if (connection.timer !== null) clearTimeout(connection.timer);
    const timer = setTimeout(() => {
      if (this.connections.get(socket) !== connection || connection.timer !== timer) return;
      connection.timer = null;
      if (!this.expireConnectionIfDue(socket, connection)) {
        this.scheduleConnectionCheck(socket, connection);
      }
    }, Math.max(0, this.connectionDeadline(connection) - Date.now()));
    connection.timer = timer;
  }

  private expireConnectionIfDue(socket: SocketLike, connection: Connection): boolean {
    if (Date.now() < this.connectionDeadline(connection)) return false;
    const reason = connection.unassignedSince === null
      ? 'Connection timed out because the player stopped responding.'
      : 'Connection timed out while waiting to join a room.';
    if (connection.unassignedSince === null) {
      this.send(socket, { type: 'room_left', reason });
    }
    this.closeConnection(socket, reason);
    return true;
  }

  private closeConnection(socket: SocketLike, reason: string): void {
    const connection = this.connections.get(socket);
    this.disconnectConnection(socket);
    try {
      connection?.close(reason);
    } catch {
      // The transport may already be closed. Its membership and timers are released.
    }
  }

  private refreshRoomExpiry(room: Room): void {
    this.clearRoomExpiry(room);
    if (room.isSoloOnly) return;

    let timeoutMs: number;
    if (room.phase === 'lobby') {
      timeoutMs = this.lifecycle.lobbyTimeoutMs;
    } else if (room.phase === 'match_over') {
      timeoutMs = this.lifecycle.postMatchTimeoutMs;
    } else if (room.isPaused) {
      timeoutMs = this.lifecycle.pausedTestDriveTimeoutMs;
    } else {
      return;
    }
    room.expiresAt = Date.now() + timeoutMs;
    this.scheduleRoomExpiry(room);
  }

  private scheduleRoomExpiry(room: Room): void {
    if (room.expiresAt === null) return;
    const shouldWarn = !room.isPaused && !room.expiryWarning;
    const nextCheck = shouldWarn ? room.expiresAt - this.lifecycle.warningMs : room.expiresAt;
    const timer = setTimeout(() => {
      if (this.rooms.get(room.code) !== room || room.expiryTimer !== timer || room.expiresAt === null) return;
      room.expiryTimer = null;
      if (Date.now() >= room.expiresAt) {
        this.expireRoomIfDue(room);
        return;
      }
      if (shouldWarn && Date.now() >= room.expiresAt - this.lifecycle.warningMs) {
        room.expiryWarning = true;
        this.broadcast(room, { type: 'room_updated', room: this.toSnapshot(room) });
      }
      this.scheduleRoomExpiry(room);
    }, Math.max(0, nextCheck - Date.now()));
    room.expiryTimer = timer;
  }

  private expireRoomIfDue(room: Room): boolean {
    if (room.expiresAt === null || Date.now() < room.expiresAt) return false;
    if (room.isPaused) {
      this.resetToLobby(room, 'The paused test drive expired. You can start again from the lobby.');
      return false;
    }
    this.destroyRoom(room, 'Your room expired due to inactivity.');
    return true;
  }

  private clearRoomExpiry(room: Room): void {
    if (room.expiryTimer !== null) clearTimeout(room.expiryTimer);
    room.expiryTimer = null;
    room.expiresAt = null;
    room.expiryWarning = false;
  }

  private destroyRoom(room: Room, reason?: string): void {
    if (this.rooms.get(room.code) !== room) return;
    this.clearRoomTimers(room);
    this.clearRoomExpiry(room);
    this.rooms.delete(room.code);
    room.sim = null;
    const players = Array.from(room.players.values());
    room.players.clear();
    for (const player of players) {
      this.socketMembership.delete(player.socket);
      if (reason) {
        this.send(player.socket, { type: 'room_left', reason });
        this.closeConnection(player.socket, reason);
      }
    }
  }

  private startNextRound(room: Room): void {
    this.clearRoomTimers(room);

    const playerIds = Array.from(room.players.keys());
    if (playerIds.length === 0) {
      this.destroyRoom(room);
      return;
    }

    room.round += 1;
    room.phase = 'countdown';
    this.refreshRoomExpiry(room);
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
      if (!Array.from(room.sim.cycles.values()).some((cycle) => cycle.alive)) {
        this.resetToLobby(room, 'The round was cancelled because all riders left.');
        return;
      }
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
    const elapsedMs = nowPerf - room.lastTickPerfMs;
    this.usage?.tick(elapsedMs);
    const dtReal = Math.min(elapsedMs / 1000, 0.05);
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

    if (collisions.length > 0) this.checkRoundCompletion(room);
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
      this.refreshRoomExpiry(room);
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
        if (room.phase !== 'round_over') return;
        if (!room.isSoloPractice && room.players.size < 2) {
          this.resetToLobby(room, 'The other riders left. You can start again when ready.');
        } else {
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
        if (!room.timers.delete(entry)) return;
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
    this.refreshRoomExpiry(room);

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

  private pickNextColor(room: Room): string | undefined {
    const used = new Set(Array.from(room.players.values(), (p) => p.color));
    return PLAYER_COLORS.find((color) => !used.has(color));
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
      expiryWarning: room.expiryWarning,
      players: Array.from(room.players.values(), ({ socket: _socket, ...summary }) => summary),
    };
  }

  private send(socket: SocketLike, message: ServerMessage): void {
    const encoded = JSON.stringify(message);
    this.sendEncoded(socket, encoded, this.usage ? payloadBytes(message, encoded) : 0);
  }

  private sendEncoded(socket: SocketLike, encoded: string, bytes: number): void {
    if (socket.readyState !== SOCKET_OPEN) return;
    try {
      socket.send(encoded);
      if (this.usage) {
        this.usage.counts.outgoingMessages++;
        this.usage.counts.outgoingPayloadBytes += bytes;
      }
    } catch {
      // Closing sockets are removed by their transport or connection deadline.
    }
  }

  private broadcast(room: Room, message: ServerMessage, excludePlayerId?: string): void {
    const encoded = JSON.stringify(message);
    const bytes = this.usage ? payloadBytes(message, encoded) : 0;
    for (const player of room.players.values()) {
      if (player.id !== excludePlayerId) this.sendEncoded(player.socket, encoded, bytes);
    }
  }
}
