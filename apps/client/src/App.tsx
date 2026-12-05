import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ROOM_CODE_LENGTH,
  TURBO_COOLDOWN_GAME_SEC,
  WINS_TO_VICTORY,
  normalizeAngle,
  type ClientMessage,
  type EliminationEvent,
  type RoomStateSnapshot,
  type ServerMessage,
} from '@zoomers/shared';
import { ArenaScene } from './engine/ArenaScene';

type ConnectionState = 'connecting' | 'connected' | 'disconnected';

interface FeedItem {
  id: number;
  message: string;
}

const MOUSE_SENSITIVITY = 0.0032; // rad per pixel of mouse movement
const KEYBOARD_TURN_SPEED = 4.6; // rad per second fallback for A/D or Arrow keys

function getWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<ArenaScene | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  // Direct DOM refs for 60Hz HUD updates without triggering React re-renders
  const turboFillRef = useRef<HTMLDivElement | null>(null);
  const turboTextRef = useRef<HTMLSpanElement | null>(null);

  // Live gameplay refs accessed by input/RAF handlers
  const playerIdRef = useRef<string | null>(null);
  const roomPhaseRef = useRef<RoomStateSnapshot['phase']>('lobby');
  const localAliveRef = useRef<boolean>(false);
  const localYawRef = useRef<number>(0);
  const pendingBoostRef = useRef<boolean>(false);
  const keysHeldRef = useRef<{ left: boolean; right: boolean }>({ left: false, right: false });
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

  const sendMessage = useCallback((message: ClientMessage) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }, []);

  const updateTurboHud = useCallback((boostCooldown: number, boosting: boolean) => {
    const fill = turboFillRef.current;
    const label = turboTextRef.current;
    if (!fill || !label) return;

    const pct = Math.max(0, Math.min(100, (1 - boostCooldown / TURBO_COOLDOWN_GAME_SEC) * 100));
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.dataset.state = boosting ? 'active' : boostCooldown <= 0 ? 'ready' : 'charging';

    if (boosting) {
      label.textContent = 'TURBO BOOST ACTIVE';
    } else if (boostCooldown <= 0) {
      label.textContent = 'TURBO READY — LEFT CLICK / SPACE';
    } else {
      label.textContent = `TURBO CHARGING ${Math.round(pct)}%`;
    }
  }, []);

  const requestLock = useCallback(() => {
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

    if (room.phase === 'lobby' || room.phase === 'match_over') {
      releaseLock();
      if (room.phase === 'lobby') {
        sceneRef.current.enterLobbyView();
        setRoundBanner(null);
        setCountdown(null);
        setKillFeed([]);
      }
    }
  }, [room, releaseLock]);

  // WebSocket lifecycle
  useEffect(() => {
    const ws = new WebSocket(getWsUrl());
    socketRef.current = ws;

    ws.addEventListener('open', () => {
      setConnectionState('connected');
      setErrorMessage(null);
    });

    ws.addEventListener('close', () => {
      setConnectionState('disconnected');
    });

    ws.addEventListener('message', (event) => {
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
        case 'round_started': {
          setRoundBanner(null);
          setKillFeed([]);
          const meCycle = message.cycles.find((c) => c.playerId === playerIdRef.current);
          const amAlive = Boolean(meCycle?.alive);
          localAliveRef.current = amAlive;
          if (meCycle) {
            localYawRef.current = meCycle.heading;
            updateTurboHud(meCycle.boostCooldown, meCycle.boosting);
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
          sceneRef.current?.applyGameState(message.snapshot.cycles);
          const meCycle = message.snapshot.cycles.find((c) => c.playerId === playerIdRef.current);
          if (meCycle) {
            localAliveRef.current = meCycle.alive;
            updateTurboHud(meCycle.boostCooldown, meCycle.boosting);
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
            sceneRef.current?.triggerDeathToSpectate();
          }
          break;
        }
        case 'round_ended': {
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

    return () => {
      ws.close();
      socketRef.current = null;
    };
  }, [updateTurboHud]);

  // Pointer lock, mouse steering, left-click boost, and keyboard fallback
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

    // 60Hz input sender + keyboard steering integrator
    let lastTime = performance.now();
    const intervalId = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      if (roomPhaseRef.current !== 'playing' || !localAliveRef.current) {
        pendingBoostRef.current = false;
        return;
      }

      const turnDir = (keysHeldRef.current.right ? 1 : 0) - (keysHeldRef.current.left ? 1 : 0);
      if (turnDir !== 0) {
        localYawRef.current = normalizeAngle(localYawRef.current + turnDir * KEYBOARD_TURN_SPEED * dt);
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

  const matchWinnerNames =
    room?.winnerIds
      .map((id) => room.players.find((p) => p.id === id)?.name)
      .filter((name): name is string => Boolean(name)) ?? [];

  const handleStartMatch = () => {
    requestLock();
    sendMessage({ type: 'start_game' });
  };

  return (
    <div className="viewport">
      <canvas ref={canvasRef} className="arena-canvas" />

      {/* Lobby / Room Creation */}
      {(!room || room.phase === 'lobby') && (
        <>
          <div className="status-bar">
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

                  <div className="controls-hint">
                    <strong>Controls:</strong> Move mouse to steer • Left Click (or Space) for Turbo
                    Boost
                  </div>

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
                </>
              )}
            </div>
          </div>
        </>
      )}

      {/* Active Gameplay HUD */}
      {inMatch && (
        <>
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
          </div>

          {/* Top-left Kill Feed */}
          {killFeed.length > 0 && (
            <div className="kill-feed">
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

          {/* Bottom-center Turbo Boost Bar & Pointer Lock prompt */}
          {showTurboBar && (
            <div className="bottom-hud">
              {!pointerLocked && (
                <button type="button" className="lock-hint" onClick={requestLock}>
                  Click arena to lock mouse &amp; steer (ESC to unlock • A/D + Space also work)
                </button>
              )}
              <div className="turbo-frame">
                <div ref={turboFillRef} className="turbo-fill" style={{ width: '50%' }} />
                <span ref={turboTextRef} className="turbo-label">
                  TURBO CHARGING 50%
                </span>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
