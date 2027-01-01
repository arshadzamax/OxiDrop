import test from 'node:test';
import assert from 'node:assert/strict';
import { SignalingClient } from '../src/SignalingClient.js';
import { WS_EVENTS } from '../src/constants.js';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    MockWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    if (this.onclose) this.onclose();
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    if (this.onopen) this.onopen();
  }

  triggerMessage(payload) {
    if (this.onmessage) {
      this.onmessage({ data: JSON.stringify(payload) });
    }
  }
}
MockWebSocket.instances = [];

test('SignalingClient registers user on open, emits room events, and cleans up on disconnect', () => {
  MockWebSocket.instances = [];
  const client = new SignalingClient({
    userId: 'web-test01',
    wsUrl: 'ws://localhost:5000',
    apiUrl: 'http://localhost:5000',
    WebSocketImpl: MockWebSocket,
    heartbeatIntervalMs: 60000,
    reconnectDelayMs: 60000,
  });

  const events = [];
  client.on('connected', (state) => events.push(['connected', state]));
  client.on(WS_EVENTS.ROOM_CREATED, (data) => events.push(['room_created', data.roomCode]));

  client.connect();
  assert.equal(MockWebSocket.instances.length, 1);

  // Calling connect() while CONNECTING should not open a second socket
  client.connect();
  assert.equal(MockWebSocket.instances.length, 1);

  const ws = MockWebSocket.instances[0];
  ws.triggerOpen();

  assert.deepEqual(ws.sent[0], { type: WS_EVENTS.REGISTER_USER, data: { userId: 'web-test01' } });
  assert.equal(client.createRoom(), true);
  assert.deepEqual(ws.sent[1], { type: WS_EVENTS.CREATE_ROOM, data: { userId: 'web-test01' } });

  const invalidJoin = client.joinRoom('bad');
  assert.equal(invalidJoin.ok, false);
  assert.equal(invalidJoin.reason, 'invalid_code');

  const validJoin = client.joinRoom(' A1B2C3 ');
  assert.equal(validJoin.ok, true);
  assert.equal(validJoin.roomCode, 'a1b2c3');
  assert.deepEqual(ws.sent[2], { type: WS_EVENTS.JOIN_ROOM, data: { userId: 'web-test01', roomCode: 'a1b2c3' } });

  ws.triggerMessage({ type: WS_EVENTS.ROOM_CREATED, data: { roomCode: 'deadbe' } });
  assert.deepEqual(events, [
    ['connected', true],
    ['room_created', 'deadbe'],
  ]);

  client.disconnect();
  assert.equal(client.isOpen(), false);
});

test('SignalingClient.fetchIceServers handles TURN discovery and offline fallback', async () => {
  const okClient = new SignalingClient({
    userId: 'u1',
    wsUrl: 'ws://localhost:5000',
    apiUrl: 'http://localhost:5000',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'turn:relay.test:443' }],
      }),
    }),
  });

  const okRes = await okClient.fetchIceServers();
  assert.equal(okRes.hasTurn, true);
  assert.equal(okRes.fromFallback, false);

  const failClient = new SignalingClient({
    userId: 'u1',
    wsUrl: 'ws://localhost:5000',
    apiUrl: 'http://localhost:5000',
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });

  const fallbackRes = await failClient.fetchIceServers();
  assert.equal(fallbackRes.hasTurn, false);
  assert.equal(fallbackRes.fromFallback, true);
  assert.ok(fallbackRes.iceServers.length >= 1);

  // Strict browser Window receiver check: fetch throws Illegal invocation if bound to SignalingClient
  function strictWindowFetch() {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ iceServers: [{ urls: 'turn:strict.test:443' }] }),
    });
  }
  const strictClient = new SignalingClient({
    userId: 'u2',
    wsUrl: 'ws://localhost:5000',
    apiUrl: 'http://localhost:5000',
    fetchImpl: strictWindowFetch,
  });
  const strictRes = await strictClient.fetchIceServers();
  assert.equal(strictRes.fromFallback, false);
  assert.equal(strictRes.hasTurn, true);
});
