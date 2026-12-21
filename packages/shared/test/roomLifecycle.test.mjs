import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoomManager, DEFAULT_ROOM_LIFECYCLE } from '../dist/roomManager.js';

function setup(t, settings = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  const manager = new RoomManager(settings);
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) manager.disconnectConnection(socket);
  });
  const connect = () => {
    const socket = {
      readyState: 1,
      messages: [],
      closeReason: null,
      send(data) { this.messages.push(JSON.parse(data)); },
    };
    sockets.push(socket);
    manager.registerConnection(socket, (reason) => {
      socket.closeReason = reason;
      socket.readyState = 3;
    }, 'test');
    return socket;
  };
  const tick = (ms) => t.mock.timers.tick(ms);
  return { manager, connect, tick };
}

function latestRoom(socket) {
  return socket.messages.findLast((message) => message.type === 'room_updated' || message.type === 'room_joined').room;
}

function createRoom(manager, socket, name = 'Host') {
  assert(manager.recordMessage(socket));
  manager.createRoom(socket, name);
  return latestRoom(socket).code;
}

function joinRoom(manager, socket, code, name = 'Friend') {
  assert(manager.recordMessage(socket));
  manager.joinRoom(socket, code, name);
}

function ping(manager, socket) {
  assert(manager.recordMessage(socket));
}

test('unassigned connections expire after ten seconds despite valid pings and failed joins', (t) => {
  const { manager, connect, tick } = setup(t);
  const socket = connect();
  tick(4000);
  ping(manager, socket);
  manager.joinRoom(socket, 'NONE', 'Rider');
  tick(5999);
  ping(manager, socket);
  assert.equal(socket.closeReason, null);
  tick(1);
  assert.match(socket.closeReason, /waiting to join/);
  assert.equal(manager.recordMessage(socket), false);
  assert.deepEqual(manager.getStats(), { activeRooms: 0, connectedPlayers: 0 });
});

test('leaving releases an empty room immediately and starts a new unassigned deadline', (t) => {
  const { manager, connect, tick } = setup(t);
  const socket = connect();
  tick(9000);
  createRoom(manager, socket);
  tick(5000);
  ping(manager, socket);
  manager.leaveRoom(socket);
  assert.equal(manager.getStats().activeRooms, 0);
  tick(9999);
  assert.equal(socket.closeReason, null);
  tick(1);
  assert.match(socket.closeReason, /waiting to join/);
});

test('a healthy connection does not extend a lobby; warning allows an explicit extension', (t) => {
  const { manager, connect, tick } = setup(t, { lobbyTimeoutMs: 100, warningMs: 20 });
  const host = connect();
  createRoom(manager, host);
  tick(70);
  ping(manager, host);
  manager.setReady(host, true); // Already ready, so the deadline is unchanged.
  manager.returnToLobby(host); // Already in the lobby.
  tick(10);
  assert.equal(latestRoom(host).expiryWarning, true);
  manager.extendLobby(host);
  assert.equal(latestRoom(host).expiryWarning, false);
  tick(80);
  assert.equal(latestRoom(host).expiryWarning, true);
  tick(20);
  assert.match(host.messages.at(-1).reason, /inactivity/);
  assert.equal(host.messages.at(-1).type, 'room_left');
  assert.equal(manager.getStats().activeRooms, 0);
  assert.equal(manager.recordMessage(host), false);
});

test('joining and changing readiness extend the lobby, while a failed join preserves membership', (t) => {
  const { manager, connect, tick } = setup(t, { lobbyTimeoutMs: 100, warningMs: 20 });
  const host = connect();
  const code = createRoom(manager, host);
  tick(70);
  const friend = connect();
  joinRoom(manager, friend, code);
  tick(70);
  manager.setReady(friend, true);
  manager.joinRoom(host, 'NONE', 'Host');
  assert.equal(manager.getStats().connectedPlayers, 2);
  tick(79);
  assert.equal(latestRoom(friend).expiryWarning, false);
  tick(1);
  assert.equal(latestRoom(host).expiryWarning, true);
  tick(20);
  assert.match(host.closeReason, /inactivity/);
  assert.match(friend.closeReason, /inactivity/);
  assert.deepEqual(manager.getStats(), { activeRooms: 0, connectedPlayers: 0 });
});

test('unresponsive lobby host is removed and host ownership migrates', (t) => {
  const { manager, connect, tick } = setup(t);
  const host = connect();
  const code = createRoom(manager, host);
  const friend = connect();
  joinRoom(manager, friend, code);
  tick(45000);
  ping(manager, friend);
  tick(14999);
  assert.equal(host.closeReason, null);
  tick(1);
  assert.match(host.closeReason, /stopped responding/);
  assert.equal(latestRoom(friend).players[0].isHost, true);
  assert.equal(latestRoom(friend).players.length, 1);
  assert.equal(manager.getStats().activeRooms, 1);
  assert.equal(manager.recordMessage(friend), true);
});

test('connection health continues counting through countdown and active play', (t) => {
  const { manager, connect, tick } = setup(t, { unresponsiveTimeoutMs: 5000 });
  const host = connect();
  const code = createRoom(manager, host);
  const friend = connect();
  joinRoom(manager, friend, code);
  manager.startGame(host);
  tick(3000);
  assert.equal(latestRoom(friend).phase, 'playing');
  ping(manager, friend);
  tick(1999);
  assert.equal(host.closeReason, null);
  tick(1);
  assert.match(host.closeReason, /stopped responding/);
  const room = latestRoom(friend);
  assert.equal(room.phase, 'round_over');
  assert.equal(room.players[0].isHost, true);
  assert.equal(room.players[0].score, 1);
});

test('countdown departures cancel the round instead of starting a tick loop with no riders', (t) => {
  const { manager, connect, tick } = setup(t);
  const host = connect();
  const code = createRoom(manager, host);
  const friend = connect();
  joinRoom(manager, friend, code);
  manager.startGame(host);
  const spectator = connect();
  joinRoom(manager, spectator, code);
  manager.disconnectConnection(host);
  manager.disconnectConnection(friend);
  assert.equal(latestRoom(spectator).phase, 'lobby');
  assert.equal(latestRoom(spectator).players[0].isHost, true);
  tick(10000);
  assert(!spectator.messages.some((message) => message.type === 'game_state'));
});

test('departing opponent during play awards the remaining rider and stops automatic solo restart', (t) => {
  const { manager, connect, tick } = setup(t);
  const host = connect();
  const code = createRoom(manager, host);
  const friend = connect();
  joinRoom(manager, friend, code);
  manager.startGame(host);
  tick(3000);
  assert.equal(latestRoom(host).phase, 'playing');
  manager.disconnectConnection(friend);
  assert.equal(latestRoom(host).phase, 'round_over');
  assert.equal(latestRoom(host).players[0].score, 1);
  tick(4000);
  assert.equal(latestRoom(host).phase, 'lobby');
  tick(10000);
  assert.equal(host.messages.filter((m) => m.type === 'round_started').length, 1);
});

test('paused server test drive returns to lobby and receives a fresh lobby expiry', (t) => {
  const { manager, connect, tick } = setup(t, { pausedTestDriveTimeoutMs: 100, lobbyTimeoutMs: 200, warningMs: 20 });
  const host = connect();
  createRoom(manager, host);
  manager.startGame(host);
  manager.setPaused(host, true);
  tick(99);
  ping(manager, host);
  manager.setPaused(host, true); // Duplicate requests cannot extend the pause.
  tick(1);
  assert.equal(latestRoom(host).phase, 'lobby');
  assert.equal(latestRoom(host).isPaused, false);
  assert.match(host.messages.at(-1).notice, /paused test drive expired/);
  tick(179);
  assert.equal(latestRoom(host).expiryWarning, false);
  tick(1);
  assert.equal(latestRoom(host).expiryWarning, true);
  tick(20);
  assert.match(host.closeReason, /inactivity/);
});

test('joining friends resume a paused test drive and cancel its expiry', (t) => {
  const { manager, connect, tick } = setup(t, { pausedTestDriveTimeoutMs: 100 });
  const host = connect();
  const code = createRoom(manager, host);
  manager.startGame(host);
  manager.setPaused(host, true);
  tick(50);
  const friend = connect();
  joinRoom(manager, friend, code);
  assert.equal(latestRoom(host).isPaused, false);
  tick(100);
  assert.equal(latestRoom(host).phase, 'countdown');
  assert.equal(latestRoom(host).players.length, 2);
});

test('active private rounds have no lobby or pause deadline', (t) => {
  const { manager, connect, tick } = setup(t, { lobbyTimeoutMs: 100, pausedTestDriveTimeoutMs: 100 });
  const host = connect();
  const code = createRoom(manager, host);
  const friend = connect();
  joinRoom(manager, friend, code);
  manager.startGame(host);
  tick(3000);
  assert.equal(latestRoom(host).phase, 'playing');
  tick(200);
  assert.equal(latestRoom(host).phase, 'playing');
  assert.equal(latestRoom(host).expiryWarning, false);
  assert.equal(manager.getStats().connectedPlayers, 2);
});

test('local solo practice never starts connection or expiry timers', (t) => {
  const { manager, tick } = setup(t);
  const socket = { readyState: 1, messages: [], send(data) { this.messages.push(JSON.parse(data)); } };
  t.after(() => manager.leaveCurrentRoom(socket));
  manager.startSolo(socket, 'Local rider');
  manager.setPaused(socket, true);
  tick(60 * 60 * 1000);
  assert.equal(latestRoom(socket).isPaused, true);
  assert.equal(latestRoom(socket).phase, 'countdown');
  assert.equal(manager.getStats().activeRooms, 1);
  manager.setPaused(socket, false);
  tick(3000);
  assert.equal(latestRoom(socket).phase, 'playing');
  manager.leaveCurrentRoom(socket);
  assert.equal(manager.getStats().activeRooms, 0);
});

test('a completed multiplayer match warns and expires on the post-match deadline', (t) => {
  const { manager, connect, tick } = setup(t, { unresponsiveTimeoutMs: 120_000 });
  const host = connect();
  const code = createRoom(manager, host);
  const friend = connect();
  joinRoom(manager, friend, code);
  manager.startGame(host);
  for (let round = 1; round <= 3; round += 1) {
    const started = host.messages.findLast((m) => m.type === 'round_started');
    const hostId = host.messages[0].playerId;
    const cycle = started.cycles.find((c) => c.playerId === hostId);
    assert.equal(started.round, round);
    tick(3000);
    manager.handlePlayerInput(host, cycle.heading + Math.PI / 4, false, 1);
    for (let i = 0; i < 600 && latestRoom(host).phase === 'playing'; i += 1) tick(17);
    assert.equal(latestRoom(host).players.find((p) => p.id === hostId).score, round);
    if (round < 3) tick(4000);
  }
  assert.equal(latestRoom(host).phase, 'match_over');
  const { postMatchTimeoutMs, warningMs } = DEFAULT_ROOM_LIFECYCLE;
  const waitFor = (ms) => {
    while (ms > 0) {
      const step = Math.min(ms, 15000);
      tick(step);
      ping(manager, host);
      ping(manager, friend);
      ms -= step;
    }
  };
  waitFor(postMatchTimeoutMs - warningMs);
  assert.equal(latestRoom(host).expiryWarning, true);
  manager.extendLobby(friend);
  assert.equal(latestRoom(host).expiryWarning, false);
  waitFor(postMatchTimeoutMs - 1);
  tick(1);
  assert.equal(manager.getStats().activeRooms, 0);
  assert.match(host.closeReason, /inactivity/);
});
