import { MAX_PLAYERS_PER_ROOM } from './constants.js';
import type { ClientMessage } from './protocol.js';

const SECOND = 1_000;
const MINUTE = 60_000;
const MAX_IDLE_KEYS = 4096;

// Use integer credits. A bucket starts full and recovers its capacity over one period.
class Bucket {
  private credits: number;
  private updatedAt = 0;

  constructor(private readonly capacity: number, private readonly period: number) {
    this.credits = capacity * period;
  }

  take(now: number): boolean {
    if (now > this.updatedAt) {
      const earned = (now - this.updatedAt) * this.capacity;
      this.credits = Math.min(this.capacity * this.period, this.credits + earned);
      this.updatedAt = now;
    }
    if (this.credits < this.period) return false;
    this.credits -= this.period;
    return true;
  }
}

// The sixth invalid message in any rolling minute closes the socket.
// Unlike normal traffic this does not earn partial refills during the minute.
class InvalidWindow {
  private readonly times: number[] = [];
  private next = 0;

  constructor(private readonly capacity: number) {}

  take(now: number): boolean {
    const oldest = this.times[this.next];
    if (oldest !== undefined && now - oldest < MINUTE) return false;
    this.times[this.next] = now;
    this.next = (this.next + 1) % this.capacity;
    return true;
  }
}

function budgets(scale: number) {
  return {
    overall: new Bucket(120 * scale, SECOND),
    excess: new Bucket(120 * scale, MINUTE),
    player_input: new Bucket(90 * scale, SECOND),
    create_room: new Bucket(3 * scale, MINUTE),
    join_room: new Bucket(10 * scale, MINUTE),
    lobby: new Bucket(5 * scale, SECOND),
    start_game: new Bucket(6 * scale, MINUTE),
    ping: new Bucket(2 * scale, SECOND),
    invalid: new InvalidWindow(5 * scale),
  };
}

type Budgets = ReturnType<typeof budgets>;
type Action = keyof Budgets;

export function actionFor(type: ClientMessage['type']): Action {
  switch (type) {
    case 'set_color':
    case 'set_vehicle':
    case 'set_ready':
    case 'extend_lobby':
    case 'set_paused':
    case 'return_to_lobby':
    case 'leave_room':
    case 'start_solo':
      return 'lobby';
    default:
      return type;
  }
}

interface Entry {
  limits: Budgets;
  connections: number;
  releasedAt: number;
}

// Only connection open/close touches these maps. Idle entries expire after all
// buckets have refilled, with a hard cap even under rapid identity churn.
class BudgetPool {
  private readonly active = new Map<string, Entry>();
  private readonly idle = new Map<string, Entry>();

  constructor(private readonly scale: number) {}

  acquire(key: string): Budgets {
    const now = Date.now();
    for (const [id, entry] of this.idle) {
      if (now - entry.releasedAt < MINUTE) break;
      this.idle.delete(id);
    }
    let entry = this.active.get(key) ?? this.idle.get(key);
    if (!entry) entry = { limits: budgets(this.scale), connections: 0, releasedAt: 0 };
    this.idle.delete(key);
    this.active.set(key, entry);
    entry.connections++;
    return entry.limits;
  }

  release(key: string): void {
    const entry = this.active.get(key);
    if (!entry || --entry.connections > 0) return;
    this.active.delete(key);
    entry.releasedAt = Date.now();
    this.idle.set(key, entry);
    if (this.idle.size > MAX_IDLE_KEYS) this.idle.delete(this.idle.keys().next().value!);
  }
}

export class MessageLimits {
  private readonly sessions = new BudgetPool(1);
  private readonly addresses = new BudgetPool(MAX_PLAYERS_PER_ROOM);

  connect(address: string, tabId?: string | null) {
    // A tab ID is an untrusted hint, never an identity or a way around the IP ceiling.
    const id = tabId && /^[a-f0-9]{32}$/.test(tabId) ? tabId : 'anonymous';
    const key = address + '/' + id;
    const session = this.sessions.acquire(key);
    const network = this.addresses.acquire(address);
    let nextNotice = 0;

    return {
      allow(action: Action, now: number): boolean {
        return session[action].take(now) && network[action].take(now);
      },
      tolerateExcess: (now: number) => session.excess.take(now),
      notify(now: number): boolean {
        if (now < nextNotice) return false;
        nextNotice = now + SECOND;
        return true;
      },
      release: () => {
        this.sessions.release(key);
        this.addresses.release(address);
      },
    };
  }
}
