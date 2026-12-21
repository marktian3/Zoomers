import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoomManager } from '../dist/roomManager.js';
import { MAX_CLIENT_MESSAGE_BYTES, MAX_PLAYERS_PER_ROOM, parseClientMessage } from '../dist/index.js';

const create = { type: 'create_room', playerName: 'Host' };
const join = { type: 'join_room', code: 'NONE', playerName: 'Guest' };
const ping = { type: 'ping', clientTime: 1 };
const input = { type: 'player_input', targetYaw: 1, boostPressed: false, seq: 1 };

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  const manager = new RoomManager();
  const connect = (tab = 0, address = 'test') => {
    const socket = {
      readyState: 1,
      messages: [],
      closed: null,
      send(data) { this.messages.push(JSON.parse(data)); },
      receive(message) { manager.handleMessage(this, JSON.stringify(message)); },
    };
    manager.registerConnection(socket, (reason) => {
      socket.closed = reason;
      socket.readyState = 3;
    }, address, String(tab).padStart(32, '0'));
    t.after(() => manager.disconnectConnection(socket));
    return socket;
  };
  return { manager, connect, tick: (ms) => t.mock.timers.tick(ms) };
}

test('creation budget survives reconnect and refills independently of joining', (t) => {
  const { manager, connect, tick } = setup(t);
  const friend = connect(1);
  friend.receive(create);
  const host = connect();
  for (let i = 0; i < 3; i++) host.receive(create);
  assert.equal(host.messages.filter(m => m.type === 'room_joined').length, 3);
  manager.disconnectConnection(host);
  const retry = connect();
  retry.receive(create);
  assert.equal(retry.messages.at(-1).code, 'RATE_LIMITED');
  retry.receive({ ...join, code: friend.messages[0].room.code });
  assert.equal(retry.messages.at(-1).type, 'room_joined');
  tick(19_999);
  retry.receive(create);
  assert.equal(retry.messages.at(-1).code, 'RATE_LIMITED');
  tick(1);
  retry.receive(create);
  assert.equal(retry.messages.at(-1).type, 'room_joined');
});

test('failed joins count as attempts, never as malformed messages', (t) => {
  const { connect } = setup(t);
  const socket = connect();
  for (let i = 0; i < 11; i++) socket.receive(join);
  assert.equal(socket.messages.filter(m => m.code === 'ROOM_NOT_FOUND').length, 10);
  assert.equal(socket.messages.at(-1).code, 'RATE_LIMITED');
  socket.receive(create);
  assert.equal(socket.messages.at(-1).type, 'room_joined');
});

test('lobby controls share a bucket, match starts and pings each have their own', (t) => {
  const { manager, connect, tick } = setup(t);
  const socket = connect();
  const start = t.mock.method(manager, 'startGame', () => {});
  const ready = t.mock.method(manager, 'setReady', () => {});
  for (let i = 0; i < 4; i++) socket.receive({ type: 'extend_lobby' });
  for (let i = 0; i < 2; i++) socket.receive({ type: 'set_ready', ready: true });
  for (let i = 0; i < 7; i++) socket.receive({ type: 'start_game' });
  for (let i = 0; i < 3; i++) socket.receive(ping);
  assert.equal(ready.mock.callCount(), 1);
  assert.equal(start.mock.callCount(), 6);
  assert.equal(socket.messages.filter(m => m.type === 'pong').length, 2);
  assert.equal(socket.messages.filter(m => m.code === 'RATE_LIMITED').length, 1);
  tick(500);
  socket.receive(ping);
  assert.equal(socket.messages.filter(m => m.type === 'pong').length, 3);
});

test('invalid messages close on the sixth within a rolling minute, even across reconnects', (t) => {
  const { manager, connect, tick } = setup(t);
  const socket = connect();
  socket.receive(create);
  for (const raw of [null, '{', '{}', '{"type":"join_room"}', '{"type":"unknown"}']) {
    manager.handleMessage(socket, raw);
  }
  assert.equal(socket.messages.filter(m => m.code === 'INVALID_MESSAGE').length, 5);
  assert.equal(socket.closed, null);
  tick(59_999);
  manager.disconnectConnection(socket);
  const retry = connect();
  retry.receive({ ...input, targetYaw: 'bad' });
  assert.match(retry.closed, /invalid messages/);
  assert.equal(retry.messages.length, 0);
  tick(1);
  const later = connect();
  manager.handleMessage(later, null);
  assert.equal(later.messages[0].code, 'INVALID_MESSAGE');
});

test('text size is measured in UTF-8 bytes', () => {
  const raw = JSON.stringify({ ...create, playerName: '界'.repeat(669) });
  const exact = raw.padEnd(raw.length + MAX_CLIENT_MESSAGE_BYTES - Buffer.byteLength(raw));
  assert.equal(Buffer.byteLength(exact), MAX_CLIENT_MESSAGE_BYTES);
  assert.equal(parseClientMessage(exact).type, 'create_room');
  assert.equal(parseClientMessage(exact + ' '), null);
});

test('a full room sharing an IP can sustain 60 Hz steering with bursty delivery', (t) => {
  const { manager, connect, tick } = setup(t);
  const clients = Array.from({ length: MAX_PLAYERS_PER_ROOM }, (_, i) => connect(i));
  const steer = t.mock.method(manager, 'handlePlayerInput', () => {});
  for (let batch = 0; batch < 80; batch++) {
    tick(100);
    for (const client of clients) {
      for (let i = 0; i < 6; i++) client.receive(input);
      if (batch % 20 === 0) client.receive(ping);
    }
  }
  assert.equal(steer.mock.callCount(), 480 * clients.length);
  for (const client of clients) assert.equal(client.closed, null);
});

test('gameplay drops excess silently, then disconnects persistent floods', (t) => {
  const { manager, connect } = setup(t);
  const socket = connect();
  const steer = t.mock.method(manager, 'handlePlayerInput', () => {});
  for (let i = 0; i < 91; i++) socket.receive(input);
  assert.equal(steer.mock.callCount(), 90);
  assert.deepEqual(socket.messages, []);
  socket.receive(ping);
  assert.equal(socket.messages[0].type, 'pong');
  for (let i = 0; i < 200; i++) socket.receive(input);
  assert.match(socket.closed, /Too many messages/);
  assert.equal(steer.mock.callCount(), 90);
});

test('the overall ceiling stops processing before parsing more invalid traffic', (t) => {
  const { manager, connect } = setup(t);
  const socket = connect();
  for (let i = 0; i < 120; i++) socket.receive(input);
  manager.handleMessage(socket, '{');
  assert.deepEqual(socket.messages, []);
});

test('rotating tabs cannot exceed the shared network allowance', (t) => {
  const { manager, connect } = setup(t);
  for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i++) {
    const socket = connect(i);
    for (let j = 0; j < 3; j++) socket.receive(create);
    assert.equal(socket.messages.at(-1).type, 'room_joined');
    manager.disconnectConnection(socket);
  }
  const blocked = connect(100);
  blocked.receive(create);
  assert.equal(blocked.messages[0].code, 'RATE_LIMITED');
  const other = connect(100, 'different');
  other.receive(create);
  assert.equal(other.messages[0].type, 'room_joined');
});
