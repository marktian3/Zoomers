export const ROOM_CODE_LENGTH = 4;
// Excludes visually ambiguous characters (I, O, 0, 1)
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const MAX_PLAYERS_PER_ROOM = 12;
export const SERVER_TICK_RATE = 60;
export const SERVER_TICK_MS = 1000 / SERVER_TICK_RATE;

// Simulation time scale (1.4 simulation seconds per real second)
export const SIM_SPEED_MULTIPLIER = 1.4;

// Arena geometry: 72x72 visual arena with 71.5x71.5 playable interior (half = 35.75)
export const ARENA_VISUAL_SIZE = 72;
export const ARENA_VISUAL_HALF = ARENA_VISUAL_SIZE / 2;
export const ARENA_PLAYABLE_HALF = 35.75;
export const ARENA_FLOOR_TILE_SIZE = 4; // 18x18 floor tile grid

// Cycle physics
export const CYCLE_BASE_SPEED = 5.0; // world units per simulation second (7.0 u/real-sec)
export const CYCLE_TURN_RATE_RAD = (720 * Math.PI) / 180; // rad per simulation second
export const CYCLE_COLLIDE_RADIUS = 0.25;

// Barrier spawning cadence
// Center-to-center spacing: 5.0 * 0.375 = 1.875 units (normal), 10.0 * 0.375 = 3.75 units (boosting)
export const BARRIER_SPAWN_INTERVAL_GAME_SEC = 0.375;
export const BARRIER_SPAWN_BEHIND_OFFSET = CYCLE_COLLIDE_RADIUS + 0.01;
export const BARRIER_RADIUS = 0.125;

// Turbo Boost
export const TURBO_SPEED_MULTIPLIER = 2.0;
export const TURBO_DURATION_GAME_SEC = 3.0;
export const TURBO_COOLDOWN_GAME_SEC = 20.0;
export const TURBO_INITIAL_COOLDOWN_GAME_SEC = 10.0; // Starts 50% charged at round start

// Chase and top-down spectator camera parameters
export const CHASE_CAMERA_DISTANCE = 12.5;
export const CHASE_CAMERA_PITCH_DEG = 15;
export const CHASE_CAMERA_HEIGHT_OFFSET = 1.0;
export const CHASE_CAMERA_SMOOTH_SEC = 0.1;

export const SPECTATE_CAMERA_DISTANCE = 145;
export const SPECTATE_CAMERA_FOV_DEG = 27.8;
export const SPECTATE_DELAY_MS = 1000;
export const SPECTATE_TRANSITION_MS = 1000;

// Match rules: Survival mode, first to 3 wins
export const WINS_TO_VICTORY = 3;
export const ROUND_COUNTDOWN_SECONDS = 3;
export const ROUND_END_PAUSE_MS = 4000;

export const DEFAULT_ARENA_SIZE = ARENA_VISUAL_SIZE;

// High-contrast neon player palette
export const PLAYER_COLORS = [
  '#00f0ff', // Cyan
  '#ff2e4d', // Red
  '#39ff14', // Neon Green
  '#ffe600', // Yellow
  '#ff8c1a', // Orange
  '#b84dff', // Purple
  '#3876ff', // Electric Blue
  '#ff66c4', // Pink
  '#ffffff', // White
  '#00ffa2', // Mint
  '#cc99ff', // Lavender
  '#22cc88', // Emerald
] as const;
