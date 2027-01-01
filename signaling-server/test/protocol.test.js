import test from 'node:test';
import assert from 'node:assert/strict';
import { WS_EVENTS, DEFAULT_ICE_SERVERS } from '@oxidrop/core';
import { router } from '../src/routes.js';

test('signaling-server routes module loads and binds @oxidrop/core contracts', () => {
  assert.ok(router);
  const routePaths = router.stack
    .filter((layer) => layer.route)
    .map((layer) => layer.route.path);

  assert.equal(routePaths.includes('/health'), true);
  assert.equal(routePaths.includes('/webrtc/ice-servers'), true);
  assert.equal(routePaths.includes('/rooms'), true);
  assert.equal(routePaths.includes('/rooms/:code'), true);
  assert.equal(WS_EVENTS.CREATE_ROOM, 'create_room');
  assert.ok(DEFAULT_ICE_SERVERS.length >= 1);
});
