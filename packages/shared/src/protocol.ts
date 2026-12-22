import { PLAYER_COLORS } from './constants.js';

export const VEHICLES = {
  classic: 'Classic',
  viper: 'Viper',
  manta: 'Manta',
  hammerhead: 'Hammerhead',
} as const;
export type VehicleId = keyof typeof VEHICLES;
export type VehicleAccess = {
  readonly [Id in VehicleId]: Id extends 'classic'
    ? 'available'
    : 'available' | 'purchase_required' | 'unavailable';
};

// New catalog entries need an explicit default. Classic is always the starting vehicle.
export const DEFAULT_VEHICLE_ACCESS: VehicleAccess = {
  classic: 'available',
  viper: 'available',
  manta: 'available',
  hammerhead: 'available',
};

export type RoomPhase = 'lobby' | 'countdown' | 'playing' | 'round_over' | 'match_over';

export interface PlayerSummary {
  id: string;
  name: string;
  color: string;
  vehicleId: VehicleId;
  isHost: boolean;
  isReady: boolean;
  isAlive: boolean;
  score: number;
}

export interface RoomStateSnapshot {
  code: string;
  isSolo: boolean;
  isPaused: boolean;
  phase: RoomPhase;
  round: number;
  winsToVictory: number;
  players: PlayerSummary[];
  maxPlayers: number;
  arenaSize: number;
  winnerIds: string[];
  expiryWarning?: boolean;
}

export interface CycleState {
  playerId: string;
  x: number;
  z: number;
  heading: number; // actual cycle facing angle (radians)
  targetYaw: number; // player's desired camera/steering angle (radians)
  alive: boolean;
  boosting: boolean;
  boostRemaining: number; // game-seconds remaining in active boost
  boostCooldown: number; // game-seconds until Turbo Boost is ready again (0 = ready)
  lastInputSeq?: number; // highest player_input seq processed by server for this cycle
}

export interface BarrierPoint {
  id: number;
  ownerId: string;
  x: number;
  z: number;
  angle: number;
}

export type EliminationReason = 'border' | 'self_barrier' | 'enemy_barrier' | 'head_on';

export interface EliminationEvent {
  victimId: string;
  killerId: string | null;
  reason: EliminationReason;
  message: string;
}

export interface GameFrameSnapshot {
  serverTime: number;
  round: number;
  cycles: CycleState[];
}

export type ClientMessage =
  | { type: 'create_room'; playerName: string }
  | { type: 'start_solo'; playerName: string }
  | { type: 'join_room'; code: string; playerName: string }
  | { type: 'set_color'; color: string }
  | { type: 'set_vehicle'; vehicleId: VehicleId }
  | { type: 'set_ready'; ready: boolean }
  | { type: 'start_game' }
  | { type: 'set_paused'; paused: boolean }
  | { type: 'return_to_lobby' }
  | { type: 'leave_room' }
  | { type: 'extend_lobby' }
  | { type: 'player_input'; seq?: number; targetYaw: number; boostPressed: boolean }
  | { type: 'ping'; clientTime: number };

export type ServerMessage =
  | {
      type: 'room_joined';
      playerId: string;
      room: RoomStateSnapshot;
      vehicleAccess?: VehicleAccess;
    }
  | { type: 'room_updated'; room: RoomStateSnapshot; notice?: string }
  | { type: 'room_left'; reason?: string }
  | {
      type: 'round_started';
      round: number;
      countdownSeconds: number;
      cycles: CycleState[];
      barriers: BarrierPoint[];
    }
  | { type: 'countdown_tick'; value: number | 'GO' }
  | { type: 'game_state'; snapshot: GameFrameSnapshot }
  | { type: 'barriers_spawned'; barriers: BarrierPoint[] }
  | { type: 'player_eliminated'; event: EliminationEvent }
  | {
      type: 'round_ended';
      round: number;
      winnerId: string | null;
      winnerName: string | null;
      matchWinnerIds: string[];
    }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong'; clientTime: number; serverTime: number };

export const MAX_CLIENT_MESSAGE_BYTES = 2048;
const utf8 = new TextEncoder();

/**
 * Strictly validates an untrusted WebSocket JSON string against the ClientMessage schema.
 * Returns null for oversized, malformed, non-object, unknown-type, or mistyped payloads.
 */
export function parseClientMessage(raw: string): ClientMessage | null {
  // At most three UTF-8 bytes per UTF-16 code unit. Ordinary gameplay
  // messages never need a second encoding pass on either transport.
  if (
    raw.length === 0 ||
    raw.length > MAX_CLIENT_MESSAGE_BYTES ||
    (raw.length * 3 > MAX_CLIENT_MESSAGE_BYTES && utf8.encode(raw).length > MAX_CLIENT_MESSAGE_BYTES)
  ) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  switch (obj.type) {
    case 'create_room':
      return typeof obj.playerName === 'string'
        ? { type: 'create_room', playerName: obj.playerName }
        : null;
    case 'start_solo':
      return typeof obj.playerName === 'string'
        ? { type: 'start_solo', playerName: obj.playerName }
        : null;
    case 'join_room':
      return typeof obj.code === 'string' && typeof obj.playerName === 'string'
        ? { type: 'join_room', code: obj.code, playerName: obj.playerName }
        : null;
    case 'set_color': {
      const color = PLAYER_COLORS.find((hex) => hex === obj.color);
      return color ? { type: 'set_color', color } : null;
    }
    case 'set_vehicle':
      return typeof obj.vehicleId === 'string' && Object.hasOwn(VEHICLES, obj.vehicleId)
        ? { type: 'set_vehicle', vehicleId: obj.vehicleId as VehicleId }
        : null;
    case 'set_ready':
      return typeof obj.ready === 'boolean' ? { type: 'set_ready', ready: obj.ready } : null;
    case 'start_game':
      return { type: 'start_game' };
    case 'set_paused':
      return typeof obj.paused === 'boolean' ? { type: 'set_paused', paused: obj.paused } : null;
    case 'return_to_lobby':
      return { type: 'return_to_lobby' };
    case 'leave_room':
      return { type: 'leave_room' };
    case 'extend_lobby':
      return { type: 'extend_lobby' };
    case 'player_input': {
      if (
        typeof obj.targetYaw !== 'number' ||
        !Number.isFinite(obj.targetYaw) ||
        typeof obj.boostPressed !== 'boolean'
      ) {
        return null;
      }
      if (obj.seq !== undefined) {
        if (typeof obj.seq !== 'number' || !Number.isInteger(obj.seq) || obj.seq < 0) {
          return null;
        }
        return {
          type: 'player_input',
          seq: obj.seq,
          targetYaw: obj.targetYaw,
          boostPressed: obj.boostPressed,
        };
      }
      return {
        type: 'player_input',
        targetYaw: obj.targetYaw,
        boostPressed: obj.boostPressed,
      };
    }
    case 'ping':
      return typeof obj.clientTime === 'number' && Number.isFinite(obj.clientTime)
        ? { type: 'ping', clientTime: obj.clientTime }
        : null;
    default:
      return null;
  }
}
