export type RoomPhase = 'lobby' | 'countdown' | 'playing' | 'round_over' | 'match_over';

export interface PlayerSummary {
  id: string;
  name: string;
  color: string;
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
  | { type: 'set_ready'; ready: boolean }
  | { type: 'start_game' }
  | { type: 'set_paused'; paused: boolean }
  | { type: 'return_to_lobby' }
  | { type: 'leave_room' }
  | { type: 'player_input'; seq?: number; targetYaw: number; boostPressed: boolean }
  | { type: 'ping'; clientTime: number };

export type ServerMessage =
  | { type: 'room_joined'; playerId: string; room: RoomStateSnapshot }
  | { type: 'room_updated'; room: RoomStateSnapshot }
  | { type: 'room_left' }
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
