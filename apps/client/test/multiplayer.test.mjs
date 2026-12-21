import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectMultiplayer } from '../src/multiplayer.ts';

const admission = { type: 'create_room', playerName: 'Rider' };
const joined = { type: 'room_joined', room: { code: 'TEST' } };

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
  const sockets = [], retries = [], failures = [], messages = [];
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() {
      super();
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
    receive(data) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close(code = 1006, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
    }
  };
  const client = connectMultiplayer({
    url: () => 'ws://localhost/ws',
    pingMs: 15_000,
    admission,
    onRetry: (attempt, total) => retries.push([attempt, total]),
    onFailure: (reason, code) => failures.push({ reason, code }),
    onMessage: message => messages.push(message),
    ...overrides,
  });
  t.after(() => {
    client.dispose();
    globalThis.WebSocket = original;
  });
  const tick = ms => t.mock.timers.tick(ms);
  return { client, sockets, retries, failures, messages, tick };
}

test('uses increasing randomized delays, then stops until a user tries again', t => {
  const { sockets, tick, retries, failures } = setup(t);
  t.mock.method(Math, 'random', () => 0.5);
  tick(0);
  for (const delay of [750, 1500, 3000]) {
    const count = sockets.length;
    sockets.at(-1).close();
    tick(delay - 1);
    assert.equal(sockets.length, count);
    tick(1);
    assert.equal(sockets.length, count + 1);
  }
  sockets.at(-1).close();
  tick(60_000);
  assert.deepEqual(retries, [[2, 4], [3, 4], [4, 4]]);
  assert.equal(sockets.length, 4);
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason, /unavailable/);
});

test('a stalled handshake expires and a late socket cannot submit the request', t => {
  const { sockets, tick, retries, messages } = setup(t);
  tick(0);
  tick(5000);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(retries.length, 1);
  tick(1000);
  sockets[0].open();
  sockets[0].receive(joined);
  assert.deepEqual(sockets[0].sent, []);
  assert.deepEqual(messages, []);
  sockets[1].open();
  sockets[1].receive(joined);
  assert.deepEqual(sockets[1].sent[0], admission);
  assert.deepEqual(messages, [joined]);
});

test('a pong without a room reply times out without replaying a create', t => {
  const { sockets, tick, failures } = setup(t);
  tick(0);
  sockets[0].open();
  sockets[0].receive({ type: 'pong' });
  tick(8000);
  tick(60_000);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(failures.length, 1);
});

test('explicit server rejections remain visible without automatic retries', t => {
  const { sockets, tick, retries, messages, failures } = setup(t);
  tick(0);
  const error = { type: 'error', code: 'RATE_LIMITED', message: 'Please wait.' };
  sockets[0].open();
  sockets[0].receive(error);
  tick(60_000);
  assert.deepEqual(messages, [error]);
  assert.deepEqual(retries, []);
  assert.deepEqual(failures, []);
});

test('lost room returns its code and never replays admission', t => {
  const { sockets, tick, failures } = setup(t);
  tick(0);
  sockets[0].open();
  sockets[0].receive(joined);
  sockets[0].close();
  tick(60_000);
  assert.equal(sockets.length, 1);
  assert.equal(failures[0].code, 'TEST');
  assert.match(failures[0].reason, /Connection lost/);
});

test('a silent connection is closed after two missed 15-second heartbeats', t => {
  const { sockets, tick, failures } = setup(t);
  tick(0);
  sockets[0].open();
  sockets[0].receive(joined);
  tick(15_000);
  sockets[0].receive({ type: 'pong' });
  tick(15_000);
  assert.deepEqual(failures, []);
  tick(15_000);
  assert.match(failures[0].reason, /stopped responding/);
  assert.equal(sockets[0].readyState, 3);
});

test('cancelling during backoff prevents another socket or error', t => {
  const { client, sockets, tick, failures } = setup(t);
  tick(0);
  sockets[0].close();
  client.dispose();
  tick(60_000);
  assert.equal(sockets.length, 1);
  assert.deepEqual(failures, []);
});

test('normal room departure cancels all timers and preserves the server notice', t => {
  const { sockets, tick, failures, messages } = setup(t);
  tick(0);
  sockets[0].open();
  sockets[0].receive(joined);
  const left = { type: 'room_left', reason: 'Lobby expired.' };
  sockets[0].receive(left);
  tick(60_000);
  assert.deepEqual(messages, [joined, left]);
  assert.deepEqual(failures, []);
  assert.equal(sockets.length, 1);
});

test('offline clients get an immediate message without starting a retry loop', t => {
  Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  t.after(() => { delete navigator.onLine; });
  const { sockets, failures, tick } = setup(t);
  tick(0);
  tick(60_000);
  assert.equal(sockets.length, 0);
  assert.match(failures[0].reason, /offline/);
});

test('an explicit busy close ends the attempt and gives a useful message', t => {
  const { sockets, tick, retries, failures } = setup(t);
  tick(0);
  sockets[0].close(1013);
  tick(60_000);
  assert.deepEqual(retries, []);
  assert.match(failures[0].reason, /busy/);
});

test('an invalid admission reply releases the pending client immediately', t => {
  const { sockets, tick, failures } = setup(t);
  tick(0);
  sockets[0].open();
  sockets[0].receive({ type: 'room_joined' });
  assert.match(failures[0].reason, /Unexpected multiplayer response/);
  assert.equal(sockets[0].readyState, 3);
});
