import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoomManager } from '../dist/roomManager.js';
import { UsageMonitor } from '../dist/usage.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  const reports = [];
  const manager = new RoomManager({ unresponsiveTimeoutMs: 180_000 }, report => reports.push(report));
  const connect = address => {
    const socket = {
      readyState: 1,
      sent: [],
      send(data) { this.sent.push(data); },
      receive(message) { manager.handleMessage(this, JSON.stringify(message)); },
    };
    manager.registerConnection(socket, () => { socket.readyState = 3; }, address);
    t.after(() => manager.disconnectConnection(socket));
    return socket;
  };
  return { reports, manager, connect, tick: ms => t.mock.timers.tick(ms) };
}

test('reports one anonymous usage window with exact broadcast bytes and abuse totals', t => {
  const { reports, connect, manager, tick } = setup(t);
  tick(60_000);
  assert.equal(reports.length, 0);
  const host = connect('192.0.2.1');
  const guest = connect('192.0.2.2');
  host.receive({ type: 'create_room', playerName: 'Test🚀' });
  const code = JSON.parse(host.sent[0]).room.code;
  guest.receive({ type: 'join_room', code, playerName: '小龙' });
  for (let i = 0; i < 3; i++) guest.receive({ type: 'ping', clientTime: 42 });
  for (let i = 0; i < 6; i++) guest.receive({});
  tick(59_999);
  assert.equal(reports.length, 0);
  tick(1);
  assert.equal(reports.length, 1);
  const [summary] = reports;
  const sent = [...host.sent, ...guest.sent];
  assert.equal(summary.event, 'multiplayer_usage');
  assert.equal(summary.windowMs, 60_000);
  assert.equal(summary.activeRooms, 1);
  assert.equal(summary.activeMatches, 0);
  assert.equal(summary.connectedPlayers, 1);
  assert.equal(summary.connections, 1);
  assert.equal(summary.connectionsOpened, 2);
  assert.equal(summary.peakConnections, 2);
  assert.equal(summary.roomsCreated, 1);
  assert.equal(summary.incomingMessages, 11);
  assert.equal(summary.invalidMessages, 6);
  assert.equal(summary.rateLimitedMessages, 1);
  assert.equal(summary.abuseDisconnects, 1);
  assert.equal(summary.outgoingMessages, sent.length);
  assert.equal(summary.outgoingPayloadBytes, sent.reduce((n, data) => n + Buffer.byteLength(data), 0));
  assert.equal(summary.tickRateHz, null);
  assert.doesNotMatch(JSON.stringify(summary), /192\.0\.2|Test🚀|小龙|playerId|roomCode/);

  manager.disconnectConnection(host);
  tick(60_000);
  assert.equal(reports[1].connections, 0);
  assert.equal(reports[1].incomingMessages, 0);
  assert.equal(reports[1].roomsCreated, 0);
  tick(180_000);
  assert.equal(reports.length, 2);
  connect('192.0.2.3');
  tick(60_000);
  assert.equal(reports[2].connectionsOpened, 1);
});

test('counts applied gameplay inputs, elapsed ticks and matches independently of lobby time', t => {
  const { reports, connect, tick } = setup(t);
  const host = connect('host');
  const input = { type: 'player_input', seq: 1, targetYaw: 0, boostPressed: false };
  host.receive({ type: 'create_room', playerName: 'Rider' });
  host.receive(input);
  tick(56_900);
  host.receive({ type: 'start_game' });
  tick(3000);
  host.receive(input);
  for (let i = 0; i < 5; i++) tick(20);
  const [summary] = reports;
  assert.equal(summary.matchesStarted, 1);
  assert.equal(summary.activeMatches, 1);
  assert.equal(summary.gameplayInputs, 1);
  assert.equal(summary.inputsPerSecond, 1 / 60);
  assert.ok(summary.ticks > 0);
  assert.ok(summary.tickRateHz > 0);
});

test('combines tick intervals across rooms, includes stalls and tolerates a failed log sink', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  let attempts = 0;
  let sample;
  const monitor = new UsageMonitor(
    () => ({ activeRooms: 2, connections: 2, connectedPlayers: 2, activeMatches: 2 }),
    summary => {
      if (++attempts === 1) throw new Error('Log sink offline');
      sample = summary;
    },
  );
  monitor.connected(Date.now(), 2);
  t.mock.timers.tick(60_000);
  monitor.tick(20);
  monitor.tick(20);
  monitor.tick(80);
  t.mock.timers.tick(60_000);
  assert.equal(sample.tickRateHz, 25);
  assert.equal(sample.maxTickGapMs, 80);
  assert.equal(sample.peakConnections, 2);
});
