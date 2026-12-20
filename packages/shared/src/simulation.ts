import {
  ARENA_PLAYABLE_HALF,
  BARRIER_SPAWN_BEHIND_OFFSET,
  BARRIER_SPAWN_INTERVAL_GAME_SEC,
  CYCLE_BASE_SPEED,
  CYCLE_COLLIDE_RADIUS,
  CYCLE_TURN_RATE_RAD,
  SIM_SPEED_MULTIPLIER,
  TURBO_COOLDOWN_GAME_SEC,
  TURBO_DURATION_GAME_SEC,
  TURBO_INITIAL_COOLDOWN_GAME_SEC,
  TURBO_SPEED_MULTIPLIER,
} from './constants.js';
import type { BarrierPoint, CycleState, EliminationReason } from './protocol.js';

export interface CycleKinematics {
  x: number;
  z: number;
  heading: number;
  targetYaw: number;
  boosting: boolean;
  boostRemaining: number;
  boostCooldown: number;
}

export interface SimCycle extends CycleState {
  prevX: number;
  prevZ: number;
  nextBarrierTimer: number; // game-seconds until next barrier spawns
  boostRequested: boolean;
  lastInputSeq: number;
}

export interface SimCollision {
  victimId: string;
  killerId: string | null;
  reason: EliminationReason;
}

export interface RoundSimulation {
  cycles: Map<string, SimCycle>;
  barriers: BarrierPoint[];
  nextBarrierId: number;
  active: boolean;
}

export function normalizeAngle(angle: number): number {
  let a = angle % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * Computes shortest signed angular delta from `from` to `to` in [-PI, PI].
 */
export function shortestAngleDelta(from: number, to: number): number {
  return normalizeAngle(to - from);
}

/**
 * Minimum squared distance from point (px, pz) to line segment (ax, az)-(bx, bz).
 */
export function distSqPointToSegment(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq === 0) {
    const ex = px - ax;
    const ez = pz - az;
    return ex * ex + ez * ez;
  }
  let t = ((px - ax) * dx + (pz - az) * dz) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * dx;
  const cz = az + t * dz;
  const ex = px - cx;
  const ez = pz - cz;
  return ex * ex + ez * ez;
}

/**
 * Advances a single cycle's deterministic kinematics (boost timers, turning, and forward motion)
 * by `dtRealSec` real seconds. Shared by the authoritative server tick and client-side prediction.
 */
export function stepCycleKinematics(
  cycle: CycleKinematics,
  dtRealSec: number,
  boostRequested = false,
): void {
  if (dtRealSec <= 0) return;

  const dtGame = dtRealSec * SIM_SPEED_MULTIPLIER;

  // Tick down boost cooldown
  if (cycle.boostCooldown > 0) {
    cycle.boostCooldown = Math.max(0, cycle.boostCooldown - dtGame);
  }

  // Activate Turbo Boost if requested and off cooldown
  if (boostRequested && cycle.boostCooldown <= 0) {
    cycle.boosting = true;
    cycle.boostRemaining = TURBO_DURATION_GAME_SEC;
    cycle.boostCooldown = TURBO_COOLDOWN_GAME_SEC;
  }

  // Tick down active boost duration
  if (cycle.boosting) {
    cycle.boostRemaining -= dtGame;
    if (cycle.boostRemaining <= 0) {
      cycle.boosting = false;
      cycle.boostRemaining = 0;
    }
  }

  // Turn smoothly toward targetYaw at max angular turn rate
  const deltaAngle = shortestAngleDelta(cycle.heading, cycle.targetYaw);
  const maxTurn = CYCLE_TURN_RATE_RAD * dtGame;
  if (Math.abs(deltaAngle) <= maxTurn) {
    cycle.heading = normalizeAngle(cycle.targetYaw);
  } else {
    cycle.heading = normalizeAngle(cycle.heading + Math.sign(deltaAngle) * maxTurn);
  }

  // Advance forward continuously
  const speed = cycle.boosting ? CYCLE_BASE_SPEED * TURBO_SPEED_MULTIPLIER : CYCLE_BASE_SPEED;
  cycle.x += Math.cos(cycle.heading) * speed * dtGame;
  cycle.z += Math.sin(cycle.heading) * speed * dtGame;
}

/**
 * Creates a fresh round simulation with players spawned evenly on a ring
 * around center facing outward, with Turbo Boost starting at 50% cooldown.
 */
export function createRoundSimulation(playerIds: string[]): RoundSimulation {
  const cycles = new Map<string, SimCycle>();
  const count = Math.max(playerIds.length, 1);
  const radius = Math.max(count * 0.5, 1.5);
  const angleStep = (Math.PI * 2) / count;

  // Shuffle spawn slots randomly each round
  const shuffled = [...playerIds];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }

  shuffled.forEach((playerId, idx) => {
    const face = normalizeAngle((idx + 1) * angleStep);
    const x = Math.cos(face) * radius;
    const z = Math.sin(face) * radius;
    cycles.set(playerId, {
      playerId,
      x,
      z,
      prevX: x,
      prevZ: z,
      heading: face,
      targetYaw: face,
      alive: true,
      boosting: false,
      boostRemaining: 0,
      boostCooldown: TURBO_INITIAL_COOLDOWN_GAME_SEC,
      nextBarrierTimer: BARRIER_SPAWN_INTERVAL_GAME_SEC,
      boostRequested: false,
      lastInputSeq: 0,
    });
  });

  return {
    cycles,
    barriers: [],
    nextBarrierId: 1,
    active: false,
  };
}

export interface StepResult {
  newBarriers: BarrierPoint[];
  collisions: SimCollision[];
}

/**
 * Advances the simulation by `dtRealSec` real seconds.
 */
export function stepSimulation(sim: RoundSimulation, dtRealSec: number): StepResult {
  const newBarriers: BarrierPoint[] = [];
  const collisions: SimCollision[] = [];

  if (!sim.active || dtRealSec <= 0) {
    return { newBarriers, collisions };
  }

  const dtGame = dtRealSec * SIM_SPEED_MULTIPLIER;
  const collideRadSq = CYCLE_COLLIDE_RADIUS * CYCLE_COLLIDE_RADIUS;
  const aliveList: SimCycle[] = [];

  // 1. Update boost timers, turning, and forward motion for all living cycles
  for (const cycle of sim.cycles.values()) {
    if (!cycle.alive) continue;
    aliveList.push(cycle);

    cycle.prevX = cycle.x;
    cycle.prevZ = cycle.z;

    const boostRequested = cycle.boostRequested;
    cycle.boostRequested = false;
    stepCycleKinematics(cycle, dtRealSec, boostRequested);
  }

  // 2. Check collisions (border, head-on cycle collisions, and barrier collisions)
  const eliminatedThisTick = new Map<string, SimCollision>();

  for (const cycle of aliveList) {
    // Arena border check (outside playable interior [-35.75, +35.75])
    if (
      Math.abs(cycle.x) > ARENA_PLAYABLE_HALF ||
      Math.abs(cycle.z) > ARENA_PLAYABLE_HALF
    ) {
      eliminatedThisTick.set(cycle.playerId, {
        victimId: cycle.playerId,
        killerId: null,
        reason: 'border',
      });
      continue;
    }

    // Cycle-to-cycle collision (head-on crash eliminates both cycles)
    let hitCycle: SimCycle | null = null;
    for (const other of aliveList) {
      if (other.playerId === cycle.playerId) continue;
      const dSq = distSqPointToSegment(
        other.x,
        other.z,
        cycle.prevX,
        cycle.prevZ,
        cycle.x,
        cycle.z,
      );
      if (dSq <= collideRadSq) {
        hitCycle = other;
        break;
      }
    }

    if (hitCycle) {
      eliminatedThisTick.set(cycle.playerId, {
        victimId: cycle.playerId,
        killerId: hitCycle.playerId,
        reason: 'head_on',
      });
      if (!eliminatedThisTick.has(hitCycle.playerId)) {
        eliminatedThisTick.set(hitCycle.playerId, {
          victimId: hitCycle.playerId,
          killerId: cycle.playerId,
          reason: 'head_on',
        });
      }
      continue;
    }

    // Swept segment-to-point check against all arena barriers
    for (let i = 0; i < sim.barriers.length; i++) {
      const b = sim.barriers[i]!;
      const dSq = distSqPointToSegment(
        b.x,
        b.z,
        cycle.prevX,
        cycle.prevZ,
        cycle.x,
        cycle.z,
      );
      if (dSq <= collideRadSq) {
        eliminatedThisTick.set(cycle.playerId, {
          victimId: cycle.playerId,
          killerId: b.ownerId === cycle.playerId ? null : b.ownerId,
          reason: b.ownerId === cycle.playerId ? 'self_barrier' : 'enemy_barrier',
        });
        break;
      }
    }
  }

  // Apply eliminations
  for (const col of eliminatedThisTick.values()) {
    const victim = sim.cycles.get(col.victimId);
    if (victim && victim.alive) {
      victim.alive = false;
      victim.boosting = false;
      victim.boostRemaining = 0;
      collisions.push(col);
    }
  }

  // 3. Spawn trail barriers for surviving cycles on the 0.375 sim-sec cadence
  for (const cycle of aliveList) {
    if (!cycle.alive) continue;

    cycle.nextBarrierTimer -= dtGame;
    while (cycle.nextBarrierTimer <= 0) {
      cycle.nextBarrierTimer += BARRIER_SPAWN_INTERVAL_GAME_SEC;
      // Place barrier 0.26 units directly behind the cycle's current position
      const behindAngle = normalizeAngle(cycle.heading + Math.PI);
      const bx = cycle.x + Math.cos(behindAngle) * BARRIER_SPAWN_BEHIND_OFFSET;
      const bz = cycle.z + Math.sin(behindAngle) * BARRIER_SPAWN_BEHIND_OFFSET;
      const barrier: BarrierPoint = {
        id: sim.nextBarrierId++,
        ownerId: cycle.playerId,
        x: bx,
        z: bz,
        angle: behindAngle,
      };
      sim.barriers.push(barrier);
      newBarriers.push(barrier);
    }
  }

  return { newBarriers, collisions };
}

export function serializeCycleState(cycle: SimCycle): CycleState {
  return {
    playerId: cycle.playerId,
    x: cycle.x,
    z: cycle.z,
    heading: cycle.heading,
    targetYaw: cycle.targetYaw,
    alive: cycle.alive,
    boosting: cycle.boosting,
    boostRemaining: cycle.boostRemaining,
    boostCooldown: cycle.boostCooldown,
    lastInputSeq: cycle.lastInputSeq,
  };
}
