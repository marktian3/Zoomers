import * as THREE from 'three';
import {
  ARENA_FLOOR_TILE_SIZE,
  ARENA_PLAYABLE_HALF,
  ARENA_VISUAL_HALF,
  ARENA_VISUAL_SIZE,
  CHASE_CAMERA_DISTANCE,
  CHASE_CAMERA_HEIGHT_OFFSET,
  CHASE_CAMERA_PITCH_DEG,
  CHASE_CAMERA_SMOOTH_SEC,
  CYCLE_BASE_SPEED,
  CYCLE_TURN_RATE_RAD,
  SIM_SPEED_MULTIPLIER,
  SPECTATE_CAMERA_DISTANCE,
  SPECTATE_CAMERA_FOV_DEG,
  SPECTATE_DELAY_MS,
  SPECTATE_TRANSITION_MS,
  TURBO_SPEED_MULTIPLIER,
  normalizeAngle,
  shortestAngleDelta,
  stepCycleKinematics,
  type BarrierPoint,
  type CycleKinematics,
  type CycleState,
} from '@zoomers/shared';

export type SceneCameraMode = 'lobby' | 'chase' | 'spectate_transition' | 'spectate';

export interface NetTelemetrySnapshot {
  fps: number;
  rxHz: number;
  dtRecvAvgMs: number;
  dtRecvMaxMs: number;
  dtSrvMaxMs: number;
  errPosMax: number;
  errDegMax: number;
  yawLagDeg: number;
  extrapAvgMs: number;
}

interface PendingLocalInput {
  seq: number;
  clientTimeMs: number;
  targetYaw: number;
  boostPressed: boolean;
}

interface VisualCycle {
  playerId: string;
  group: THREE.Group;
  bodyMaterials: THREE.MeshStandardMaterial[];
  flameMesh: THREE.Mesh;
  color: THREE.Color;
  // Smoothed visual state rendered each frame
  x: number;
  z: number;
  heading: number;
  bankRoll: number;
  // Exponentially decaying visual error offset so packet arrivals have zero discontinuity
  errX: number;
  errZ: number;
  errHeading: number;
  errTimeMs: number;
  // Latest authoritative server snapshot for kinematic dead-reckoning / reconciliation
  snapX: number;
  snapZ: number;
  snapHeading: number;
  snapTargetYaw: number;
  snapBoosting: boolean;
  snapBoostRemaining: number;
  snapBoostCooldown: number;
  snapLastInputSeq: number;
  snapServerTimeMs: number;
  moving: boolean;
  alive: boolean;
  boosting: boolean;
  boostRemaining: number;
}

interface ExplosionParticle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
}

const MAX_BARRIERS = 16000;
const MAX_EXTRAPOLATION_SEC = 0.12; // Cap remote dead-reckoning at 120ms if connection stalls
const MAX_LOCAL_PREDICTION_MS = 250; // Cap local prediction + reconciliation lead (RTT + jitter burst)
const MAX_PENDING_INPUTS = 120;
const CHASE_FOV = 46;
const CHASE_PITCH_RAD = (CHASE_CAMERA_PITCH_DEG * Math.PI) / 180;
const CHASE_HORIZ_DIST = CHASE_CAMERA_DISTANCE * Math.cos(CHASE_PITCH_RAD);
const CHASE_VERT_HEIGHT = CHASE_CAMERA_DISTANCE * Math.sin(CHASE_PITCH_RAD);
const SPECTATE_HEIGHT = SPECTATE_CAMERA_DISTANCE + 7; // Slight margin so 72x72 walls stay fully inside 16:9 viewport
const BOOST_TINT_COLOR = new THREE.Color('#80c0ff');

export class ArenaScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly resizeObserver: ResizeObserver;

  private readonly cycles = new Map<string, VisualCycle>();
  private readonly playerColors = new Map<string, string>();
  private readonly explosions: ExplosionParticle[] = [];

  // Instanced barriers (single draw call for thousands of trail barrier panels)
  private readonly barrierMesh: THREE.InstancedMesh;
  private readonly barrierDummy = new THREE.Object3D();
  private readonly barrierColorTmp = new THREE.Color();
  private readonly audioProjTmp = new THREE.Vector3();
  private barrierCount = 0;
  private readonly barrierIds = new Set<number>();

  // Camera state
  private cameraMode: SceneCameraMode = 'lobby';
  private localPlayerId: string | null = null;
  private localYaw = 0;
  private smoothTarget = new THREE.Vector3(0, CHASE_CAMERA_HEIGHT_OFFSET, 0);
  private currentLookAt = new THREE.Vector3(0, 0, 0);
  private lobbyAngle = 0;

  // Death -> top-down spectator camera transition state
  private deathTimestampMs = 0;
  private transitionStartPos = new THREE.Vector3();
  private transitionStartLook = new THREE.Vector3();
  private transitionStartFov = CHASE_FOV;
  private transitionStarted = false;

  // Monotonic server-to-client clock offset for jitter-free kinematic projection
  private serverClockOffsetMs = 0;
  private hasServerClockSync = false;
  private paused = false;
  private pausedAtMs = 0;

  // Client-side prediction & server reconciliation state for local player
  private readonly pendingInputs: PendingLocalInput[] = [];
  private baselineRttMs = 0;
  private hasRttSample = false;

  private animationFrameId: number | null = null;
  private lastFrameMs = performance.now();

  // Optional ?debug=net telemetry (zero work when disabled)
  private netDebugEnabled = false;
  private netFrameCount = 0;
  private netRxCount = 0;
  private netLastRxMs = 0;
  private netLastSrvMs = 0;
  private netDtRecvSumMs = 0;
  private netDtRecvSamples = 0;
  private netDtRecvMaxMs = 0;
  private netDtSrvMaxMs = 0;
  private netErrPosMax = 0;
  private netErrDegMax = 0;
  private netExtrapSumMs = 0;
  private netExtrapSamples = 0;
  private netLastConsumeMs = performance.now();

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x040712, 1);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x040712, 0.0022);

    this.camera = new THREE.PerspectiveCamera(CHASE_FOV, 1, 0.1, 450);
    this.camera.position.set(0, 38, 48);
    this.camera.lookAt(0, 0, 0);

    this.buildArena();

    // Pre-allocate InstancedMesh for thin glowing trail barrier panels
    // (aligned along the cycle's travel direction: length 0.45 along +X, height 0.45 along +Y, width 0.09 along Z)
    const barrierGeo = new THREE.BoxGeometry(0.45, 0.45, 0.09);
    barrierGeo.translate(0, 0.23, 0);
    const barrierMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveIntensity: 0.95,
      roughness: 0.2,
      metalness: 0.1,
      transparent: true,
      opacity: 0.9,
    });
    this.barrierMesh = new THREE.InstancedMesh(barrierGeo, barrierMat, MAX_BARRIERS);
    // Pre-allocate instanceColor and stream both buffers dynamically so spawning segments
    // never triggers a mid-round shader recompile or full 1.2MB static VBO re-upload
    this.barrierMesh.setColorAt(0, this.barrierColorTmp);
    this.barrierMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.barrierMesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    this.barrierMesh.count = 0;
    this.barrierMesh.frustumCulled = false;
    this.scene.add(this.barrierMesh);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.startLoop();
  }

  setLocalPlayer(playerId: string | null): void {
    this.localPlayerId = playerId;
  }

  setNetDebug(enabled: boolean): void {
    this.netDebugEnabled = enabled;
    this.netLastConsumeMs = performance.now();
    this.netLastRxMs = 0;
    this.netLastSrvMs = 0;
  }

  recordLocalInput(seq: number, targetYaw: number, boostPressed: boolean, clientTimeMs: number): void {
    this.pendingInputs.push({
      seq,
      clientTimeMs,
      targetYaw: normalizeAngle(targetYaw),
      boostPressed,
    });
    if (this.pendingInputs.length > MAX_PENDING_INPUTS) {
      this.pendingInputs.splice(0, this.pendingInputs.length - MAX_PENDING_INPUTS);
    }
  }

  recordRttSample(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) return;
    const sample = Math.min(rttMs, 350);
    if (!this.hasRttSample) {
      this.baselineRttMs = sample;
      this.hasRttSample = true;
    } else if (sample < this.baselineRttMs) {
      // Track minimum baseline RTT quickly so jitter spikes don't inflate prediction lead
      this.baselineRttMs += (sample - this.baselineRttMs) * 0.35;
    } else {
      // Drift gently upward if baseline network RTT genuinely increases
      this.baselineRttMs += (sample - this.baselineRttMs) * 0.04;
    }
  }

  consumeNetTelemetry(): NetTelemetrySnapshot {
    const now = performance.now();
    const elapsedSec = Math.max(0.05, (now - this.netLastConsumeMs) / 1000);
    const local = this.localPlayerId ? this.cycles.get(this.localPlayerId) : null;
    const yawLagDeg =
      local && local.alive
        ? (Math.abs(shortestAngleDelta(local.snapHeading, this.localYaw)) * 180) / Math.PI
        : 0;

    const snapshot: NetTelemetrySnapshot = {
      fps: Math.round(this.netFrameCount / elapsedSec),
      rxHz: Math.round(this.netRxCount / elapsedSec),
      dtRecvAvgMs: this.netDtRecvSamples > 0 ? this.netDtRecvSumMs / this.netDtRecvSamples : 0,
      dtRecvMaxMs: this.netDtRecvMaxMs,
      dtSrvMaxMs: this.netDtSrvMaxMs,
      errPosMax: this.netErrPosMax,
      errDegMax: this.netErrDegMax,
      yawLagDeg,
      extrapAvgMs: this.netExtrapSamples > 0 ? this.netExtrapSumMs / this.netExtrapSamples : 0,
    };

    this.netFrameCount = 0;
    this.netRxCount = 0;
    this.netDtRecvSumMs = 0;
    this.netDtRecvSamples = 0;
    this.netDtRecvMaxMs = 0;
    this.netDtSrvMaxMs = 0;
    this.netErrPosMax = 0;
    this.netErrDegMax = 0;
    this.netExtrapSumMs = 0;
    this.netExtrapSamples = 0;
    this.netLastConsumeMs = now;
    return snapshot;
  }

  setPlayerColors(colors: Record<string, string>): void {
    this.playerColors.clear();
    for (const [id, hex] of Object.entries(colors)) {
      this.playerColors.set(id, hex);
      const existing = this.cycles.get(id);
      if (existing) {
        existing.color.set(hex);
      }
    }
  }

  setLocalYaw(yaw: number): void {
    this.localYaw = normalizeAngle(yaw);
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    const nowMs = performance.now();
    this.paused = paused;
    if (paused) {
      this.pausedAtMs = nowMs;
    } else {
      const pauseDurationMs = Math.max(0, nowMs - this.pausedAtMs);
      if (this.deathTimestampMs > 0) {
        this.deathTimestampMs += pauseDurationMs;
      }
      for (const c of this.cycles.values()) {
        c.errTimeMs += pauseDurationMs;
      }
      for (const inp of this.pendingInputs) {
        inp.clientTimeMs += pauseDurationMs;
      }
      this.hasServerClockSync = false;
      this.netLastRxMs = 0;
      this.netLastSrvMs = 0;
      this.lastFrameMs = nowMs;
    }
  }

  enterLobbyView(): void {
    this.paused = false;
    this.cameraMode = 'lobby';
    this.pendingInputs.length = 0;
    this.clearRoundObjects();
  }

  resetRound(cycles: CycleState[], barriers: BarrierPoint[], localIsAlive: boolean): void {
    this.clearRoundObjects();
    this.hasServerClockSync = false;
    this.pendingInputs.length = 0;
    this.netLastRxMs = 0;
    this.netLastSrvMs = 0;

    for (const state of cycles) {
      this.upsertCycle(state, true, 0, performance.now());
    }
    this.addBarriers(barriers);

    const localCycle = this.localPlayerId ? this.cycles.get(this.localPlayerId) : null;
    if (localIsAlive && localCycle && localCycle.alive) {
      this.localYaw = localCycle.heading;
      this.cameraMode = 'chase';
      this.smoothTarget.set(localCycle.x, CHASE_CAMERA_HEIGHT_OFFSET, localCycle.z);
      this.snapChaseCamera(localCycle.x, localCycle.z, this.localYaw);
    } else {
      this.cameraMode = 'spectate';
      this.snapSpectateCamera();
    }
  }

  applyGameState(cycles: CycleState[], serverTimeMs: number): void {
    const clientNowMs = performance.now();
    if (this.netDebugEnabled) {
      this.netRxCount++;
      if (this.netLastRxMs > 0) {
        const dtRecv = clientNowMs - this.netLastRxMs;
        this.netDtRecvSumMs += dtRecv;
        this.netDtRecvSamples++;
        if (dtRecv > this.netDtRecvMaxMs) this.netDtRecvMaxMs = dtRecv;
      }
      if (this.netLastSrvMs > 0 && serverTimeMs > this.netLastSrvMs) {
        const dtSrv = serverTimeMs - this.netLastSrvMs;
        if (dtSrv > this.netDtSrvMaxMs) this.netDtSrvMaxMs = dtSrv;
      }
      this.netLastRxMs = clientNowMs;
      this.netLastSrvMs = serverTimeMs;
    }
    const sampleOffset = serverTimeMs - clientNowMs;
    if (!this.hasServerClockSync || Math.abs(sampleOffset - this.serverClockOffsetMs) > 500) {
      this.serverClockOffsetMs = sampleOffset;
      this.hasServerClockSync = true;
    } else if (sampleOffset > this.serverClockOffsetMs) {
      // Smoothly converge toward tighter upper bound so single fast packets don't step-jump projection
      this.serverClockOffsetMs += (sampleOffset - this.serverClockOffsetMs) * 0.25;
    } else {
      // Gently track slow clock drift or baseline latency shifts without reacting to single-packet jitter
      this.serverClockOffsetMs += (sampleOffset - this.serverClockOffsetMs) * 0.01;
    }

    for (const state of cycles) {
      const existing = this.cycles.get(state.playerId);
      const wasAlive = existing?.alive ?? true;
      this.upsertCycle(state, false, serverTimeMs, clientNowMs);

      if (wasAlive && !state.alive) {
        const hex = this.playerColors.get(state.playerId) ?? '#00f0ff';
        this.spawnExplosion(state.x, state.z, hex);

        if (state.playerId === this.localPlayerId && this.cameraMode === 'chase') {
          this.triggerDeathToSpectate();
        }
      }
    }
  }

  addBarriers(barriers: BarrierPoint[]): void {
    const startIdx = this.barrierCount;
    for (const b of barriers) {
      if (this.barrierCount >= MAX_BARRIERS) break;
      if (this.barrierIds.has(b.id)) continue;
      this.barrierIds.add(b.id);

      const idx = this.barrierCount++;
      this.barrierDummy.position.set(b.x, 0, b.z);
      this.barrierDummy.rotation.set(0, -b.angle, 0);
      this.barrierDummy.scale.set(1, 1, 1);
      this.barrierDummy.updateMatrix();
      this.barrierMesh.setMatrixAt(idx, this.barrierDummy.matrix);

      const hex = this.playerColors.get(b.ownerId) ?? '#00f0ff';
      this.barrierColorTmp.set(hex);
      this.barrierMesh.setColorAt(idx, this.barrierColorTmp);
    }

    const addedCount = this.barrierCount - startIdx;
    if (addedCount > 0) {
      this.barrierMesh.count = this.barrierCount;
      this.barrierMesh.instanceMatrix.addUpdateRange(startIdx * 16, addedCount * 16);
      this.barrierMesh.instanceMatrix.needsUpdate = true;
      if (this.barrierMesh.instanceColor) {
        this.barrierMesh.instanceColor.addUpdateRange(startIdx * 3, addedCount * 3);
        this.barrierMesh.instanceColor.needsUpdate = true;
      }
    }
  }

  triggerDeathToSpectate(): void {
    if (this.cameraMode === 'spectate' || this.cameraMode === 'spectate_transition') return;
    this.cameraMode = 'spectate_transition';
    this.deathTimestampMs = performance.now();
    this.transitionStarted = false;
  }

  getRelativeAudioPosition(playerId: string): { pan: number; distanceNorm: number } {
    const target = this.cycles.get(playerId);
    if (!target) {
      return { pan: 0, distanceNorm: 0.45 };
    }

    this.audioProjTmp.set(target.x, 0.5, target.z).project(this.camera);
    const pan = Math.max(-0.75, Math.min(0.75, this.audioProjTmp.x * 0.75));

    const anchor = this.localPlayerId ? this.cycles.get(this.localPlayerId) : null;
    const refX = anchor && anchor.alive ? anchor.x : 0;
    const refZ = anchor && anchor.alive ? anchor.z : 0;
    const dist = Math.hypot(target.x - refX, target.z - refZ);
    const distanceNorm = Math.max(0, Math.min(1, dist / ARENA_VISUAL_SIZE));
    return { pan, distanceNorm };
  }

  dispose(): void {
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    this.clearRoundObjects();
    this.resizeObserver.disconnect();
    this.renderer.dispose();
  }

  private clearRoundObjects(): void {
    for (const c of this.cycles.values()) {
      this.scene.remove(c.group);
    }
    this.cycles.clear();

    for (const p of this.explosions) {
      this.scene.remove(p.mesh);
    }
    this.explosions.length = 0;

    this.barrierCount = 0;
    this.barrierIds.clear();
    this.barrierMesh.count = 0;
  }

  private upsertCycle(
    state: CycleState,
    immediate: boolean,
    serverTimeMs: number,
    clientNowMs: number,
  ): void {
    let visual = this.cycles.get(state.playerId);
    const isNew = !visual;
    if (!visual) {
      visual = this.createCycleMesh(state.playerId, this.playerColors.get(state.playerId) ?? '#00f0ff');
      visual.x = state.x;
      visual.z = state.z;
      visual.heading = state.heading;
      this.cycles.set(state.playerId, visual);
      this.scene.add(visual.group);
    }

    // Evaluate the cycle's continuous visual pose at `clientNowMs` BEFORE updating snapshot fields,
    // so mid-frame packet arrivals never compare a stale `lastFrameMs` position against `clientNowMs`.
    let prevAtPacketX = visual.x;
    let prevAtPacketZ = visual.z;
    let prevAtPacketHeading = visual.heading;
    if (!immediate && !isNew && visual.alive && state.alive) {
      const dtErr = Math.max(0, Math.min((clientNowMs - visual.errTimeMs) / 1000, 0.05));
      const oldProj = this.projectCycleKinematics(visual, clientNowMs);
      prevAtPacketX = oldProj.x + visual.errX * Math.exp(-dtErr * 22);
      prevAtPacketZ = oldProj.z + visual.errZ * Math.exp(-dtErr * 22);
      prevAtPacketHeading = normalizeAngle(
        oldProj.heading + visual.errHeading * Math.exp(-dtErr * 26),
      );
    }

    visual.snapX = state.x;
    visual.snapZ = state.z;
    visual.snapHeading = state.heading;
    visual.snapTargetYaw = state.targetYaw;
    visual.snapBoosting = state.boosting;
    visual.snapBoostRemaining = state.boostRemaining;
    visual.snapBoostCooldown = state.boostCooldown;
    visual.snapLastInputSeq = state.lastInputSeq ?? 0;
    visual.snapServerTimeMs = serverTimeMs;
    visual.moving = !immediate && state.alive;
    visual.alive = state.alive;
    visual.boosting = state.boosting;
    visual.boostRemaining = state.boostRemaining;

    // Discard acknowledged local inputs AFTER sampling `prevAtPacket` and BEFORE reconciling `proj`
    if (
      state.playerId === this.localPlayerId &&
      typeof state.lastInputSeq === 'number' &&
      state.lastInputSeq > 0
    ) {
      let ackedAtMs: number | null = null;
      let pruneCount = 0;
      while (
        pruneCount < this.pendingInputs.length &&
        this.pendingInputs[pruneCount]!.seq <= state.lastInputSeq
      ) {
        if (this.pendingInputs[pruneCount]!.seq === state.lastInputSeq) {
          ackedAtMs = this.pendingInputs[pruneCount]!.clientTimeMs;
        }
        pruneCount++;
      }
      if (pruneCount > 0) {
        this.pendingInputs.splice(0, pruneCount);
      }
      if (ackedAtMs !== null) {
        this.recordRttSample(clientNowMs - ackedAtMs);
      }
    }

    if (immediate || isNew || !state.alive) {
      visual.x = state.x;
      visual.z = state.z;
      visual.heading = state.heading;
      visual.bankRoll = 0;
      visual.errX = 0;
      visual.errZ = 0;
      visual.errHeading = 0;
      visual.errTimeMs = clientNowMs;
    } else {
      const proj = this.projectCycleKinematics(visual, clientNowMs);
      const errX = prevAtPacketX - proj.x;
      const errZ = prevAtPacketZ - proj.z;
      // Absorb small discrepancy into smooth decay offset; snap only if tabbed-out (>4 units off)
      if (errX * errX + errZ * errZ <= 16) {
        visual.errX = errX;
        visual.errZ = errZ;
        visual.errHeading = shortestAngleDelta(proj.heading, prevAtPacketHeading);
        visual.errTimeMs = clientNowMs;
      } else {
        visual.x = proj.x;
        visual.z = proj.z;
        visual.heading = proj.heading;
        visual.errX = 0;
        visual.errZ = 0;
        visual.errHeading = 0;
        visual.errTimeMs = clientNowMs;
      }

      if (this.netDebugEnabled && state.playerId === this.localPlayerId) {
        const errPos = Math.hypot(errX, errZ);
        const errDeg = (Math.abs(visual.errHeading) * 180) / Math.PI;
        if (errPos > this.netErrPosMax) this.netErrPosMax = errPos;
        if (errDeg > this.netErrDegMax) this.netErrDegMax = errDeg;
        const extrapMs =
          state.playerId === this.localPlayerId
            ? THREE.MathUtils.clamp(
                this.baselineRttMs +
                  Math.max(0, clientNowMs + this.serverClockOffsetMs - visual.snapServerTimeMs),
                0,
                MAX_LOCAL_PREDICTION_MS,
              )
            : THREE.MathUtils.clamp(
                (clientNowMs + this.serverClockOffsetMs - visual.snapServerTimeMs) / 1000,
                0,
                MAX_EXTRAPOLATION_SEC,
              ) * 1000;
        this.netExtrapSumMs += extrapMs;
        this.netExtrapSamples++;
      }
    }

    visual.group.visible = state.alive;
    if (immediate) {
      visual.group.position.set(visual.x, 0.3, visual.z);
      visual.group.rotation.y = -visual.heading;
      visual.group.rotation.x = 0;
    }
  }

  private createCycleMesh(playerId: string, hexColor: string): VisualCycle {
    const group = new THREE.Group();
    const color = new THREE.Color(hexColor);
    const bodyMaterials: THREE.MeshStandardMaterial[] = [];

    // Main aerodynamic dark chassis (nose points along +X)
    const hullMat = new THREE.MeshStandardMaterial({
      color: 0x101828,
      emissive: color,
      emissiveIntensity: 0.22,
      roughness: 0.3,
      metalness: 0.7,
    });
    bodyMaterials.push(hullMat);

    const hull = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.24, 0.42), hullMat);
    group.add(hull);

    // Tapered glowing nose cone (+X)
    const glowMat = new THREE.MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 1.15,
      roughness: 0.2,
      metalness: 0.1,
    });
    bodyMaterials.push(glowMat);

    const noseGeo = new THREE.ConeGeometry(0.22, 0.42, 4);
    noseGeo.rotateZ(-Math.PI / 2);
    noseGeo.rotateX(Math.PI / 4);
    const nose = new THREE.Mesh(noseGeo, glowMat);
    nose.position.set(0.56, 0, 0);
    group.add(nose);

    // Neon side wing blades
    const wingGeo = new THREE.BoxGeometry(0.66, 0.08, 0.62);
    const wings = new THREE.Mesh(wingGeo, glowMat);
    wings.position.set(-0.06, -0.02, 0);
    group.add(wings);

    // Canopy ridge
    const canopy = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.22), glowMat);
    canopy.position.set(0.08, 0.14, 0);
    group.add(canopy);

    // Rear thruster flame (-X)
    const flameGeo = new THREE.ConeGeometry(0.14, 0.55, 6);
    flameGeo.rotateZ(Math.PI / 2);
    const flameMat = new THREE.MeshBasicMaterial({
      color: 0x70f4ff,
      transparent: true,
      opacity: 0.85,
    });
    const flameMesh = new THREE.Mesh(flameGeo, flameMat);
    flameMesh.position.set(-0.62, 0, 0);
    group.add(flameMesh);

    return {
      playerId,
      group,
      bodyMaterials,
      flameMesh,
      color,
      x: 0,
      z: 0,
      heading: 0,
      bankRoll: 0,
      errX: 0,
      errZ: 0,
      errHeading: 0,
      errTimeMs: 0,
      snapX: 0,
      snapZ: 0,
      snapHeading: 0,
      snapTargetYaw: 0,
      snapBoosting: false,
      snapBoostRemaining: 0,
      snapBoostCooldown: 0,
      snapLastInputSeq: 0,
      snapServerTimeMs: 0,
      moving: false,
      alive: true,
      boosting: false,
      boostRemaining: 0,
    };
  }

  private spawnExplosion(x: number, z: number, hexColor: string): void {
    const color = new THREE.Color(hexColor);
    const geo = new THREE.OctahedronGeometry(0.16, 0);

    for (let i = 0; i < 20; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: i % 3 === 0 ? 0xffffff : color,
        transparent: true,
        opacity: 1,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(x, 0.35, z);
      const angle = Math.random() * Math.PI * 2;
      const speed = 2.5 + Math.random() * 8;
      this.scene.add(mesh);
      this.explosions.push({
        mesh,
        vx: Math.cos(angle) * speed,
        vy: 1.5 + Math.random() * 5.5,
        vz: Math.sin(angle) * speed,
        life: 0,
        maxLife: 0.45 + Math.random() * 0.4,
      });
    }
  }

  private buildArena(): void {
    const ambient = new THREE.AmbientLight(0x88b8ee, 0.9);
    this.scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xaadfff, 1.15);
    keyLight.position.set(28, 65, 22);
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x0088ff, 0.55);
    rimLight.position.set(-30, 40, -25);
    this.scene.add(rimLight);

    // Arena floor (72 x 72)
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(ARENA_VISUAL_SIZE, ARENA_VISUAL_SIZE),
      new THREE.MeshStandardMaterial({
        color: 0x060c1c,
        roughness: 0.82,
        metalness: 0.25,
      }),
    );
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);

    // 18x18 floor tile grid (4x4 units per tile across 72x72 arena)
    const divisions = ARENA_VISUAL_SIZE / ARENA_FLOOR_TILE_SIZE;
    const majorGrid = new THREE.GridHelper(ARENA_VISUAL_SIZE, divisions, 0x00d9ff, 0x12325f);
    majorGrid.position.y = 0.02;
    this.scene.add(majorGrid);

    // Finer sub-grid for better speed perception in 3rd-person chase camera
    const subGrid = new THREE.GridHelper(ARENA_VISUAL_SIZE, divisions * 2, 0x0d274b, 0x0a1c38);
    subGrid.position.y = 0.01;
    this.scene.add(subGrid);

    // Glowing perimeter walls at ±36
    const wallHeight = 2.6;
    const wallThickness = 0.5;
    const wallMat = new THREE.MeshStandardMaterial({
      color: 0x00d4ff,
      emissive: 0x0077cc,
      emissiveIntensity: 0.95,
      roughness: 0.25,
      transparent: true,
      opacity: 0.85,
    });

    const horizGeo = new THREE.BoxGeometry(ARENA_VISUAL_SIZE + wallThickness, wallHeight, wallThickness);
    const vertGeo = new THREE.BoxGeometry(wallThickness, wallHeight, ARENA_VISUAL_SIZE + wallThickness);

    const north = new THREE.Mesh(horizGeo, wallMat);
    north.position.set(0, wallHeight / 2, -ARENA_VISUAL_HALF);

    const south = new THREE.Mesh(horizGeo, wallMat);
    south.position.set(0, wallHeight / 2, ARENA_VISUAL_HALF);

    const east = new THREE.Mesh(vertGeo, wallMat);
    east.position.set(ARENA_VISUAL_HALF, wallHeight / 2, 0);

    const west = new THREE.Mesh(vertGeo, wallMat);
    west.position.set(-ARENA_VISUAL_HALF, wallHeight / 2, 0);

    this.scene.add(north, south, east, west);

    // Subtle red-orange death boundary line at ±35.75
    const borderPoints = [
      new THREE.Vector3(-ARENA_PLAYABLE_HALF, 0.04, -ARENA_PLAYABLE_HALF),
      new THREE.Vector3(ARENA_PLAYABLE_HALF, 0.04, -ARENA_PLAYABLE_HALF),
      new THREE.Vector3(ARENA_PLAYABLE_HALF, 0.04, ARENA_PLAYABLE_HALF),
      new THREE.Vector3(-ARENA_PLAYABLE_HALF, 0.04, ARENA_PLAYABLE_HALF),
      new THREE.Vector3(-ARENA_PLAYABLE_HALF, 0.04, -ARENA_PLAYABLE_HALF),
    ];
    const borderLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(borderPoints),
      new THREE.LineBasicMaterial({ color: 0xff3b5c }),
    );
    this.scene.add(borderLine);
  }

  private getChaseFov(boosting: boolean): number {
    const baseFov = boosting ? CHASE_FOV + 6 : CHASE_FOV;
    const aspect = this.camera.aspect || 1;
    if (aspect >= 1) return baseFov;
    // Widen vertical FOV on narrow portrait viewports so horizontal peripheral vision stays comfortable
    const clampedAspect = Math.max(aspect, 0.56);
    const halfRad = (baseFov * Math.PI) / 360;
    const widened = (2 * Math.atan(Math.tan(halfRad) / clampedAspect) * 180) / Math.PI;
    return Math.min(76, widened);
  }

  private getSpectateFov(): number {
    const aspect = this.camera.aspect || 1;
    if (aspect >= 1) return SPECTATE_CAMERA_FOV_DEG;
    // Preserve full 72x72 horizontal arena visibility when device is held in portrait orientation
    const halfRad = (SPECTATE_CAMERA_FOV_DEG * Math.PI) / 360;
    return (2 * Math.atan(Math.tan(halfRad) / Math.max(aspect, 0.35)) * 180) / Math.PI;
  }

  private snapChaseCamera(x: number, z: number, yaw: number): void {
    const camX = x - Math.cos(yaw) * CHASE_HORIZ_DIST;
    const camY = CHASE_CAMERA_HEIGHT_OFFSET + CHASE_VERT_HEIGHT;
    const camZ = z - Math.sin(yaw) * CHASE_HORIZ_DIST;

    this.camera.fov = this.getChaseFov(false);
    this.camera.updateProjectionMatrix();
    this.camera.position.set(camX, camY, camZ);
    this.currentLookAt.set(x + Math.cos(yaw) * 2.0, CHASE_CAMERA_HEIGHT_OFFSET, z + Math.sin(yaw) * 2.0);
    this.camera.lookAt(this.currentLookAt);
  }

  private snapSpectateCamera(): void {
    const targetFov = this.getSpectateFov();
    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }
    this.camera.position.set(0, SPECTATE_HEIGHT, 0.01);
    this.currentLookAt.set(0, 0, 0);
    this.camera.lookAt(this.currentLookAt);
  }

  private projectCycleKinematics(
    c: VisualCycle,
    nowMs: number,
  ): { x: number; z: number; heading: number } {
    if (!c.moving || !this.hasServerClockSync) {
      return { x: c.snapX, z: c.snapZ, heading: c.snapHeading };
    }

    // Local player: sequence-numbered Client-Side Prediction + Server Reconciliation
    if (c.playerId === this.localPlayerId) {
      const snapAgeMs = THREE.MathUtils.clamp(
        nowMs + this.serverClockOffsetMs - c.snapServerTimeMs,
        0,
        MAX_LOCAL_PREDICTION_MS,
      );
      const leadMs = THREE.MathUtils.clamp(
        this.baselineRttMs + snapAgeMs,
        0,
        MAX_LOCAL_PREDICTION_MS,
      );
      if (leadMs <= 0) {
        return { x: c.snapX, z: c.snapZ, heading: c.snapHeading };
      }

      const sim: CycleKinematics = {
        x: c.snapX,
        z: c.snapZ,
        heading: c.snapHeading,
        targetYaw: c.snapTargetYaw,
        boosting: c.snapBoosting,
        boostRemaining: c.snapBoostRemaining,
        boostCooldown: c.snapBoostCooldown,
      };

      const advanceSegment = (segMs: number, boostReq: boolean) => {
        let remainingSec = segMs / 1000;
        let first = true;
        while (remainingSec > 1e-6) {
          const stepSec = Math.min(remainingSec, 1 / 60);
          stepCycleKinematics(sim, stepSec, first && boostReq);
          first = false;
          remainingSec -= stepSec;
        }
      };

      let cursorMs = nowMs - leadMs;
      let pendingBoost = false;

      for (let i = 0; i < this.pendingInputs.length; i++) {
        const inp = this.pendingInputs[i]!;
        if (inp.clientTimeMs <= cursorMs) {
          sim.targetYaw = inp.targetYaw;
          if (inp.boostPressed) pendingBoost = true;
        } else if (inp.clientTimeMs < nowMs) {
          advanceSegment(inp.clientTimeMs - cursorMs, pendingBoost);
          pendingBoost = inp.boostPressed;
          cursorMs = inp.clientTimeMs;
          sim.targetYaw = inp.targetYaw;
        } else {
          break;
        }
      }

      if (nowMs > cursorMs) {
        advanceSegment(nowMs - cursorMs, pendingBoost);
      }

      return {
        x: THREE.MathUtils.clamp(sim.x, -ARENA_PLAYABLE_HALF, ARENA_PLAYABLE_HALF),
        z: THREE.MathUtils.clamp(sim.z, -ARENA_PLAYABLE_HALF, ARENA_PLAYABLE_HALF),
        heading: sim.heading,
      };
    }

    // Remote players: server-authoritative kinematic dead-reckoning
    const elapsedRealSec = THREE.MathUtils.clamp(
      (nowMs + this.serverClockOffsetMs - c.snapServerTimeMs) / 1000,
      0,
      MAX_EXTRAPOLATION_SEC,
    );
    if (elapsedRealSec <= 0) {
      return { x: c.snapX, z: c.snapZ, heading: c.snapHeading };
    }

    const dtGame = elapsedRealSec * SIM_SPEED_MULTIPLIER;
    const speed =
      c.boosting && c.boostRemaining > 0
        ? CYCLE_BASE_SPEED * TURBO_SPEED_MULTIPLIER
        : CYCLE_BASE_SPEED;
    const deltaYaw = shortestAngleDelta(c.snapHeading, c.snapTargetYaw);
    const turnTime = Math.min(dtGame, Math.abs(deltaYaw) / CYCLE_TURN_RATE_RAD);
    const straightTime = dtGame - turnTime;

    let x = c.snapX;
    let z = c.snapZ;
    let heading = c.snapHeading;

    if (turnTime > 1e-5) {
      const omega = Math.sign(deltaYaw) * CYCLE_TURN_RATE_RAD;
      const endHeading = c.snapHeading + omega * turnTime;
      const radius = speed / omega;
      x += radius * (Math.sin(endHeading) - Math.sin(c.snapHeading));
      z -= radius * (Math.cos(endHeading) - Math.cos(c.snapHeading));
      heading = normalizeAngle(endHeading);
    }

    if (straightTime > 0) {
      x += Math.cos(heading) * speed * straightTime;
      z += Math.sin(heading) * speed * straightTime;
    }

    return {
      x: THREE.MathUtils.clamp(x, -ARENA_PLAYABLE_HALF, ARENA_PLAYABLE_HALF),
      z: THREE.MathUtils.clamp(z, -ARENA_PLAYABLE_HALF, ARENA_PLAYABLE_HALF),
      heading,
    };
  }

  private updateCycles(dt: number, nowMs: number): void {
    const bankBlend = 1 - Math.exp(-dt * 18);

    for (const c of this.cycles.values()) {
      if (!c.alive) continue;

      const dtErr = Math.max(0, Math.min((nowMs - c.errTimeMs) / 1000, 0.05));
      c.errX *= Math.exp(-dtErr * 22);
      c.errZ *= Math.exp(-dtErr * 22);
      c.errHeading *= Math.exp(-dtErr * 26);
      c.errTimeMs = nowMs;

      const proj = this.projectCycleKinematics(c, nowMs);
      const prevHeading = c.heading;
      c.x = proj.x + c.errX;
      c.z = proj.z + c.errZ;
      c.heading = normalizeAngle(proj.heading + c.errHeading);

      c.group.position.set(c.x, 0.3, c.z);
      c.group.rotation.y = -c.heading;

      // Smooth frame-rate-independent banking roll proportional to angular turn velocity
      const turnRate = dt > 1e-4 ? shortestAngleDelta(prevHeading, c.heading) / dt : 0;
      const targetBank = THREE.MathUtils.clamp(-turnRate * 0.022, -0.35, 0.35);
      c.bankRoll += (targetBank - c.bankRoll) * bankBlend;
      c.group.rotation.x = c.bankRoll;

      // Boost visual flare and thruster elongation
      const glowMat = c.bodyMaterials[1]!;
      if (c.boosting) {
        glowMat.emissive.lerp(BOOST_TINT_COLOR, 0.35);
        glowMat.emissiveIntensity = 2.2;
        c.flameMesh.scale.set(1.5, 2.2, 1.5);
        c.flameMesh.position.x = -0.82;
      } else {
        glowMat.emissive.lerp(c.color, 0.2);
        glowMat.emissiveIntensity = 1.15;
        c.flameMesh.scale.set(1, 1, 1);
        c.flameMesh.position.x = -0.62;
      }
    }
  }

  private updateExplosions(dt: number): void {
    for (let i = this.explosions.length - 1; i >= 0; i--) {
      const p = this.explosions[i]!;
      p.life += dt;
      if (p.life >= p.maxLife) {
        this.scene.remove(p.mesh);
        (p.mesh.material as THREE.Material).dispose();
        this.explosions.splice(i, 1);
        continue;
      }

      p.vy -= 12 * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y = Math.max(0.05, p.mesh.position.y + p.vy * dt);
      p.mesh.position.z += p.vz * dt;
      p.mesh.rotation.x += 8 * dt;
      p.mesh.rotation.y += 6 * dt;

      const t = 1 - p.life / p.maxLife;
      p.mesh.scale.setScalar(t);
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = t;
    }
  }

  private updateCamera(dt: number, nowMs: number): void {
    if (this.cameraMode === 'lobby') {
      this.lobbyAngle += dt * 0.14;
      const dist = 54;
      this.camera.position.set(Math.cos(this.lobbyAngle) * dist, 34, Math.sin(this.lobbyAngle) * dist);
      const lobbyFov = this.getChaseFov(false);
      if (Math.abs(this.camera.fov - lobbyFov) > 0.05) {
        this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, lobbyFov, 0.1);
        this.camera.updateProjectionMatrix();
      }
      this.currentLookAt.set(0, 0, 0);
      this.camera.lookAt(this.currentLookAt);
      return;
    }

    if (this.cameraMode === 'chase') {
      const local = this.localPlayerId ? this.cycles.get(this.localPlayerId) : null;
      if (!local) return;

      // Smooth damping on chase target position while yaw responds instantaneously to mouse
      const smoothFactor = 1 - Math.exp(-dt / CHASE_CAMERA_SMOOTH_SEC);
      this.smoothTarget.x += (local.x - this.smoothTarget.x) * smoothFactor;
      this.smoothTarget.y = CHASE_CAMERA_HEIGHT_OFFSET;
      this.smoothTarget.z += (local.z - this.smoothTarget.z) * smoothFactor;

      const yaw = this.localYaw;
      const desiredFov = this.getChaseFov(local.boosting);
      if (Math.abs(this.camera.fov - desiredFov) > 0.05) {
        this.camera.fov += (desiredFov - this.camera.fov) * (1 - Math.exp(-dt * 8));
        this.camera.updateProjectionMatrix();
      }

      const camX = this.smoothTarget.x - Math.cos(yaw) * CHASE_HORIZ_DIST;
      const camY = CHASE_CAMERA_HEIGHT_OFFSET + CHASE_VERT_HEIGHT;
      const camZ = this.smoothTarget.z - Math.sin(yaw) * CHASE_HORIZ_DIST;
      this.camera.position.set(camX, camY, camZ);

      this.currentLookAt.set(
        this.smoothTarget.x + Math.cos(yaw) * 2.0,
        CHASE_CAMERA_HEIGHT_OFFSET,
        this.smoothTarget.z + Math.sin(yaw) * 2.0,
      );
      this.camera.lookAt(this.currentLookAt);
      return;
    }

    if (this.cameraMode === 'spectate_transition') {
      const elapsed = nowMs - this.deathTimestampMs;
      if (elapsed < SPECTATE_DELAY_MS) {
        // Hold briefly after explosion before zooming out to top-down view
        return;
      }

      if (!this.transitionStarted) {
        this.transitionStarted = true;
        this.transitionStartPos.copy(this.camera.position);
        this.transitionStartLook.copy(this.currentLookAt);
        this.transitionStartFov = this.camera.fov;
      }

      const rawT = Math.min((elapsed - SPECTATE_DELAY_MS) / SPECTATE_TRANSITION_MS, 1);
      // Smooth cubic ease-in-out
      const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

      const destPos = new THREE.Vector3(0, SPECTATE_HEIGHT, 0.01);
      const destLook = new THREE.Vector3(0, 0, 0);

      this.camera.position.lerpVectors(this.transitionStartPos, destPos, t);
      this.currentLookAt.lerpVectors(this.transitionStartLook, destLook, t);
      this.camera.fov = THREE.MathUtils.lerp(this.transitionStartFov, this.getSpectateFov(), t);
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.currentLookAt);

      if (rawT >= 1) {
        this.cameraMode = 'spectate';
      }
      return;
    }

    // Pure top-down spectator overview
    this.snapSpectateCamera();
  }

  private resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private startLoop(): void {
    const render = (nowMs: number) => {
      this.animationFrameId = requestAnimationFrame(render);
      const dt = Math.min((nowMs - this.lastFrameMs) / 1000, 0.05);
      this.lastFrameMs = nowMs;

      if (this.netDebugEnabled) {
        this.netFrameCount++;
      }

      if (!this.paused) {
        this.updateCycles(dt, nowMs);
        this.updateExplosions(dt);
        this.updateCamera(dt, nowMs);
      }
      this.renderer.render(this.scene, this.camera);
    };
    this.animationFrameId = requestAnimationFrame(render);
  }
}
