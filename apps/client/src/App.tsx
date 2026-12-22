import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  DEFAULT_VEHICLE_ACCESS,
  type VehicleAccess,
  PLAYER_COLORS,
  VEHICLES,
  type VehicleId,
  ROOM_CODE_LENGTH,
  TURBO_COOLDOWN_GAME_SEC,
  TURBO_DURATION_GAME_SEC,
  TURBO_INITIAL_COOLDOWN_GAME_SEC,
  WINS_TO_VICTORY,
  normalizeAngle,
  shortestAngleDelta,
  type ClientMessage,
  type EliminationEvent,
  type RoomStateSnapshot,
  type ServerMessage,
} from '@zoomers/shared';
import { ArenaScene } from './engine/ArenaScene';
import { AudioEngine } from './engine/AudioEngine';
import { LocalSoloSession } from './engine/LocalSoloSession';
import { connectMultiplayer, type Admission } from './multiplayer';

type ConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected';

interface FeedItem {
  id: number;
  message: string;
}

type BoostSide = 'left' | 'right';

interface ActiveSteerPointer {
  id: number;
  lastX: number;
  originX: number;
  deadbandUnlocked: boolean;
}

interface ControlSettings {
  mouseScale: number;
  keyTurnScale: number;
  swipeScale: number;
  boostSide: BoostSide;
  soundVolume: number;
  trailPulse: boolean;
}

const DEFAULT_SETTINGS: ControlSettings = {
  mouseScale: 1,
  keyTurnScale: 1,
  swipeScale: 1,
  boostSide: 'left',
  soundVolume: 0.8,
  trailPulse: true,
};

const SETTINGS_STORAGE_KEY = 'zoomers.controlSettings';
const SENSITIVITY_MIN = 0.2;
const SENSITIVITY_MAX = 1.8;
const SENSITIVITY_STEP = 0.05;
const BASE_MOUSE_SENSITIVITY = 0.0032; // rad per pixel of mouse movement at 100%
const BASE_KEYBOARD_TURN_SPEED = 4.6; // rad per second for A/D or Arrow keys at 100%
const BASE_TOUCH_SWIPE_SENSITIVITY = 0.018; // rad per pixel of horizontal thumb drag/swipe at 100%
const BOOST_TAP_STEER_DEADBAND_PX = 10; // Prevents accidental yaw twitch on stationary boost taps
const INPUT_YAW_EPSILON_RAD = 0.002; // ~0.11 deg threshold for delta-only player_input sends
const BOOST_RING_RADIUS = 38;
const BOOST_RING_CIRCUMFERENCE = 2 * Math.PI * BOOST_RING_RADIUS;
const NET_DEBUG_ENABLED =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('debug') === 'net';

function clampSetting(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num * 20) / 20));
}

function readSavedSettings(): ControlSettings {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<ControlSettings>;
    return {
      mouseScale: clampSetting(parsed.mouseScale, SENSITIVITY_MIN, SENSITIVITY_MAX, 1),
      keyTurnScale: clampSetting(parsed.keyTurnScale, SENSITIVITY_MIN, SENSITIVITY_MAX, 1),
      swipeScale: clampSetting(parsed.swipeScale, SENSITIVITY_MIN, SENSITIVITY_MAX, 1),
      boostSide: parsed.boostSide === 'right' ? 'right' : DEFAULT_SETTINGS.boostSide,
      soundVolume: clampSetting(parsed.soundVolume, 0, 1, DEFAULT_SETTINGS.soundVolume),
      trailPulse:
        typeof parsed.trailPulse === 'boolean' ? parsed.trailPulse : DEFAULT_SETTINGS.trailPulse,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function GearIcon() {
  return (
    <svg className="gear-svg" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M19.14 12.94c.04-.31.06-.63.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7.04 7.04 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.48.48 0 0 0 .12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.47.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.01-1.58ZM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2Z" />
    </svg>
  );
}

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}

// Non-secret rate-limit hint. Reuse across retries and reloads in this tab.
function getTabId(): string {
  const key = 'zoomers.tabId';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing) return existing;
    window.sessionStorage.setItem(key, id);
  } catch {
    // Storage may be disabled. Keep the in-memory ID for this page.
  }
  return id;
}

let tabId: string | undefined;
function getWsUrl(): string {
  const configured = (import.meta.env.VITE_WS_URL as string | undefined)?.trim();
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(configured || `${protocol}//${window.location.host}/ws`, window.location.href);
  tabId ??= getTabId();
  url.searchParams.set('tab', tabId);
  return url.href;
}

function parseInviteCodeFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('room');
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase();
  if (cleaned.length !== ROOM_CODE_LENGTH || !/^[A-Z0-9]+$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function buildRoomInviteUrl(code: string): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', code);
  return url.toString();
}

function syncRoomParamInUrl(code: string | null): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  const current = url.searchParams.get('room');
  if (code) {
    if (current === code) return;
    url.searchParams.set('room', code);
  } else {
    if (current === null) return;
    url.searchParams.delete('room');
  }
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

function legacyClipboardCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

function ShareIcon() {
  return (
    <svg className="invite-btn-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg className="invite-btn-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg className="invite-btn-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z" />
    </svg>
  );
}

const colorNames = [
  'Cyan', 'Red', 'Neon green', 'Yellow', 'Orange', 'Purple',
  'Electric blue', 'Pink', 'White', 'Mint', 'Lavender', 'Emerald',
];

function positionPicker(trigger: HTMLElement, panel: HTMLElement) {
  const rect = trigger.getBoundingClientRect();
  const margin = 10;
  const gap = 6;
  const above = rect.top - margin - gap;
  const below = window.innerHeight - rect.bottom - margin - gap;
  const flip = below < panel.scrollHeight + 2 && above > below;
  panel.style.maxHeight = Math.max(0, flip ? above : below) + 'px';
  const left = rect.left + (rect.width - panel.offsetWidth) / 2;
  panel.style.left = Math.max(margin, Math.min(left, window.innerWidth - panel.offsetWidth - margin)) + 'px';
  panel.style.top = (flip ? rect.top - panel.offsetHeight - gap : rect.bottom + gap) + 'px';
  panel.style.transformOrigin = flip ? 'bottom' : 'top';
}

function VehiclePicker({ scene, color, players, selected, access, onSelect, onColor }: {
  players: RoomStateSnapshot['players'];
  onColor: (color: string) => void;
  scene: ArenaScene | null;
  color: string;
  selected: VehicleId;
  access: VehicleAccess;
  onSelect: (id: VehicleId) => void;
}) {
  const vehiclePanel = useId();
  const colorPanel = useId();
  const [openId, setOpenId] = useState<string | null>(null);
  const thumbnail = useRef<HTMLCanvasElement>(null);
  const label = `Change vehicle. Current vehicle: ${VEHICLES[selected]}`;

  const colorLabel = `Change color. Current color: ${colorNames[PLAYER_COLORS.findIndex(hex => hex === color)]}`;

  useEffect(() => {
    if (thumbnail.current) scene?.renderVehiclePreview(thumbnail.current, selected, color);
  }, [scene, selected, color]);

  useLayoutEffect(() => {
    if (!openId) return;
    const panel = document.getElementById(openId);
    const trigger = document.getElementById(openId + '-trigger');
    if (!panel || !trigger) return;
    const reposition = () => positionPicker(trigger, panel);
    reposition();
    panel.scrollTop = 0;
    panel.classList.add('positioned');
    if (openId === vehiclePanel && scene) {
      for (const canvas of panel.querySelectorAll('canvas')) {
        scene.renderVehiclePreview(canvas, canvas.dataset.vehicle as VehicleId, color);
      }
    }
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      panel.classList.remove('positioned');
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [openId, vehiclePanel, scene, color]);

  function trackToggle(panel: HTMLDivElement) {
    const id = panel.id;
    if (panel.matches(':popover-open')) setOpenId(id);
    else setOpenId(current => current === id ? null : current);
  }

  return (
    <>
      <div className="rider-options">
        <button
          type="button"
          id={vehiclePanel + '-trigger'}
          className="vehicle-toggle"
          aria-label={label}
          title="Change vehicle"
          aria-expanded={openId === vehiclePanel}
          popoverTarget={vehiclePanel}
        >
          <canvas ref={thumbnail} width={100} height={60} aria-hidden="true" />
          <span aria-hidden="true">{openId === vehiclePanel ? '▴' : '▾'}</span>
        </button>
        <button
          type="button"
          id={colorPanel + '-trigger'}
          className="vehicle-toggle color-toggle"
          aria-label={colorLabel}
          title={colorLabel}
          aria-expanded={openId === colorPanel}
          popoverTarget={colorPanel}
        >
          <span className="swatch" style={{ backgroundColor: color }} />
          <span aria-hidden="true">{openId === colorPanel ? '▴' : '▾'}</span>
        </button>
      </div>
      <div
        id={vehiclePanel}
        className="vehicle-picker"
        popover="auto"
        onToggle={event => trackToggle(event.currentTarget)}
      >
        <div className="vehicle-choices" role="group" aria-label="Vehicle">
          {(Object.keys(VEHICLES) as VehicleId[]).map((id) => {
            const locked = access[id] !== 'available';
            return (
              <button
                key={id}
                type="button"
                disabled={locked}
                aria-label={VEHICLES[id]}
                aria-pressed={selected === id}
                popoverTarget={vehiclePanel}
                popoverTargetAction="hide"
                onClick={() => { if (selected !== id) onSelect(id); }}
              >
                <canvas data-vehicle={id} width={150} height={90} aria-hidden="true" />
                {locked && (
                  <small>{access[id] === 'purchase_required' ? 'Purchase required' : 'Unavailable'}</small>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <div
        id={colorPanel}
        className="vehicle-picker paint-picker"
        popover="auto"
        onToggle={event => trackToggle(event.currentTarget)}
      >
        <div className="paint-colors" role="group" aria-label="Vehicle color">
          {PLAYER_COLORS.map((hex, index) => {
            const active = hex === color;
            const taken = !active && players.some((player) => player.color === hex);
            const label = colorNames[index] + (taken ? ' (taken)' : '');
            return (
              <button
                key={hex}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={active}
                disabled={taken}
                popoverTarget={colorPanel}
                popoverTargetAction="hide"
                onClick={() => { if (!active) onColor(hex); }}
              >
                <span style={{ backgroundColor: hex }} aria-hidden="true">
                  {active ? '✓' : taken ? '×' : ''}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}

export function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<ArenaScene | null>(null);
  const audioRef = useRef<AudioEngine | null>(null);
  const multiplayerRef = useRef<ReturnType<typeof connectMultiplayer> | null>(null);
  const localSoloRef = useRef<LocalSoloSession | null>(null);
  const settingsDialogRef = useRef<HTMLDialogElement | null>(null);
  const victoryDialogRef = useRef<HTMLDialogElement | null>(null);

  const settingsTitleId = useId();
  const victoryTitleId = useId();
  const trailPulseSwitchId = useId();
  const trailPulseLabelId = useId();
  const trailPulseDescId = useId();

  // Direct DOM refs for 60Hz HUD updates without triggering React re-renders
  const turboFrameRef = useRef<HTMLDivElement | null>(null);
  const turboFillRef = useRef<HTMLDivElement | null>(null);
  const turboTextRef = useRef<HTMLSpanElement | null>(null);
  const boostBtnRef = useRef<HTMLButtonElement | null>(null);
  const boostRingRef = useRef<SVGCircleElement | null>(null);
  const boostBtnLabelRef = useRef<HTMLSpanElement | null>(null);

  // Live gameplay refs accessed by input/RAF handlers
  const playerIdRef = useRef<string | null>(null);
  const roomPhaseRef = useRef<RoomStateSnapshot['phase']>('lobby');
  const localAliveRef = useRef<boolean>(false);
  const localYawRef = useRef<number>(0);
  const lastSentYawRef = useRef<number | null>(null);
  const inputSeqRef = useRef<number>(0);
  const netTxInputCountRef = useRef<number>(0);
  const netRttRef = useRef<{ lastMs: number | null; maxMs: number }>({ lastMs: null, maxMs: 0 });
  const netDebugHudRef = useRef<HTMLPreElement | null>(null);
  const pendingBoostRef = useRef<boolean>(false);
  const keysHeldRef = useRef<{ left: boolean; right: boolean }>({ left: false, right: false });
  const activeSteerPointerRef = useRef<ActiveSteerPointer | null>(null);
  const lastBoostStateRef = useRef<{ cooldown: number; boosting: boolean; remaining: number }>({
    cooldown: TURBO_INITIAL_COOLDOWN_GAME_SEC,
    boosting: false,
    remaining: 0,
  });
  const feedSeqRef = useRef<number>(1);

  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const [admission, setAdmission] = useState<Admission | null>(null);
  const [connectionNotice, setConnectionNotice] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [invitedRoomCode, setInvitedRoomCode] = useState<string | null>(() =>
    parseInviteCodeFromUrl(),
  );
  const [roomCodeInput, setRoomCodeInput] = useState<string>(() => parseInviteCodeFromUrl() ?? '');
  const [copyFeedbackState, setCopyFeedbackState] = useState<'copied' | 'failed' | null>(null);
  const [copyStatusText, setCopyStatusText] = useState('');
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [vehicleAccess, setVehicleAccess] = useState<VehicleAccess>(DEFAULT_VEHICLE_ACCESS);
  const [room, setRoom] = useState<RoomStateSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<number | 'GO' | null>(null);
  const [roundBanner, setRoundBanner] = useState<string | null>(null);
  const [killFeed, setKillFeed] = useState<FeedItem[]>([]);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [touchEnabled, setTouchEnabled] = useState<boolean>(() => detectCoarsePointer());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<ControlSettings>(() => readSavedSettings());

  const touchEnabledRef = useRef<boolean>(touchEnabled);
  const settingsOpenRef = useRef<boolean>(settingsOpen);
  const settingsRef = useRef<ControlSettings>(settings);
  const wasPointerLockedRef = useRef<boolean>(false);
  const programmaticUnlockRef = useRef<boolean>(false);
  const lastLockAutoOpenMsRef = useRef<number>(0);
  const lastSettingsOpenMsRef = useRef<number>(0);
  const lastSettingsCloseMsRef = useRef<number>(0);
  const lastEscapeKeyDownMsRef = useRef<number>(0);
  const invitedRoomCodeRef = useRef<string | null>(invitedRoomCode);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const lastCopyAnnounceRef = useRef<string>('');

  invitedRoomCodeRef.current = invitedRoomCode;

  touchEnabledRef.current = touchEnabled;
  settingsOpenRef.current = settingsOpen;
  settingsRef.current = settings;

  const updateSettings = useCallback((patch: Partial<ControlSettings>) => {
    setSettings((prev) => {
      const next: ControlSettings = {
        mouseScale: clampSetting(
          patch.mouseScale ?? prev.mouseScale,
          SENSITIVITY_MIN,
          SENSITIVITY_MAX,
          prev.mouseScale,
        ),
        keyTurnScale: clampSetting(
          patch.keyTurnScale ?? prev.keyTurnScale,
          SENSITIVITY_MIN,
          SENSITIVITY_MAX,
          prev.keyTurnScale,
        ),
        swipeScale: clampSetting(
          patch.swipeScale ?? prev.swipeScale,
          SENSITIVITY_MIN,
          SENSITIVITY_MAX,
          prev.swipeScale,
        ),
        boostSide:
          patch.boostSide === 'left' || patch.boostSide === 'right'
            ? patch.boostSide
            : prev.boostSide,
        soundVolume: clampSetting(
          patch.soundVolume ?? prev.soundVolume,
          0,
          1,
          prev.soundVolume,
        ),
        trailPulse:
          typeof patch.trailPulse === 'boolean' ? patch.trailPulse : prev.trailPulse,
      };
      settingsRef.current = next;
      try {
        window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  }, []);

  const resetSteerControl = useCallback(() => {
    activeSteerPointerRef.current = null;
  }, []);

  const resetClientRoomState = useCallback(() => {
    playerIdRef.current = null;
    roomPhaseRef.current = 'lobby';
    localAliveRef.current = false;
    if (document.pointerLockElement) {
      programmaticUnlockRef.current = true;
      document.exitPointerLock?.();
    }
    resetSteerControl();
    setPlayerId(null);
    setRoom(null);
    settingsOpenRef.current = false;
    setSettingsOpen(false);
    setRoundBanner(null);
    setCountdown(null);
    setKillFeed([]);
    setCopyFeedbackState(null);
    setCopyStatusText('');
    sceneRef.current?.setPaused(false);
    sceneRef.current?.setLocalPlayer(null);
    sceneRef.current?.enterLobbyView();
    audioRef.current?.setPaused(false);
    audioRef.current?.setDriveState(false, false);
  }, [resetSteerControl]);

  const sendMessage = useCallback((message: ClientMessage) => {
    if (localSoloRef.current) {
      localSoloRef.current.send(message);
      return;
    }

    if (message.type === 'create_room' || message.type === 'join_room') {
      setErrorMessage(null);
      setConnectionNotice('Connecting to multiplayer…');
      setConnectionState('connecting');
      setAdmission(message);
    } else {
      if (message.type === 'set_color') setErrorMessage(null);
      multiplayerRef.current?.send(message);
    }
  }, []);

  const cancelMultiplayer = useCallback(() => {
    multiplayerRef.current?.dispose();
    setAdmission(null);
    setConnectionState('idle');
  }, []);

  useEffect(() => () => {
    localSoloRef.current?.dispose();
    localSoloRef.current = null;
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
      try {
        const maybePromise = canvas.requestPointerLock?.() as unknown;
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
          void (maybePromise as Promise<void>).catch(() => {
            // Ignore browser pointer-lock gesture rejections
          });
        }
      } catch {
        // Ignore synchronous pointer-lock errors
      }
    }
  }, []);

  const releaseLock = useCallback(() => {
    if (document.pointerLockElement) {
      programmaticUnlockRef.current = true;
      document.exitPointerLock?.();
    }
  }, []);

  const openSettings = useCallback(() => {
    keysHeldRef.current.left = false;
    keysHeldRef.current.right = false;
    resetSteerControl();
    releaseLock();
    lastSettingsOpenMsRef.current = performance.now();
    settingsOpenRef.current = true;
    setSettingsOpen(true);
  }, [releaseLock, resetSteerControl]);

  const closeSettings = useCallback(
    (relockIfPlaying = true) => {
      lastSettingsCloseMsRef.current = performance.now();
      settingsOpenRef.current = false;
      setSettingsOpen(false);
      if (settingsDialogRef.current?.open) {
        settingsDialogRef.current.close();
      }
      const inActiveDrive =
        (roomPhaseRef.current === 'countdown' || roomPhaseRef.current === 'playing') &&
        localAliveRef.current;
      if (relockIfPlaying && !touchEnabledRef.current && inActiveDrive) {
        requestLock();
      }
    },
    [requestLock],
  );

  // Sync Settings <dialog> top-layer modal state
  useEffect(() => {
    const dialog = settingsDialogRef.current;
    if (!dialog) return;
    if (settingsOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [settingsOpen]);

  // Light-dismiss fallback for browsers without native <dialog closedby="any"> (e.g. Safari):
  // requires BOTH pointerdown and pointerup outside dialog bounds so slider drags never close it.
  useEffect(() => {
    const dialog = settingsDialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = e.target === dialog && isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && e.target === dialog && isOutside(e)) {
        pressedOutside = false;
        closeSettings(true);
      } else {
        pressedOutside = false;
      }
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [closeSettings]);

  // Keep invite code synced if user navigates browser history while on home screen
  useEffect(() => {
    const onPopState = () => {
      if (playerIdRef.current !== null) return;
      const code = parseInviteCodeFromUrl();
      setInvitedRoomCode(code);
      if (code) {
        setRoomCodeInput(code);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  // Auto-switch between touch and mouse/keyboard based on native device pointer input
  useEffect(() => {
    const media = window.matchMedia?.('(pointer: coarse)');
    const onMediaChange = (ev: MediaQueryListEvent) => {
      setTouchEnabled(ev.matches);
    };
    const onWindowPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' && !touchEnabledRef.current) {
        setTouchEnabled(true);
        releaseLock();
      } else if (ev.pointerType === 'mouse' && touchEnabledRef.current && !media?.matches) {
        setTouchEnabled(false);
        resetSteerControl();
      }
    };

    media?.addEventListener?.('change', onMediaChange);
    window.addEventListener('pointerdown', onWindowPointerDown, { passive: true });
    return () => {
      media?.removeEventListener?.('change', onMediaChange);
      window.removeEventListener('pointerdown', onWindowPointerDown);
    };
  }, [releaseLock, resetSteerControl]);

  // Initialize Three.js ArenaScene and Web Audio dark-synth engine
  useEffect(() => {
    const audio = new AudioEngine();
    audio.setVolume(settingsRef.current.soundVolume);
    audio.setTrailPulseEnabled(settingsRef.current.trailPulse);
    audioRef.current = audio;

    if (!canvasRef.current) {
      return () => {
        audio.dispose();
        audioRef.current = null;
      };
    }
    const arenaScene = new ArenaScene(canvasRef.current);
    arenaScene.setNetDebug(NET_DEBUG_ENABLED);
    sceneRef.current = arenaScene;
    return () => {
      arenaScene.dispose();
      sceneRef.current = null;
      audio.dispose();
      audioRef.current = null;
    };
  }, []);

  // Sync audio preferences whenever volume or trail pulse toggle changes
  useEffect(() => {
    audioRef.current?.setVolume(settings.soundVolume);
    audioRef.current?.setTrailPulseEnabled(settings.trailPulse);
  }, [settings.soundVolume, settings.trailPulse]);

  // Sync controls and audio whenever room state changes
  useEffect(() => {
    if (!room || !sceneRef.current) return;
    roomPhaseRef.current = room.phase;

    const me = room.players.find((p) => p.id === playerIdRef.current);
    localAliveRef.current = Boolean(me?.isAlive);

    if (!me?.isAlive) {
      resetSteerControl();
      audioRef.current?.setDriveState(false, false);
    }

    if (room.phase !== 'playing') {
      audioRef.current?.setDriveState(false, false);
    }

    if (room.phase === 'lobby' || room.phase === 'match_over') {
      releaseLock();
      resetSteerControl();
      if (room.phase === 'match_over') {
        setSettingsOpen(false);
      }
      if (room.phase === 'lobby') {
        sceneRef.current.enterLobbyView();
        setRoundBanner(null);
        setCountdown(null);
        setKillFeed([]);
      }
    }
  }, [room, releaseLock, resetSteerControl]);

  const handleServerMessage = useCallback((message: ServerMessage) => {
    switch (message.type) {
      case 'room_joined': {
        playerIdRef.current = message.playerId;
        setPlayerId(message.playerId);
        setVehicleAccess(message.vehicleAccess ?? DEFAULT_VEHICLE_ACCESS);
        sceneRef.current?.setPlayers(message.room.players);
        setRoom(message.room);
        setInvitedRoomCode(null);
        setErrorMessage(null);
        syncRoomParamInUrl(message.room.isSolo ? null : message.room.code);
        sceneRef.current?.setLocalPlayer(message.playerId);
        break;
      }
      case 'room_updated': {
        sceneRef.current?.setPlayers(message.room.players);
        setRoom(message.room);
        if (message.notice) {
          setErrorMessage(message.notice);
          settingsOpenRef.current = false;
          setSettingsOpen(false);
        }
        break;
      }
      case 'room_left': {
        localSoloRef.current?.dispose();
        localSoloRef.current = null;
        cancelMultiplayer();
        syncRoomParamInUrl(null);
        setInvitedRoomCode(null);
        setRoomCodeInput('');
        resetClientRoomState();
        setErrorMessage(message.reason ?? null);
        break;
      }
      case 'round_started': {
        setErrorMessage(null);
        setRoundBanner(null);
        setKillFeed([]);
        const meCycle = message.cycles.find((c) => c.playerId === playerIdRef.current);
        const amAlive = Boolean(meCycle?.alive);
        localAliveRef.current = amAlive;
        audioRef.current?.setDriveState(false, false);
        inputSeqRef.current = 0;
        if (meCycle) {
          localYawRef.current = meCycle.heading;
          lastSentYawRef.current = meCycle.heading;
          updateTurboHud(meCycle.boostCooldown, meCycle.boosting, meCycle.boostRemaining);
        } else {
          lastSentYawRef.current = null;
        }
        sceneRef.current?.resetRound(message.cycles, message.barriers, amAlive);
        break;
      }
      case 'countdown_tick': {
        setCountdown(message.value);
        audioRef.current?.playCountdown(message.value);
        if (message.value === 'GO') {
          roomPhaseRef.current = 'playing';
          if (localAliveRef.current) {
            audioRef.current?.setDriveState(true, false);
          }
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
          const prevCooldown = lastBoostStateRef.current.cooldown;
          const prevBoosting = lastBoostStateRef.current.boosting;
          localAliveRef.current = meCycle.alive;
          updateTurboHud(meCycle.boostCooldown, meCycle.boosting, meCycle.boostRemaining);

          const isDriving = roomPhaseRef.current === 'playing' && meCycle.alive;
          audioRef.current?.setDriveState(isDriving, isDriving && meCycle.boosting);
          if (isDriving) {
            if (!prevBoosting && meCycle.boosting) {
              audioRef.current?.playBoostActivate();
            } else if (prevCooldown > 0 && meCycle.boostCooldown <= 0 && !meCycle.boosting) {
              audioRef.current?.playBoostReady();
            }
          }
        }
        break;
      }
      case 'barriers_spawned': {
        sceneRef.current?.addBarriers(message.barriers);
        if (
          localAliveRef.current &&
          playerIdRef.current !== null &&
          message.barriers.some((b) => b.ownerId === playerIdRef.current)
        ) {
          // Phase-lock the trail pulse LFO to the panes actually appearing on screen
          audioRef.current?.noteLocalBarrierSpawned();
        }
        break;
      }
      case 'player_eliminated': {
        const ev: EliminationEvent = message.event;
        const id = feedSeqRef.current++;
        setKillFeed((prev) => [...prev.slice(-3), { id, message: ev.message }]);
        if (ev.victimId === playerIdRef.current) {
          localAliveRef.current = false;
          audioRef.current?.playElimination({ isLocal: true });
          resetSteerControl();
          if (touchEnabledRef.current) {
            navigator.vibrate?.([35, 25, 45]);
          }
          sceneRef.current?.triggerDeathToSpectate();
        } else {
          const spatial = sceneRef.current?.getRelativeAudioPosition(ev.victimId) ?? {
            pan: 0,
            distanceNorm: 0.45,
          };
          audioRef.current?.playElimination({ isLocal: false, ...spatial });
        }
        break;
      }
      case 'round_ended': {
        resetSteerControl();
        const isMatchOver = message.matchWinnerIds.length > 0;
        const myId = playerIdRef.current;
        const didWin =
          myId !== null &&
          (isMatchOver ? message.matchWinnerIds.includes(myId) : message.winnerId === myId);
        audioRef.current?.playRoundEnd({ didWin, isMatchOver });
        if (message.winnerName) {
          setRoundBanner(`${message.winnerName} wins Round ${message.round}!`);
        } else {
          setRoundBanner(`Round ${message.round} complete`);
        }
        break;
      }
      case 'error': {
        setErrorMessage(message.message);
        const admissionFailed = message.code === 'ROOM_NOT_FOUND' || message.code === 'ROOM_FULL';
        const limited = message.code === 'RATE_LIMITED';
        if (limited && (roomPhaseRef.current === 'lobby' || roomPhaseRef.current === 'match_over')) {
          releaseLock();
        }
        if (playerIdRef.current === null) cancelMultiplayer();
        if (invitedRoomCodeRef.current !== null && admissionFailed) {
          setInvitedRoomCode(null);
          syncRoomParamInUrl(null);
        }
        break;
      }
      case 'pong': {
        const rtt = Math.max(0, Date.now() - message.clientTime);
        sceneRef.current?.recordRttSample(rtt);
        if (NET_DEBUG_ENABLED) {
          netRttRef.current.lastMs = rtt;
          if (rtt > netRttRef.current.maxMs) {
            netRttRef.current.maxMs = rtt;
          }
        }
        break;
      }
    }
  }, [updateTurboHud, resetSteerControl, resetClientRoomState, releaseLock, cancelMultiplayer]);

  useEffect(() => {
    if (!admission) return;
    const connection = connectMultiplayer({
      url: getWsUrl,
      admission,
      pingMs: NET_DEBUG_ENABLED ? 2000 : 15000,
      onRetry: (attempt, total) => {
        setConnectionNotice(`Retrying multiplayer… Attempt ${attempt} of ${total}.`);
      },
      onMessage: (message) => {
        if (message.type === 'room_joined') setConnectionState('connected');
        handleServerMessage(message);
      },
      onFailure: (reason, code) => {
        if (code) {
          resetClientRoomState();
          setRoomCodeInput(code);
        }
        setAdmission(null);
        setConnectionState('disconnected');
        setErrorMessage(reason);
      },
    });
    multiplayerRef.current = connection;
    return () => {
      connection.dispose();
      multiplayerRef.current = null;
    };
  }, [admission, handleServerMessage, resetClientRoomState]);

  // Pointer lock, mouse steering, left-click boost, keyboard, ESC menu, and 60Hz input sender
  useEffect(() => {
    const onPointerLockChange = () => {
      const locked = document.pointerLockElement === canvasRef.current;
      const wasLocked = wasPointerLockedRef.current;
      wasPointerLockedRef.current = locked;
      setPointerLocked(locked);

      if (locked) {
        programmaticUnlockRef.current = false;
        setSettingsOpen(false);
      } else if (wasLocked) {
        const wasProgrammatic = programmaticUnlockRef.current;
        programmaticUnlockRef.current = false;
        const inActiveDrive =
          (roomPhaseRef.current === 'countdown' || roomPhaseRef.current === 'playing') &&
          localAliveRef.current;
        if (!wasProgrammatic && inActiveDrive) {
          keysHeldRef.current.left = false;
          keysHeldRef.current.right = false;
          lastLockAutoOpenMsRef.current = performance.now();
          setSettingsOpen(true);
        }
      }
    };

    const onMouseMove = (e: MouseEvent) => {
      if (settingsOpenRef.current) return;
      if (document.pointerLockElement !== canvasRef.current) return;
      if (roomPhaseRef.current !== 'playing' || !localAliveRef.current) return;

      const sens = BASE_MOUSE_SENSITIVITY * settingsRef.current.mouseScale;
      localYawRef.current = normalizeAngle(localYawRef.current + e.movementX * sens);
      sceneRef.current?.setLocalYaw(localYawRef.current);
    };

    const onMouseDown = (e: MouseEvent) => {
      if (settingsOpenRef.current || touchEnabledRef.current) return;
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

    const onEscapeCapture = (e: KeyboardEvent) => {
      if (e.code === 'Escape') {
        lastEscapeKeyDownMsRef.current = performance.now();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Escape') {
        if (e.repeat || e.defaultPrevented) return;
        // Let Escape dismiss the native picker before the settings shortcut handles it.
        if (document.querySelector('.vehicle-picker:popover-open')) return;
        const now = performance.now();
        if (
          now - lastLockAutoOpenMsRef.current < 200 ||
          now - lastSettingsCloseMsRef.current < 200
        ) {
          return;
        }
        if (roomPhaseRef.current === 'match_over') return;
        if (settingsOpenRef.current || settingsDialogRef.current?.open) return;
        e.preventDefault();
        openSettings();
        return;
      }

      if (settingsOpenRef.current) return;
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
    window.addEventListener('keydown', onEscapeCapture, { capture: true });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    // Integrate keyboard (A/D) steering at native display refresh rate (e.g. 120Hz ProMotion)
    // so camera and cycle yaw never step-stutter against 60Hz setInterval ticks
    let lastRafTime = performance.now();
    let steerRafId = 0;
    const stepKeyboardSteer = (now: number) => {
      steerRafId = window.requestAnimationFrame(stepKeyboardSteer);
      const dt = Math.min((now - lastRafTime) / 1000, 0.05);
      lastRafTime = now;

      if (roomPhaseRef.current !== 'playing' || !localAliveRef.current || settingsOpenRef.current) {
        return;
      }
      const keyTurn =
        (keysHeldRef.current.right ? 1 : 0) - (keysHeldRef.current.left ? 1 : 0);
      if (keyTurn !== 0) {
        const turnSpeed = BASE_KEYBOARD_TURN_SPEED * settingsRef.current.keyTurnScale;
        localYawRef.current = normalizeAngle(localYawRef.current + keyTurn * turnSpeed * dt);
        sceneRef.current?.setLocalYaw(localYawRef.current);
      }
    };
    steerRafId = window.requestAnimationFrame(stepKeyboardSteer);

    // Delta-only 60Hz authoritative network input sender:
    // sends at full 60Hz while actively turning or boosting, and 0Hz when gliding straight.
    const intervalId = window.setInterval(() => {
      if (
        roomPhaseRef.current !== 'playing' ||
        !localAliveRef.current ||
        settingsOpenRef.current
      ) {
        pendingBoostRef.current = false;
        return;
      }

      const boostPressed = pendingBoostRef.current;
      pendingBoostRef.current = false;

      const currentYaw = localYawRef.current;
      const lastSentYaw = lastSentYawRef.current;
      const yawChanged =
        lastSentYaw === null ||
        Math.abs(shortestAngleDelta(lastSentYaw, currentYaw)) > INPUT_YAW_EPSILON_RAD;

      if (!boostPressed && !yawChanged) {
        return;
      }

      lastSentYawRef.current = currentYaw;
      const seq = ++inputSeqRef.current;
      sceneRef.current?.recordLocalInput(seq, currentYaw, boostPressed, performance.now());
      if (NET_DEBUG_ENABLED) {
        netTxInputCountRef.current += 1;
      }
      sendMessage({
        type: 'player_input',
        seq,
        targetYaw: currentYaw,
        boostPressed,
      });
    }, 1000 / 60);

    return () => {
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onEscapeCapture, { capture: true });
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.cancelAnimationFrame(steerRafId);
      window.clearInterval(intervalId);
    };
  }, [requestLock, openSettings, sendMessage]);

  // Optional ?debug=net HUD updater (direct DOM textContent writes, zero React re-renders)
  useEffect(() => {
    if (!NET_DEBUG_ENABLED) return;
    let tick = 0;
    let lastSampleMs = performance.now();

    const id = window.setInterval(() => {
      const el = netDebugHudRef.current;
      const scene = sceneRef.current;
      if (!el || !scene) return;

      const now = performance.now();
      const elapsedSec = Math.max(0.05, (now - lastSampleMs) / 1000);
      lastSampleMs = now;

      const txHz = Math.round(netTxInputCountRef.current / elapsedSec);
      netTxInputCountRef.current = 0;

      const t = scene.consumeNetTelemetry();
      const { lastMs, maxMs } = netRttRef.current;
      const rttText = lastMs === null ? '--' : `${lastMs}ms (max ${maxMs}ms)`;

      el.textContent =
        `NET DEBUG  build ${__BUILD_SHA__}\n` +
        `RTT     ${rttText}\n` +
        `FPS     ${t.fps}  RX ${t.rxHz}/s  TX ${txHz}/s\n` +
        `PKT GAP rx ${t.dtRecvAvgMs.toFixed(1)}/${t.dtRecvMaxMs.toFixed(1)}ms  srv ${t.dtSrvMaxMs.toFixed(1)}ms\n` +
        `ERR     pos ${t.errPosMax.toFixed(3)}u  hdg ${t.errDegMax.toFixed(1)}°\n` +
        `TURN    lag ${t.yawLagDeg.toFixed(1)}°  lead ${t.extrapAvgMs.toFixed(0)}ms`;

      tick++;
      if (tick % 4 === 0 && roomPhaseRef.current === 'playing') {
        console.log(
          `[net] build=${__BUILD_SHA__} rtt=${lastMs ?? -1}ms(max=${maxMs}) fps=${t.fps} rx=${t.rxHz}Hz tx=${txHz}Hz gap=${t.dtRecvAvgMs.toFixed(1)}/${t.dtRecvMaxMs.toFixed(1)}ms srvMax=${t.dtSrvMaxMs.toFixed(1)}ms errPos=${t.errPosMax.toFixed(3)}u errHdg=${t.errDegMax.toFixed(1)}deg yawLag=${t.yawLagDeg.toFixed(1)}deg lead=${t.extrapAvgMs.toFixed(0)}ms`,
        );
      }
    }, 500);

    return () => window.clearInterval(id);
  }, []);

  const currentPlayer = room?.players.find((p) => p.id === playerId) ?? null;
  const inMatch = room !== null && room.phase !== 'lobby';
  const isMatchOver = inMatch && room.phase === 'match_over';
  const lobbyExpiryWarning = room?.expiryWarning ? (
    <div className="room-expiry-warning" role="status">
      <span>This room will close soon due to inactivity.</span>
      <button type="button" className="btn-secondary" onClick={() => sendMessage({ type: 'extend_lobby' })}>
        Keep Room Open
      </button>
    </div>
  ) : null;

  // Sync Match Victory <dialog> top-layer modal state
  useEffect(() => {
    const dialog = victoryDialogRef.current;
    if (!dialog) return;
    if (isMatchOver) {
      if (settingsDialogRef.current?.open) {
        settingsDialogRef.current.close();
      }
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isMatchOver]);
  const canPauseSolo =
    inMatch &&
    Boolean(currentPlayer?.isHost) &&
    (room.isSolo || room.players.length === 1) &&
    (room.phase === 'countdown' || room.phase === 'playing' || room.phase === 'round_over');
  const showTurboBar =
    inMatch && (room.phase === 'countdown' || room.phase === 'playing') && Boolean(currentPlayer?.isAlive);
  const isSpectating =
    inMatch && (room.phase === 'playing' || room.phase === 'round_over') && !currentPlayer?.isAlive;

  // Freeze server simulation, 3D scene, and audio bus while Settings / ESC menu is open in Solo mode
  useEffect(() => {
    const shouldPause = settingsOpen && canPauseSolo;
    sceneRef.current?.setPaused(shouldPause);
    audioRef.current?.setPaused(shouldPause);
    if (canPauseSolo) {
      sendMessage({ type: 'set_paused', paused: settingsOpen });
    }
  }, [settingsOpen, canPauseSolo, sendMessage]);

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

  const startSteerTracking = (
    e: ReactPointerEvent<HTMLElement>,
    requireDeadband: boolean,
  ) => {
    if (activeSteerPointerRef.current !== null) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }

    activeSteerPointerRef.current = {
      id: e.pointerId,
      lastX: e.clientX,
      originX: e.clientX,
      deadbandUnlocked: !requireDeadband,
    };
  };

  const handleSteerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activeSteerPointerRef.current !== null) return;

    e.preventDefault();
    startSteerTracking(e, false);
  };

  const handleSteerPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const active = activeSteerPointerRef.current;
    if (!active || active.id !== e.pointerId) return;

    if (!active.deadbandUnlocked) {
      if (Math.abs(e.clientX - active.originX) < BOOST_TAP_STEER_DEADBAND_PX) {
        return;
      }
      active.deadbandUnlocked = true;
      active.lastX = e.clientX;
      return;
    }

    const stepDx = e.clientX - active.lastX;
    if (stepDx === 0) return;
    active.lastX = e.clientX;

    if (roomPhaseRef.current === 'playing' && localAliveRef.current && !settingsOpenRef.current) {
      const sens = BASE_TOUCH_SWIPE_SENSITIVITY * settingsRef.current.swipeScale;
      localYawRef.current = normalizeAngle(localYawRef.current + stepDx * sens);
      sceneRef.current?.setLocalYaw(localYawRef.current);
    }
  };

  const handleSteerPointerEnd = (e: ReactPointerEvent<HTMLElement>) => {
    if (activeSteerPointerRef.current?.id !== e.pointerId) return;
    resetSteerControl();
  };

  const handleTouchBoostDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const canFireBoost =
      roomPhaseRef.current === 'playing' &&
      localAliveRef.current &&
      lastBoostStateRef.current.cooldown <= 0 &&
      !lastBoostStateRef.current.boosting;

    if (canFireBoost) {
      navigator.vibrate?.(25);
      pendingBoostRef.current = true;
    }

    // Pass through horizontal swipes starting on the Boost button whenever no other finger is
    // already steering (instant 0px response while charging; 10px deadband when firing boost).
    startSteerTracking(e, canFireBoost);
  };

  const matchWinnerNames =
    room?.winnerIds
      .map((id) => room.players.find((p) => p.id === id)?.name)
      .filter((name): name is string => Boolean(name)) ?? [];

  const handleStartMatch = () => {
    settingsOpenRef.current = false;
    setSettingsOpen(false);
    if (settingsDialogRef.current?.open) {
      settingsDialogRef.current.close();
    }
    if (victoryDialogRef.current?.open) {
      victoryDialogRef.current.close();
    }
    if (!touchEnabledRef.current) {
      requestLock();
    }
    sendMessage({ type: 'start_game' });
  };

  const handleStartSolo = () => {
    settingsOpenRef.current = false;
    setSettingsOpen(false);
    if (settingsDialogRef.current?.open) {
      settingsDialogRef.current.close();
    }
    if (!touchEnabledRef.current) {
      requestLock();
    }
    cancelMultiplayer();
    localSoloRef.current?.dispose();
    const session = new LocalSoloSession(handleServerMessage);
    localSoloRef.current = session;
    session.start(playerName);
  };

  const reportCopyOutcome = useCallback((ok: boolean) => {
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    setCopyFeedbackState(null);
    setCopyStatusText('');

    let message = ok ? 'Link copied' : 'Copy failed';
    if (message === lastCopyAnnounceRef.current) {
      message += '\u00A0';
    }
    lastCopyAnnounceRef.current = message;

    window.requestAnimationFrame(() => {
      setCopyFeedbackState(ok ? 'copied' : 'failed');
      setCopyStatusText(message);
    });

    copyFeedbackTimerRef.current = window.setTimeout(() => {
      copyFeedbackTimerRef.current = null;
      setCopyFeedbackState(null);
      setCopyStatusText('');
    }, 2000);
  }, []);

  const handleCopyInviteLink = useCallback(
    async (code: string) => {
      const inviteUrl = buildRoomInviteUrl(code);
      try {
        if (!navigator.clipboard?.writeText) {
          throw new Error('Clipboard API unavailable');
        }
        await navigator.clipboard.writeText(inviteUrl);
        reportCopyOutcome(true);
      } catch {
        const ok = legacyClipboardCopy(inviteUrl);
        reportCopyOutcome(ok);
      }
    },
    [reportCopyOutcome],
  );

  const handleShareInviteLink = useCallback(
    async (code: string) => {
      const inviteUrl = buildRoomInviteUrl(code);
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
          await navigator.share({
            title: 'Zoomers',
            text: `Join Room ${code} on Zoomers`,
            url: inviteUrl,
          });
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            return;
          }
          if ((err as { name?: string } | null)?.name === 'AbortError') {
            return;
          }
        }
      }
      await handleCopyInviteLink(code);
    },
    [handleCopyInviteLink],
  );

  const handleDismissInvite = () => {
    cancelMultiplayer();
    setInvitedRoomCode(null);
    setRoomCodeInput('');
    setErrorMessage(null);
    syncRoomParamInUrl(null);
  };

  const handleInviteJoinSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!invitedRoomCode || connectionState === 'connecting') return;
    sendMessage({
      type: 'join_room',
      code: invitedRoomCode,
      playerName,
    });
  };

  const canNativeShare =
    touchEnabled && typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const hasCustomSensitivity = touchEnabled
    ? settings.swipeScale !== 1
    : settings.mouseScale !== 1 || settings.keyTurnScale !== 1;

  return (
    <div className="viewport">
      <canvas ref={canvasRef} className="arena-canvas" />

      {NET_DEBUG_ENABLED && <pre ref={netDebugHudRef} className="net-debug-hud" aria-hidden="true" />}

      {/* Lobby / Room Creation */}
      {(!room || room.phase === 'lobby') && (
        <>
          <div className="status-bar">
            <span className="pill">Server: {connectionState === 'idle' ? 'on demand' : connectionState}</span>
            <button
              type="button"
              className="gear-btn"
              aria-label="Open Settings"
              title="Settings (ESC)"
              onClick={openSettings}
            >
              <GearIcon />
            </button>
          </div>

          <div className="hud-overlay">
            <div className="panel">
              <h1 className="title">Zoomers</h1>
              <p className="subtitle">Survival Arena • First to {WINS_TO_VICTORY} Wins</p>

              {connectionState === 'connecting' && (
                <div className="connection-notice">
                  <span role="status">{connectionNotice}</span>
                  <button type="button" className="btn-link-subtle" onClick={cancelMultiplayer}>
                    Cancel
                  </button>
                </div>
              )}
              {errorMessage && <div className="error-banner" role="alert">{errorMessage}</div>}
              {lobbyExpiryWarning}

              {!room ? (
                invitedRoomCode ? (
                  <form className="invite-join-form" onSubmit={handleInviteJoinSubmit}>
                    <div className="invite-target-badge">
                      <span className="label-small">INVITED TO ROOM</span>
                      <span className="invite-target-code">{invitedRoomCode}</span>
                    </div>

                    <div className="field">
                      <label htmlFor="player-name">Callsign</label>
                      <input
                        id="player-name"
                        type="text"
                        maxLength={18}
                        placeholder="Enter your name"
                        autoComplete="nickname"
                        enterKeyHint="go"
                        value={playerName}
                        onChange={(e) => setPlayerName(e.target.value)}
                      />
                    </div>

                    <button
                      type="submit"
                      className="btn-primary"
                      disabled={connectionState === 'connecting'}
                    >
                      Join Room {invitedRoomCode}
                    </button>

                    <button
                      type="button"
                      className="btn-link-subtle"
                      onClick={handleDismissInvite}
                    >
                      Create or join another room
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="field">
                      <label htmlFor="player-name">Callsign</label>
                      <input
                        id="player-name"
                        type="text"
                        maxLength={18}
                        placeholder="Enter your name"
                        autoComplete="nickname"
                        value={playerName}
                        onChange={(e) => setPlayerName(e.target.value)}
                      />
                    </div>

                    <div className="home-actions">
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={connectionState === 'connecting'}
                        onClick={() => sendMessage({ type: 'create_room', playerName })}
                      >
                        Create Room
                      </button>
                      <button
                        type="button"
                        className="btn-secondary btn-solo"
                        onClick={handleStartSolo}
                      >
                        Play Solo
                      </button>
                    </div>

                    <div className="divider">OR JOIN WITH 4-LETTER CODE</div>

                    <form
                      className="row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (
                          connectionState === 'connecting' ||
                          roomCodeInput.trim().length !== ROOM_CODE_LENGTH
                        ) {
                          return;
                        }
                        sendMessage({
                          type: 'join_room',
                          code: roomCodeInput,
                          playerName,
                        });
                      }}
                    >
                      <label htmlFor="room-code-input" className="visually-hidden">
                        4-letter room code
                      </label>
                      <input
                        id="room-code-input"
                        className="code-input"
                        type="text"
                        maxLength={ROOM_CODE_LENGTH}
                        placeholder="ABCD"
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        enterKeyHint="go"
                        value={roomCodeInput}
                        onChange={(e) => setRoomCodeInput(e.target.value.toUpperCase())}
                      />
                      <button
                        type="submit"
                        className="btn-secondary"
                        disabled={
                          connectionState === 'connecting' ||
                          roomCodeInput.trim().length !== ROOM_CODE_LENGTH
                        }
                      >
                        Join
                      </button>
                    </form>
                  </>
                )
              ) : (
                <>
                  <div className="room-card">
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

                    <div className="invite-bar">
                      {canNativeShare ? (
                        <>
                          <button
                            type="button"
                            className="btn-secondary invite-share-btn"
                            onClick={() => void handleShareInviteLink(room.code)}
                          >
                            <ShareIcon />
                            <span>Share Invite</span>
                          </button>
                          <div className="invite-copy-wrap">
                            <button
                              type="button"
                              className="btn-secondary invite-copy-btn"
                              data-copied={copyFeedbackState === 'copied' ? '' : undefined}
                              data-failed={copyFeedbackState === 'failed' ? '' : undefined}
                              onClick={() => void handleCopyInviteLink(room.code)}
                            >
                              {copyFeedbackState === 'copied' ? <CheckIcon /> : <LinkIcon />}
                              <span>Copy Link</span>
                            </button>
                            <span
                              role="status"
                              className={`invite-copy-tip ${copyFeedbackState ? 'is-visible' : ''}`}
                              data-state={copyFeedbackState ?? undefined}
                            >
                              {copyStatusText}
                            </span>
                          </div>
                        </>
                      ) : (
                        <div className="invite-copy-wrap is-full">
                          <button
                            type="button"
                            className="btn-secondary invite-copy-btn is-full"
                            data-copied={copyFeedbackState === 'copied' ? '' : undefined}
                            data-failed={copyFeedbackState === 'failed' ? '' : undefined}
                            onClick={() => void handleCopyInviteLink(room.code)}
                          >
                            {copyFeedbackState === 'copied' ? <CheckIcon /> : <LinkIcon />}
                            <span>Copy Invite Link</span>
                          </button>
                          <span
                            role="status"
                            className={`invite-copy-tip ${copyFeedbackState ? 'is-visible' : ''}`}
                            data-state={copyFeedbackState ?? undefined}
                          >
                            {copyStatusText}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  <ul className="player-list">
                    {room.players.map((player) => (
                      <li key={player.id} className="player-item lobby-player">
                        <span className="player-name">
                          {player.id !== playerId && (
                            <span className="swatch" style={{ backgroundColor: player.color }} />
                          )}
                          <span>
                            {player.name}
                            {player.isHost ? ' (Host)' : ''}
                            {player.id === playerId ? ' • You' : ''}
                          </span>
                        </span>
                        {player.id === playerId && (
                          <VehiclePicker
                            scene={sceneRef.current}
                            color={player.color}
                            players={room.players}
                            access={vehicleAccess}
                            onColor={(color) => sendMessage({ type: 'set_color', color })}
                            selected={player.vehicleId ?? 'classic'}
                            onSelect={(vehicleId) => sendMessage({ type: 'set_vehicle', vehicleId })}
                          />
                        )}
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
                    <strong>Controls:</strong>{' '}
                    {touchEnabled
                      ? 'Swipe anywhere to steer • Tap bolt button to boost'
                      : 'Move mouse to steer • Left Click (or Space) to boost'}
                  </div>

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
          {/* Top-left Settings / Pause Button */}
          {room.phase !== 'match_over' && (
            <button
              type="button"
              className="gear-btn in-game-gear-btn"
              aria-label="Settings and Pause Menu"
              title="Settings (ESC)"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={openSettings}
            >
              <GearIcon />
              {!touchEnabled && <span className="gear-esc-tag">ESC</span>}
            </button>
          )}

          {/* Top-right Read-Only Scoreboard / Solo Badge */}
          <div className={`scoreboard ${room.isSolo ? 'is-solo' : ''}`}>
            {room.isSolo ? (
              <div className="scoreboard-header">
                <span>SOLO</span>
                <span>ROUND {room.round}</span>
              </div>
            ) : (
              <>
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
              </>
            )}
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
              {currentPlayer?.isHost && room.players.length === 1 && (
                <button
                  type="button"
                  className="btn-secondary banner-action-btn"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() =>
                    sendMessage({ type: room.isSolo ? 'leave_room' : 'return_to_lobby' })
                  }
                >
                  {room.isSolo ? 'Exit Solo' : 'Back to Lobby'}
                </button>
              )}
            </div>
          )}

          {/* Desktop Bottom-center Turbo Boost Bar & Pointer Lock prompt */}
          {showTurboBar && !touchEnabled && (
            <div className="bottom-hud">
              {!pointerLocked && !settingsOpen && (
                <button type="button" className="lock-hint" onClick={requestLock}>
                  Click arena to lock mouse &amp; steer • ESC for menu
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

          {/* Mobile Multi-Touch Controls: Full-Screen Swipe-to-Steer + Boost Button */}
          {showTurboBar && touchEnabled && (
            <>
              <div
                className="touch-steer-zone"
                onPointerDown={handleSteerPointerDown}
                onPointerMove={handleSteerPointerMove}
                onPointerUp={handleSteerPointerEnd}
                onPointerCancel={handleSteerPointerEnd}
                onLostPointerCapture={handleSteerPointerEnd}
              />

              <button
                ref={boostBtnRef}
                type="button"
                className="touch-boost-btn"
                data-side={settings.boostSide}
                data-state="charging"
                aria-label="Boost"
                onPointerDown={handleTouchBoostDown}
                onPointerMove={handleSteerPointerMove}
                onPointerUp={handleSteerPointerEnd}
                onPointerCancel={handleSteerPointerEnd}
                onLostPointerCapture={handleSteerPointerEnd}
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

      {/* Match Victory Native Modal Dialog */}
      <dialog
        ref={victoryDialogRef}
        className="panel victory-panel modal-dialog"
        aria-labelledby={victoryTitleId}
        onPointerDown={(e) => e.stopPropagation()}
        onCancel={(e) => e.preventDefault()}
        {...({ closedby: 'none' } as Record<string, string>)}
      >
        {isMatchOver && room && (
          <>
            <div className="label-small">MATCH COMPLETE</div>
            {errorMessage && <div className="error-banner">{errorMessage}</div>}
            {lobbyExpiryWarning}
            <h1
              id={victoryTitleId}
              className="victory-title"
              tabIndex={currentPlayer?.isHost ? undefined : -1}
              autoFocus={!currentPlayer?.isHost}
            >
              {matchWinnerNames.length > 0
                ? `${matchWinnerNames.join(' & ')} Wins!`
                : 'Match Complete'}
            </h1>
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
                <button
                  type="button"
                  className="btn-primary"
                  autoFocus
                  onClick={handleStartMatch}
                >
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
          </>
        )}
      </dialog>

      {/* Universal Settings & Pause Native Modal Dialog (ESC on Desktop / Gear Icon on All Devices) */}
      <dialog
        ref={settingsDialogRef}
        className="panel settings-panel modal-dialog"
        aria-labelledby={settingsTitleId}
        onPointerDown={(e) => e.stopPropagation()}
        onCancel={(e) => {
          const now = performance.now();
          if (
            now - lastLockAutoOpenMsRef.current < 200 ||
            now - lastSettingsOpenMsRef.current < 200
          ) {
            e.preventDefault();
            return;
          }
          lastSettingsCloseMsRef.current = now;
        }}
        onClose={() => {
          const now = performance.now();
          lastSettingsCloseMsRef.current = now;
          if (settingsOpenRef.current) {
            // Skip pointer-relock if dismissed via ESC so the browser's ESC pointer-lock guard
            // never immediately unlocks and re-triggers Settings; backdrop clicks still relock.
            const closedViaEscape = now - lastEscapeKeyDownMsRef.current < 250;
            closeSettings(!closedViaEscape);
          }
        }}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <div className="settings-header">
          <div>
            <div className="label-small">
              {canPauseSolo ? 'GAME PAUSED' : inMatch ? 'GAME MENU' : 'PREFERENCES'}
            </div>
            <h1 id={settingsTitleId} className="settings-title">
              Settings
            </h1>
          </div>
        </div>

        <div className="settings-section-row">
          <span className="settings-section-label">Controls</span>
          {hasCustomSensitivity && (
            <button
              type="button"
              className="settings-reset-btn"
              onClick={() =>
                updateSettings(
                  touchEnabled
                    ? { swipeScale: 1 }
                    : { mouseScale: 1, keyTurnScale: 1 },
                )
              }
            >
              Reset
            </button>
          )}
        </div>

        {touchEnabled ? (
          <>
            <div className="setting-group">
              <div className="setting-label-row">
                <label htmlFor="swipe-sens">Swipe Sensitivity</label>
                <span className="setting-value">{Math.round(settings.swipeScale * 100)}%</span>
              </div>
              <input
                id="swipe-sens"
                className="setting-slider"
                type="range"
                min={SENSITIVITY_MIN}
                max={SENSITIVITY_MAX}
                step={SENSITIVITY_STEP}
                value={settings.swipeScale}
                onChange={(e) => updateSettings({ swipeScale: Number(e.target.value) })}
              />
            </div>

            <fieldset className="setting-fieldset">
              <div className="setting-toggle-row">
                <div className="setting-toggle-copy">
                  <legend className="setting-fieldset-legend">Boost Side</legend>
                  <span className="setting-toggle-sub">Corner for your boost thumb</span>
                </div>
                <div className="segmented-control">
                  <label
                    className={`segmented-option ${settings.boostSide === 'left' ? 'is-selected' : ''}`}
                  >
                    <input
                      type="radio"
                      name="boost-side"
                      value="left"
                      className="visually-hidden"
                      checked={settings.boostSide === 'left'}
                      onChange={() => updateSettings({ boostSide: 'left' })}
                    />
                    <span>Left</span>
                  </label>
                  <label
                    className={`segmented-option ${settings.boostSide === 'right' ? 'is-selected' : ''}`}
                  >
                    <input
                      type="radio"
                      name="boost-side"
                      value="right"
                      className="visually-hidden"
                      checked={settings.boostSide === 'right'}
                      onChange={() => updateSettings({ boostSide: 'right' })}
                    />
                    <span>Right</span>
                  </label>
                </div>
              </div>
            </fieldset>
          </>
        ) : (
          <>
            <div className="setting-group">
              <div className="setting-label-row">
                <label htmlFor="mouse-sens">Mouse Sensitivity</label>
                <span className="setting-value">{Math.round(settings.mouseScale * 100)}%</span>
              </div>
              <input
                id="mouse-sens"
                className="setting-slider"
                type="range"
                min={SENSITIVITY_MIN}
                max={SENSITIVITY_MAX}
                step={SENSITIVITY_STEP}
                value={settings.mouseScale}
                onChange={(e) => updateSettings({ mouseScale: Number(e.target.value) })}
              />
            </div>

            <div className="setting-group">
              <div className="setting-label-row">
                <label htmlFor="key-sens">Key Turn Speed (A / D)</label>
                <span className="setting-value">{Math.round(settings.keyTurnScale * 100)}%</span>
              </div>
              <input
                id="key-sens"
                className="setting-slider"
                type="range"
                min={SENSITIVITY_MIN}
                max={SENSITIVITY_MAX}
                step={SENSITIVITY_STEP}
                value={settings.keyTurnScale}
                onChange={(e) => updateSettings({ keyTurnScale: Number(e.target.value) })}
              />
            </div>
          </>
        )}

        <div className="settings-divider" />

        <div className="settings-section-row">
          <span className="settings-section-label">Audio</span>
        </div>

        <div className="setting-group">
          <div className="setting-label-row">
            <label htmlFor="sound-vol">Sound Volume</label>
            <span className="setting-value">
              {settings.soundVolume <= 0 ? 'Muted' : `${Math.round(settings.soundVolume * 100)}%`}
            </span>
          </div>
          <input
            id="sound-vol"
            className="setting-slider"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={settings.soundVolume}
            onChange={(e) => {
              audioRef.current?.unlock();
              updateSettings({ soundVolume: Number(e.target.value) });
            }}
          />
        </div>

        <div className={`setting-toggle-row ${settings.soundVolume <= 0 ? 'is-muted' : ''}`}>
          <div className="setting-toggle-copy">
            <label
              id={trailPulseLabelId}
              htmlFor={trailPulseSwitchId}
              className="setting-toggle-title"
            >
              Trail Pulse
            </label>
            <span id={trailPulseDescId} className="setting-toggle-sub">
              Subtle rhythm as barriers spawn
            </span>
          </div>
          <button
            id={trailPulseSwitchId}
            type="button"
            role="switch"
            aria-checked={settings.trailPulse}
            aria-labelledby={trailPulseLabelId}
            aria-describedby={trailPulseDescId}
            className={`toggle-pill ${settings.trailPulse ? 'is-on' : ''}`}
            onClick={() => {
              audioRef.current?.unlock();
              updateSettings({ trailPulse: !settings.trailPulse });
            }}
          >
            <span className="toggle-pill-knob" aria-hidden="true" />
            <span className="toggle-pill-text" aria-hidden="true">
              {settings.trailPulse ? 'On' : 'Off'}
            </span>
          </button>
        </div>

        {room?.phase === 'lobby' && lobbyExpiryWarning}
        <div className="settings-actions">
          <button
            type="button"
            className="btn-primary"
            autoFocus
            onClick={() => closeSettings(true)}
          >
            {inMatch ? 'Resume' : 'Done'}
          </button>

          {inMatch && room.phase !== 'match_over' && (
            <>
              {room.isSolo ? (
                <button
                  type="button"
                  className="btn-secondary btn-leave"
                  onClick={() => {
                    closeSettings(false);
                    sendMessage({ type: 'leave_room' });
                  }}
                >
                  Exit Solo
                </button>
              ) : currentPlayer?.isHost ? (
                <div className="row">
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ flex: 1 }}
                    onClick={() => {
                      closeSettings(false);
                      sendMessage({ type: 'return_to_lobby' });
                    }}
                  >
                    Back to Lobby
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-leave"
                    style={{ flex: 1 }}
                    onClick={() => {
                      closeSettings(false);
                      sendMessage({ type: 'leave_room' });
                    }}
                  >
                    Leave Room
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-secondary btn-leave"
                  onClick={() => {
                    closeSettings(false);
                    sendMessage({ type: 'leave_room' });
                  }}
                >
                  Leave Match
                </button>
              )}
            </>
          )}
        </div>

        <p className="settings-build-footer">Build {__BUILD_SHA__}</p>
      </dialog>
    </div>
  );
}
