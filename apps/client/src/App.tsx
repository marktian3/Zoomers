import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ROOM_CODE_LENGTH,
  TURBO_COOLDOWN_GAME_SEC,
  TURBO_DURATION_GAME_SEC,
  TURBO_INITIAL_COOLDOWN_GAME_SEC,
  WINS_TO_VICTORY,
  normalizeAngle,
  type ClientMessage,
  type EliminationEvent,
  type RoomStateSnapshot,
  type ServerMessage,
} from '@zoomers/shared';
import { ArenaScene } from './engine/ArenaScene';

type ConnectionState = 'connecting' | 'connected' | 'disconnected';
export type MobileControlMode = 'joystick' | 'swipe';

interface FeedItem {
  id: number;
  message: string;
}

interface ActiveSteerPointer {
  id: number;
  startX: number;
  lastX: number;
}

const MOUSE_SENSITIVITY = 0.0032; // rad per pixel of mouse movement
const KEYBOARD_TURN_SPEED = 4.6; // rad per second fallback for A/D or Arrow keys
const JOYSTICK_MAX_OFFSET_PX = 52; // horizontal thumb travel from center for 100% turn rate
const JOYSTICK_DEADZONE = 0.06;
const JOYSTICK_MAX_TURN_SPEED = 6.2; // rad per second at full stick deflection
const TOUCH_SWIPE_SENSITIVITY = 0.018; // rad per pixel of horizontal thumb swipe
const BOOST_RING_RADIUS = 38;
const BOOST_RING_CIRCUMFERENCE = 2 * Math.PI * BOOST_RING_RADIUS;
const MOBILE_MODE_STORAGE_KEY = 'zoomers.mobileControlMode';

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}

function readSavedMobileMode(): MobileControlMode {
  try {
    const saved = window.localStorage.getItem(MOBILE_MODE_STORAGE_KEY);
    if (saved === 'swipe' || saved === 'joystick') return saved;
  } catch {
    // Ignore storage access errors in restricted/private browsing contexts
  }
  return 'joystick';
}

function getWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<ArenaScene | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  // Direct DOM refs for 60Hz HUD updates without triggering React re-renders
  const turboFrameRef = useRef<HTMLDivElement | null>(null);
  const turboFillRef = useRef<HTMLDivElement | null>(null);
  const turboTextRef = useRef<HTMLSpanElement | null>(null);
  const boostBtnRef = useRef<HTMLButtonElement | null>(null);
  const boostRingRef = useRef<SVGCircleElement | null>(null);
  const boostBtnLabelRef = useRef<HTMLSpanElement | null>(null);

  // Direct DOM refs for 60–120Hz touch steering visuals without React re-renders
  const steerZoneRef = useRef<HTMLDivElement | null>(null);
  const steerWidgetRef = useRef<HTMLDivElement | null>(null);
  const steerKnobRef = useRef<HTMLDivElement | null>(null);

  // Live gameplay refs accessed by input/RAF handlers
  const playerIdRef = useRef<string | null>(null);
  const roomPhaseRef = useRef<RoomStateSnapshot['phase']>('lobby');
  const localAliveRef = useRef<boolean>(false);
  const localYawRef = useRef<number>(0);
  const pendingBoostRef = useRef<boolean>(false);
  const keysHeldRef = useRef<{ left: boolean; right: boolean }>({ left: false, right: false });
  const joystickAxisRef = useRef<number>(0);
  const activeSteerPointerRef = useRef<ActiveSteerPointer | null>(null);
  const lastBoostStateRef = useRef<{ cooldown: number; boosting: boolean; remaining: number }>({
    cooldown: TURBO_INITIAL_COOLDOWN_GAME_SEC,
    boosting: false,
    remaining: 0,
  });
  const feedSeqRef = useRef<number>(1);

  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [playerName, setPlayerName] = useState('');
  const [roomCodeInput, setRoomCodeInput] = useState('');
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomStateSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<number | 'GO' | null>(null);
  const [roundBanner, setRoundBanner] = useState<string | null>(null);
  const [killFeed, setKillFeed] = useState<FeedItem[]>([]);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [touchEnabled, setTouchEnabled] = useState<boolean>(() => detectCoarsePointer());
  const [mobileMode, setMobileMode] = useState<MobileControlMode>(() => readSavedMobileMode());

  const touchEnabledRef = useRef<boolean>(touchEnabled);
  const mobileModeRef = useRef<MobileControlMode>(mobileMode);
  touchEnabledRef.current = touchEnabled;
  mobileModeRef.current = mobileMode;

  const resetSteerControl = useCallback(() => {
    activeSteerPointerRef.current = null;
    joystickAxisRef.current = 0;
    if (steerWidgetRef.current) {
      steerWidgetRef.current.dataset.active = 'false';
      steerWidgetRef.current.style.left = '';
      steerWidgetRef.current.style.top = '';
      steerWidgetRef.current.style.bottom = '';
    }
    if (steerKnobRef.current) {
      steerKnobRef.current.style.transform = 'translate3d(0px, 0px, 0px)';
    }
  }, []);

  const selectMobileMode = useCallback(
    (mode: MobileControlMode) => {
      setMobileMode(mode);
      mobileModeRef.current = mode;
      resetSteerControl();
      try {
        window.localStorage.setItem(MOBILE_MODE_STORAGE_KEY, mode);
      } catch {
        // Ignore storage write errors
      }
    },
    [resetSteerControl],
  );

  const resetClientRoomState = useCallback(() => {
    playerIdRef.current = null;
    roomPhaseRef.current = 'lobby';
    localAliveRef.current = false;
    if (document.pointerLockElement) {
      document.exitPointerLock?.();
    }
    resetSteerControl();
    setPlayerId(null);
    setRoom(null);
    setRoundBanner(null);
    setCountdown(null);
    setKillFeed([]);
    sceneRef.current?.setLocalPlayer(null);
    sceneRef.current?.enterLobbyView();
  }, [resetSteerControl]);

  const sendMessage = useCallback((message: ClientMessage) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }, []);

  const updateTurboHud = useCallback(
    (boostCooldown: number, boosting: boolean, boostRemaining = 0) => {
      lastBoostStateRef.current = {
        cooldown: boostCooldown,
        boosting,
        remaining: boostRemaining,
      };
      const pct = boosting
        ? Math.max(0, Math.min(100, (boostRemaining / TURBO_DURATION_GAME_SEC) * 100))
        : Math.max(0, Math.min(100, (1 - boostCooldown / TURBO_COOLDOWN_GAME_SEC) * 100));
      const state = boosting ? 'active' : boostCooldown <= 0 ? 'ready' : 'charging';

      const frame = turboFrameRef.current;
      const fill = turboFillRef.current;
      const label = turboTextRef.current;
      if (frame && fill && label) {
        frame.dataset.state = state;
        fill.style.width = `${pct.toFixed(1)}%`;
        fill.dataset.state = state;

        if (boosting) {
          label.textContent = '';
        } else if (boostCooldown <= 0) {
          label.textContent = 'SPACE / CLICK';
        } else {
          label.textContent = `${Math.round(pct)}%`;
        }
      }

      const boostBtn = boostBtnRef.current;
      const boostRing = boostRingRef.current;
      const boostLabel = boostBtnLabelRef.current;
      if (boostBtn && boostRing && boostLabel) {
        boostBtn.dataset.state = state;
        const offset = BOOST_RING_CIRCUMFERENCE * (1 - pct / 100);
        boostRing.style.strokeDashoffset = `${offset.toFixed(2)}`;
        boostLabel.textContent = state === 'charging' ? `${Math.round(pct)}%` : '';
      }
    },
    [],
  );

  const requestLock = useCallback(() => {
    if (touchEnabledRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (document.pointerLockElement !== canvas) {
      canvas.requestPointerLock?.();
    }
  }, []);

  const releaseLock = useCallback(() => {
    if (document.pointerLockElement) {
      document.exitPointerLock?.();
    }
  }, []);

  // Auto-enable touch controls on coarse-pointer changes or first real touch contact
  useEffect(() => {
    const media = window.matchMedia?.('(pointer: coarse)');
    const onMediaChange = (ev: MediaQueryListEvent) => {
      if (ev.matches) setTouchEnabled(true);
    };
    const onWindowPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' && !touchEnabledRef.current) {
        setTouchEnabled(true);
        releaseLock();
      }
    };

    media?.addEventListener?.('change', onMediaChange);
    window.addEventListener('pointerdown', onWindowPointerDown, { passive: true });
    return () => {
      media?.removeEventListener?.('change', onMediaChange);
      window.removeEventListener('pointerdown', onWindowPointerDown);
    };
  }, [releaseLock]);

  // Initialize Three.js ArenaScene
  useEffect(() => {
    if (!canvasRef.current) return;
    const arenaScene = new ArenaScene(canvasRef.current);
    sceneRef.current = arenaScene;
    return () => {
      arenaScene.dispose();
      sceneRef.current = null;
    };
  }, []);

  // Sync player color palette into ArenaScene whenever room roster changes
  useEffect(() => {
    if (!room || !sceneRef.current) return;
    const colors: Record<string, string> = {};
    for (const p of room.players) {
      colors[p.id] = p.color;
    }
    sceneRef.current.setPlayerColors(colors);
    roomPhaseRef.current = room.phase;

    const me = room.players.find((p) => p.id === playerIdRef.current);
    localAliveRef.current = Boolean(me?.isAlive);

    if (!me?.isAlive) {
      resetSteerControl();
    }

    if (room.phase === 'lobby' || room.phase === 'match_over') {
      releaseLock();
      resetSteerControl();
      if (room.phase === 'lobby') {
        sceneRef.current.enterLobbyView();
        setRoundBanner(null);
        setCountdown(null);
        setKillFeed([]);
      }
    }
  }, [room, releaseLock, resetSteerControl]);

  // WebSocket lifecycle with StrictMode guard, auto-reconnect, and tunnel keepalive ping
  useEffect(() => {
    let disposed = false;
    let activeWs: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingInterval: number | null = null;
    let retryAttempt = 0;

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pingInterval !== null) {
        window.clearInterval(pingInterval);
        pingInterval = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) return;
      const delayMs = Math.min(400 * Math.pow(1.8, retryAttempt), 3000);
      retryAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delayMs);
    };

    const connect = () => {
      if (disposed) return;
      clearTimers();

      const ws = new WebSocket(getWsUrl());
      activeWs = ws;
      socketRef.current = ws;

      ws.addEventListener('open', () => {
        if (disposed || activeWs !== ws) return;
        retryAttempt = 0;
        setConnectionState('connected');
        setErrorMessage(null);

        // Keep WebSocket alive across Cloudflare Tunnel (~100s idle timeout)
        pingInterval = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping', clientTime: Date.now() } satisfies ClientMessage));
          }
        }, 25000);
      });

      ws.addEventListener('close', () => {
        if (disposed || activeWs !== ws) return;
        if (pingInterval !== null) {
          window.clearInterval(pingInterval);
          pingInterval = null;
        }
        if (playerIdRef.current !== null) {
          resetClientRoomState();
        }
        setConnectionState('disconnected');
        scheduleReconnect();
      });

      ws.addEventListener('message', (event) => {
        if (disposed || activeWs !== ws) return;
        const message = JSON.parse(String(event.data)) as ServerMessage;
        switch (message.type) {
          case 'room_joined': {
            playerIdRef.current = message.playerId;
            setPlayerId(message.playerId);
            setRoom(message.room);
            setErrorMessage(null);
            sceneRef.current?.setLocalPlayer(message.playerId);
            break;
          }
          case 'room_updated': {
            setRoom(message.room);
            break;
          }
          case 'room_left': {
            resetClientRoomState();
            setErrorMessage(null);
            break;
          }
          case 'round_started': {
            setRoundBanner(null);
            setKillFeed([]);
            const meCycle = message.cycles.find((c) => c.playerId === playerIdRef.current);
            const amAlive = Boolean(meCycle?.alive);
            localAliveRef.current = amAlive;
            if (meCycle) {
              localYawRef.current = meCycle.heading;
              updateTurboHud(meCycle.boostCooldown, meCycle.boosting, meCycle.boostRemaining);
            }
            sceneRef.current?.resetRound(message.cycles, message.barriers, amAlive);
            break;
          }
          case 'countdown_tick': {
            setCountdown(message.value);
            if (message.value === 'GO') {
              window.setTimeout(() => {
                setCountdown((prev) => (prev === 'GO' ? null : prev));
              }, 600);
            }
            break;
          }
          case 'game_state': {
            sceneRef.current?.applyGameState(
              message.snapshot.cycles,
              message.snapshot.serverTime,
            );
            const meCycle = message.snapshot.cycles.find((c) => c.playerId === playerIdRef.current);
            if (meCycle) {
              localAliveRef.current = meCycle.alive;
              updateTurboHud(meCycle.boostCooldown, meCycle.boosting, meCycle.boostRemaining);
            }
            break;
          }
          case 'barriers_spawned': {
            sceneRef.current?.addBarriers(message.barriers);
            break;
          }
          case 'player_eliminated': {
            const ev: EliminationEvent = message.event;
            const id = feedSeqRef.current++;
            setKillFeed((prev) => [...prev.slice(-3), { id, message: ev.message }]);
            if (ev.victimId === playerIdRef.current) {
              localAliveRef.current = false;
              releaseLock();
              resetSteerControl();
              if (touchEnabledRef.current) {
                navigator.vibrate?.([35, 25, 45]);
              }
              sceneRef.current?.triggerDeathToSpectate();
            }
            break;
          }
          case 'round_ended': {
            resetSteerControl();
            if (message.winnerName) {
              setRoundBanner(`${message.winnerName} wins Round ${message.round}!`);
            } else {
              setRoundBanner(`Round ${message.round} complete`);
            }
            break;
          }
          case 'error': {
            setErrorMessage(message.message);
            break;
          }
          case 'pong':
            break;
        }
      });
    };

    // Defer by 0ms so React StrictMode's immediate unmount cancels before opening/aborting a dummy socket
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, 0);

    const onWakeOrOnline = () => {
      if (disposed) return;
      if (!activeWs || activeWs.readyState === WebSocket.CLOSED) {
        retryAttempt = 0;
        connect();
      }
    };
    window.addEventListener('online', onWakeOrOnline);

    return () => {
      disposed = true;
      clearTimers();
      window.removeEventListener('online', onWakeOrOnline);
      if (activeWs) {
        activeWs.close();
        activeWs = null;
      }
      socketRef.current = null;
    };
  }, [updateTurboHud, releaseLock, resetSteerControl, resetClientRoomState]);

  // Pointer lock, mouse steering, left-click boost, keyboard, and 60Hz input sender
  useEffect(() => {
    const onPointerLockChange = () => {
      setPointerLocked(document.pointerLockElement === canvasRef.current);
    };

    const onMouseMove = (e: MouseEvent) => {
      if (document.pointerLockElement !== canvasRef.current) return;
      if (roomPhaseRef.current !== 'playing' || !localAliveRef.current) return;

      localYawRef.current = normalizeAngle(localYawRef.current + e.movementX * MOUSE_SENSITIVITY);
      sceneRef.current?.setLocalYaw(localYawRef.current);
    };

    const onMouseDown = (e: MouseEvent) => {
      if (touchEnabledRef.current) return;
      if (e.button !== 0) return;
      const inPlay = roomPhaseRef.current === 'countdown' || roomPhaseRef.current === 'playing';
      if (!inPlay || !localAliveRef.current) return;

      if (document.pointerLockElement !== canvasRef.current) {
        if (e.target === canvasRef.current) {
          requestLock();
        }
        return;
      }

      if (roomPhaseRef.current === 'playing') {
        pendingBoostRef.current = true;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (roomPhaseRef.current !== 'playing' || !localAliveRef.current) return;
      if (e.code === 'KeyA' || e.code === 'ArrowLeft') {
        keysHeldRef.current.left = true;
      } else if (e.code === 'KeyD' || e.code === 'ArrowRight') {
        keysHeldRef.current.right = true;
      } else if (e.code === 'Space') {
        e.preventDefault();
        pendingBoostRef.current = true;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'KeyA' || e.code === 'ArrowLeft') {
        keysHeldRef.current.left = false;
      } else if (e.code === 'KeyD' || e.code === 'ArrowRight') {
        keysHeldRef.current.right = false;
      }
    };

    document.addEventListener('pointerlockchange', onPointerLockChange);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    // 60Hz input sender + analog joystick / keyboard steering integrator
    let lastTime = performance.now();
    const intervalId = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      if (roomPhaseRef.current !== 'playing' || !localAliveRef.current) {
        pendingBoostRef.current = false;
        return;
      }

      const stickRaw =
        touchEnabledRef.current && mobileModeRef.current === 'joystick'
          ? joystickAxisRef.current
          : 0;
      const keyTurn = (keysHeldRef.current.right ? 1 : 0) - (keysHeldRef.current.left ? 1 : 0);

      if (stickRaw !== 0) {
        const curved = Math.sign(stickRaw) * Math.pow(Math.abs(stickRaw), 1.15);
        localYawRef.current = normalizeAngle(
          localYawRef.current + curved * JOYSTICK_MAX_TURN_SPEED * dt,
        );
        sceneRef.current?.setLocalYaw(localYawRef.current);
      } else if (keyTurn !== 0) {
        localYawRef.current = normalizeAngle(localYawRef.current + keyTurn * KEYBOARD_TURN_SPEED * dt);
        sceneRef.current?.setLocalYaw(localYawRef.current);
      }

      const boostPressed = pendingBoostRef.current;
      pendingBoostRef.current = false;

      sendMessage({
        type: 'player_input',
        targetYaw: localYawRef.current,
        boostPressed,
      });
    }, 1000 / 60);

    return () => {
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.clearInterval(intervalId);
    };
  }, [requestLock, sendMessage]);

  const currentPlayer = room?.players.find((p) => p.id === playerId) ?? null;
  const inMatch = room !== null && room.phase !== 'lobby';
  const showTurboBar =
    inMatch && (room.phase === 'countdown' || room.phase === 'playing') && Boolean(currentPlayer?.isAlive);
  const isSpectating =
    inMatch && (room.phase === 'playing' || room.phase === 'round_over') && !currentPlayer?.isAlive;

  // Keep HUD / Boost ring synced when controls mount or switch between desktop & touch
  useEffect(() => {
    if (!showTurboBar) {
      resetSteerControl();
      return;
    }
    updateTurboHud(
      lastBoostStateRef.current.cooldown,
      lastBoostStateRef.current.boosting,
      lastBoostStateRef.current.remaining,
    );
  }, [showTurboBar, touchEnabled, updateTurboHud, resetSteerControl]);

  const handleSteerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activeSteerPointerRef.current !== null) return;

    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }

    activeSteerPointerRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      lastX: e.clientX,
    };
    joystickAxisRef.current = 0;

    const widget = steerWidgetRef.current;
    const zone = steerZoneRef.current;
    if (widget && zone) {
      widget.dataset.active = 'true';
      if (mobileModeRef.current === 'joystick') {
        const rect = zone.getBoundingClientRect();
        const halfW = 78;
        const halfH = 30;
        const clampedX = Math.max(halfW + 10, Math.min(rect.width - halfW - 10, e.clientX - rect.left));
        const clampedY = Math.max(halfH + 10, Math.min(rect.height - halfH - 14, e.clientY - rect.top));
        widget.style.left = `${(clampedX - halfW).toFixed(1)}px`;
        widget.style.top = `${(clampedY - halfH).toFixed(1)}px`;
        widget.style.bottom = 'auto';
      }
    }
    if (steerKnobRef.current) {
      steerKnobRef.current.style.transform = 'translate3d(0px, 0px, 0px)';
    }
  };

  const handleSteerPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const active = activeSteerPointerRef.current;
    if (!active || active.id !== e.pointerId) return;

    const totalDx = e.clientX - active.startX;
    const clampedPx = Math.max(-JOYSTICK_MAX_OFFSET_PX, Math.min(JOYSTICK_MAX_OFFSET_PX, totalDx));
    if (steerKnobRef.current) {
      steerKnobRef.current.style.transform = `translate3d(${clampedPx.toFixed(1)}px, 0px, 0px)`;
    }

    if (mobileModeRef.current === 'joystick') {
      const norm = clampedPx / JOYSTICK_MAX_OFFSET_PX;
      const abs = Math.abs(norm);
      joystickAxisRef.current =
        abs <= JOYSTICK_DEADZONE
          ? 0
          : Math.sign(norm) * ((abs - JOYSTICK_DEADZONE) / (1 - JOYSTICK_DEADZONE));
    } else {
      const stepDx = e.clientX - active.lastX;
      active.lastX = e.clientX;
      if (roomPhaseRef.current === 'playing' && localAliveRef.current && stepDx !== 0) {
        localYawRef.current = normalizeAngle(localYawRef.current + stepDx * TOUCH_SWIPE_SENSITIVITY);
        sceneRef.current?.setLocalYaw(localYawRef.current);
      }
    }
  };

  const handleSteerPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (activeSteerPointerRef.current?.id !== e.pointerId) return;
    resetSteerControl();
  };

  const handleTouchBoostDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (roomPhaseRef.current !== 'playing' || !localAliveRef.current) return;

    if (lastBoostStateRef.current.cooldown <= 0 && !lastBoostStateRef.current.boosting) {
      navigator.vibrate?.(25);
    }
    pendingBoostRef.current = true;
  };

  const matchWinnerNames =
    room?.winnerIds
      .map((id) => room.players.find((p) => p.id === id)?.name)
      .filter((name): name is string => Boolean(name)) ?? [];

  const handleStartMatch = () => {
    if (!touchEnabledRef.current) {
      requestLock();
    }
    sendMessage({ type: 'start_game' });
  };

  return (
    <div className="viewport">
      <canvas ref={canvasRef} className="arena-canvas" />

      {/* Lobby / Room Creation */}
      {(!room || room.phase === 'lobby') && (
        <>
          <div className="status-bar">
            <button
              type="button"
              className={`pill pill-btn ${touchEnabled ? 'is-active' : ''}`}
              onClick={() => {
                const next = !touchEnabled;
                setTouchEnabled(next);
                if (next) releaseLock();
                else resetSteerControl();
              }}
            >
              Touch Controls: {touchEnabled ? 'On' : 'Off'}
            </button>
            <span className="pill">Server: {connectionState}</span>
          </div>

          <div className="hud-overlay">
            <div className="panel">
              <h1 className="title">Zoomers</h1>
              <p className="subtitle">Survival Arena • First to {WINS_TO_VICTORY} Wins</p>

              {errorMessage && <div className="error-banner">{errorMessage}</div>}

              {!room ? (
                <>
                  <div className="field">
                    <label htmlFor="player-name">Callsign</label>
                    <input
                      id="player-name"
                      type="text"
                      maxLength={18}
                      placeholder="Enter your name"
                      value={playerName}
                      onChange={(e) => setPlayerName(e.target.value)}
                    />
                  </div>

                  <button
                    type="button"
                    className="btn-primary"
                    disabled={connectionState !== 'connected'}
                    onClick={() => sendMessage({ type: 'create_room', playerName })}
                  >
                    Create Room
                  </button>

                  <div className="divider">OR JOIN WITH 4-LETTER CODE</div>

                  <div className="row">
                    <input
                      className="code-input"
                      type="text"
                      maxLength={ROOM_CODE_LENGTH}
                      placeholder="ABCD"
                      value={roomCodeInput}
                      onChange={(e) => setRoomCodeInput(e.target.value.toUpperCase())}
                    />
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={
                        connectionState !== 'connected' ||
                        roomCodeInput.trim().length !== ROOM_CODE_LENGTH
                      }
                      onClick={() =>
                        sendMessage({
                          type: 'join_room',
                          code: roomCodeInput,
                          playerName,
                        })
                      }
                    >
                      Join
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="room-badge">
                    <div>
                      <div className="label-small">ROOM CODE</div>
                      <div className="room-code">{room.code}</div>
                    </div>
                    <div className="room-meta">
                      <div>
                        {room.players.length} / {room.maxPlayers} players
                      </div>
                      <div>First to {room.winsToVictory}</div>
                    </div>
                  </div>

                  <ul className="player-list">
                    {room.players.map((player) => (
                      <li key={player.id} className="player-item">
                        <span className="player-name">
                          <span className="swatch" style={{ backgroundColor: player.color }} />
                          <span>
                            {player.name}
                            {player.isHost ? ' (Host)' : ''}
                            {player.id === playerId ? ' • You' : ''}
                          </span>
                        </span>
                        <span
                          className="ready-tag"
                          style={{ color: player.isReady ? '#39ff14' : '#8ca8cc' }}
                        >
                          {player.isReady ? 'READY' : 'WAITING'}
                        </span>
                      </li>
                    ))}
                  </ul>

                  {touchEnabled ? (
                    <div className="mobile-mode-card">
                      <div className="mobile-mode-header">
                        <span className="label-small">STEERING MODE</span>
                        <div className="mode-toggle" role="group" aria-label="Mobile steering mode">
                          <button
                            type="button"
                            className={`mode-toggle-btn ${mobileMode === 'joystick' ? 'is-active' : ''}`}
                            onClick={() => selectMobileMode('joystick')}
                          >
                            Joystick
                          </button>
                          <button
                            type="button"
                            className={`mode-toggle-btn ${mobileMode === 'swipe' ? 'is-active' : ''}`}
                            onClick={() => selectMobileMode('swipe')}
                          >
                            Swipe
                          </button>
                        </div>
                      </div>
                      <div className="mobile-mode-desc">
                        {mobileMode === 'joystick'
                          ? 'Slide left thumb left/right to turn • Tap right BOOST button'
                          : 'Swipe left thumb horizontally to flick steering • Tap right BOOST button'}
                      </div>
                    </div>
                  ) : (
                    <div className="controls-hint">
                      <strong>Controls:</strong> Move mouse to steer • Left Click (or Space) for Turbo
                      Boost
                    </div>
                  )}

                  <div className="lobby-actions">
                    {currentPlayer?.isHost ? (
                      <button type="button" className="btn-primary" onClick={handleStartMatch}>
                        {room.players.length === 1 ? 'Start Solo Test Drive' : 'Start Match'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() =>
                          sendMessage({
                            type: 'set_ready',
                            ready: !(currentPlayer?.isReady ?? false),
                          })
                        }
                      >
                        {currentPlayer?.isReady ? 'Cancel Ready' : 'Ready Up'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary btn-leave"
                      onClick={() => sendMessage({ type: 'leave_room' })}
                    >
                      Leave Room
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </>
      )}

      {/* Active Gameplay HUD */}
      {inMatch && (
        <>
          {/* Live Mobile Mode Switcher (Joystick <-> Swipe) */}
          {touchEnabled && room.phase !== 'match_over' && !isSpectating && (
            <div
              className="in-game-mode-switcher"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className={`mode-toggle-btn ${mobileMode === 'joystick' ? 'is-active' : ''}`}
                onClick={() => selectMobileMode('joystick')}
              >
                Joystick
              </button>
              <button
                type="button"
                className={`mode-toggle-btn ${mobileMode === 'swipe' ? 'is-active' : ''}`}
                onClick={() => selectMobileMode('swipe')}
              >
                Swipe
              </button>
            </div>
          )}

          {/* Top-right Scoreboard */}
          <div className="scoreboard">
            <div className="scoreboard-header">
              <span>ROUND {room.round}</span>
              <span>GOAL: {room.winsToVictory}</span>
            </div>
            <div className="scoreboard-code">ROOM {room.code}</div>
            <ul className="scoreboard-list">
              {room.players.map((p) => (
                <li
                  key={p.id}
                  className={`scoreboard-row ${p.isAlive ? '' : 'is-dead'} ${p.id === playerId ? 'is-me' : ''}`}
                >
                  <span className="player-name">
                    <span
                      className="life-dot"
                      style={{
                        backgroundColor: p.isAlive ? p.color : 'transparent',
                        borderColor: p.color,
                      }}
                    />
                    <span style={{ color: p.color }}>{p.name}</span>
                  </span>
                  <span className="score-value">{p.score}</span>
                </li>
              ))}
            </ul>
            {room.phase !== 'match_over' && (
              <div
                className="scoreboard-actions"
                onPointerDown={(e) => e.stopPropagation()}
              >
                {currentPlayer?.isHost ? (
                  <button
                    type="button"
                    className="hud-exit-btn"
                    onClick={() => sendMessage({ type: 'return_to_lobby' })}
                  >
                    {room.players.length === 1 ? '← End Solo' : '← Lobby'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="hud-exit-btn"
                    onClick={() => sendMessage({ type: 'leave_room' })}
                  >
                    ← Leave
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Top-left Kill Feed */}
          {killFeed.length > 0 && (
            <div className={`kill-feed ${touchEnabled ? 'has-touch-switcher' : ''}`}>
              {killFeed.map((item) => (
                <div key={item.id} className="kill-feed-item">
                  {item.message}
                </div>
              ))}
            </div>
          )}

          {/* Top-center Spectator Banner */}
          {isSpectating && (
            <div className="spectate-banner">ELIMINATED — TOP-DOWN SPECTATOR VIEW</div>
          )}

          {/* Center Countdown (3 - 2 - 1 - GO!) */}
          {countdown !== null && (
            <div className={`countdown-overlay countdown-${String(countdown).toLowerCase()}`}>
              {countdown}
            </div>
          )}

          {/* Round Winner Banner */}
          {roundBanner && room.phase === 'round_over' && (
            <div className="center-banner">
              <div className="center-banner-title">{roundBanner}</div>
              <div className="center-banner-sub">Next round starting shortly...</div>
              {currentPlayer?.isHost && room.players.length === 1 && (
                <button
                  type="button"
                  className="btn-secondary banner-action-btn"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => sendMessage({ type: 'return_to_lobby' })}
                >
                  Back to Lobby
                </button>
              )}
            </div>
          )}

          {/* Match Victory Modal */}
          {room.phase === 'match_over' && (
            <div className="hud-overlay">
              <div className="panel victory-panel">
                <div className="label-small">MATCH COMPLETE</div>
                <h2 className="victory-title">
                  {matchWinnerNames.length > 0
                    ? `${matchWinnerNames.join(' & ')} Wins!`
                    : 'Match Complete'}
                </h2>
                <ul className="player-list">
                  {[...room.players]
                    .sort((a, b) => b.score - a.score)
                    .map((p) => (
                      <li key={p.id} className="player-item">
                        <span className="player-name">
                          <span className="swatch" style={{ backgroundColor: p.color }} />
                          <span>{p.name}</span>
                        </span>
                        <strong>
                          {p.score} / {room.winsToVictory}
                        </strong>
                      </li>
                    ))}
                </ul>
                {currentPlayer?.isHost ? (
                  <div className="row">
                    <button type="button" className="btn-primary" onClick={handleStartMatch}>
                      Play Again
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => sendMessage({ type: 'return_to_lobby' })}
                    >
                      Lobby
                    </button>
                  </div>
                ) : (
                  <p className="subtitle" style={{ marginBottom: 0 }}>
                    Waiting for host to start the next match...
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Desktop Bottom-center Turbo Boost Bar & Pointer Lock prompt */}
          {showTurboBar && !touchEnabled && (
            <div className="bottom-hud">
              {!pointerLocked && (
                <button type="button" className="lock-hint" onClick={requestLock}>
                  Click arena to lock mouse &amp; steer (ESC to unlock • A/D + Space also work)
                </button>
              )}
              <div ref={turboFrameRef} className="turbo-frame" data-state="charging">
                <div ref={turboFillRef} className="turbo-fill" data-state="charging" style={{ width: '50%' }} />
                <span className="turbo-label">
                  <svg className="turbo-bolt-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M13.5 2L5 13.5h6l-1.5 8.5L19 10.5h-6L13.5 2z" />
                  </svg>
                  <span ref={turboTextRef} className="turbo-text">
                    50%
                  </span>
                </span>
              </div>
            </div>
          )}

          {/* Mobile Multi-Touch Controls: Left Steer Zone (Joystick / Swipe) + Right Boost Button */}
          {showTurboBar && touchEnabled && (
            <>
              <div
                ref={steerZoneRef}
                className="touch-steer-zone"
                onPointerDown={handleSteerPointerDown}
                onPointerMove={handleSteerPointerMove}
                onPointerUp={handleSteerPointerEnd}
                onPointerCancel={handleSteerPointerEnd}
                onLostPointerCapture={handleSteerPointerEnd}
              >
                <div
                  ref={steerWidgetRef}
                  className="touch-steer-widget"
                  data-mode={mobileMode}
                  data-active="false"
                >
                  <span className="steer-arrow" aria-hidden="true">
                    ‹
                  </span>
                  <div className="touch-steer-track">
                    <span className="touch-steer-hint">
                      {mobileMode === 'joystick' ? 'STEER' : 'SWIPE'}
                    </span>
                    <div ref={steerKnobRef} className="touch-steer-knob" />
                  </div>
                  <span className="steer-arrow" aria-hidden="true">
                    ›
                  </span>
                </div>
              </div>

              <button
                ref={boostBtnRef}
                type="button"
                className="touch-boost-btn"
                data-state="charging"
                aria-label="Boost"
                onPointerDown={handleTouchBoostDown}
              >
                <svg className="touch-boost-ring" viewBox="0 0 88 88" aria-hidden="true">
                  <circle className="touch-boost-ring-bg" cx="44" cy="44" r={BOOST_RING_RADIUS} />
                  <circle
                    ref={boostRingRef}
                    className="touch-boost-ring-fg"
                    cx="44"
                    cy="44"
                    r={BOOST_RING_RADIUS}
                    strokeDasharray={BOOST_RING_CIRCUMFERENCE}
                    strokeDashoffset={BOOST_RING_CIRCUMFERENCE * 0.5}
                  />
                </svg>
                <svg className="touch-boost-icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M13.5 2L5 13.5h6l-1.5 8.5L19 10.5h-6L13.5 2z" />
                </svg>
                <span ref={boostBtnLabelRef} className="touch-boost-pct">
                  50%
                </span>
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}
