const WINDOW_MS = 60_000;

interface Activity {
  connections: number;
  connectedPlayers: number;
  activeRooms: number;
  activeMatches: number;
}

function newCounters() {
  return {
    connectionsOpened: 0,
    peakConnections: 0,
    roomsCreated: 0,
    matchesStarted: 0,
    incomingMessages: 0,
    outgoingMessages: 0,
    outgoingPayloadBytes: 0,
    gameplayInputs: 0,
    invalidMessages: 0,
    rateLimitedMessages: 0,
    abuseDisconnects: 0,
    ticks: 0,
    maxTickGapMs: 0,
  };
}

export type UsageSummary = Activity & ReturnType<typeof newCounters> & {
  event: 'multiplayer_usage';
  windowMs: number;
  inputsPerSecond: number;
  tickRateHz: number | null;
};

// One reporting window per server, independent of room count and gameplay timers.
export class UsageMonitor {
  counts = newCounters();
  private tickElapsedMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;

  constructor(
    private readonly activity: () => Activity,
    private readonly report: (summary: UsageSummary) => void,
  ) {}

  connected(now: number, connections: number): void {
    this.counts.connectionsOpened++;
    this.counts.peakConnections = Math.max(this.counts.peakConnections, connections);
    if (this.timer !== null) return;
    this.startedAt = now;
    this.timer = setInterval(() => this.flush(), WINDOW_MS);
  }

  tick(elapsedMs: number): void {
    this.counts.ticks++;
    this.tickElapsedMs += elapsedMs;
    this.counts.maxTickGapMs = Math.max(this.counts.maxTickGapMs, elapsedMs);
  }

  private flush(): void {
    const now = Date.now();
    const windowMs = Math.max(1, now - this.startedAt);
    const activity = this.activity();
    const summary: UsageSummary = {
      event: 'multiplayer_usage',
      windowMs,
      ...activity,
      ...this.counts,
      inputsPerSecond: this.counts.gameplayInputs * 1000 / windowMs,
      // Sum actual inter-tick intervals across rooms. Never count idle lobby time
      // or use the simulation's capped delta, which would hide server stalls.
      tickRateHz: this.tickElapsedMs > 0 ? this.counts.ticks * 1000 / this.tickElapsedMs : null,
    };

    this.startedAt = now;
    this.tickElapsedMs = 0;
    this.counts = newCounters();
    this.counts.peakConnections = activity.connections;
    // Include short sessions in a final aggregate without logging on each disconnect.
    if (activity.connections === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.report(summary);
    } catch {
      // A logging failure must not interrupt a match.
    }
  }
}
