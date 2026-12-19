import assert from 'node:assert/strict';
import test from 'node:test';
import { GuestInboxClient, guestShareOrigin } from '../src/api/guestInbox.ts';
import { clearLegacyGuestInboxSession, KEYS } from '../src/platform/storage.ts';

test('guest management uses the NAS origin and the existing NAS admin bearer token', async () => {
  const requests = [];
  const http = {
    name: 'test',
    async send(request) {
      requests.push(request);
      return { status: 200, headers: {}, text: JSON.stringify({ collections: [] }) };
    },
  };
  const client = new GuestInboxClient({ baseUrl: 'https://nas.example:8686', http, token: 'nas-admin-session' });
  assert.deepEqual(await client.listCollections(), []);
  assert.equal(requests[0].url, 'https://nas.example:8686/api/v1/guest-inbox/admin/collections');
  assert.equal(requests[0].headers.authorization, 'Bearer nas-admin-session');
});

test('H5 share links retain the current app origin', () => {
  assert.equal(guestShareOrigin({ isH5: true, browserOrigin: 'https://photos.example:9443' }), 'https://photos.example:9443');
});

test('native share links prefer WAN, then last-good, then LAN', () => {
  assert.equal(guestShareOrigin({ isH5: false, wanUrl: 'https://nas.example:9443/path', lastGoodUrl: 'http://nas.local', lanUrl: 'http://192.168.1.2' }), 'https://nas.example:9443');
  assert.equal(guestShareOrigin({ isH5: false, wanUrl: '', lastGoodUrl: 'http://nas.local:8686/api', lanUrl: 'http://192.168.1.2' }), 'http://nas.local:8686');
  assert.equal(guestShareOrigin({ isH5: false, wanUrl: '', lastGoodUrl: '', lanUrl: 'http://192.168.1.2:8686' }), 'http://192.168.1.2:8686');
});

test('client storage has no independent guest admin session slot', () => {
  assert.equal(Object.hasOwn(KEYS, 'guestInboxSession'), false);
});

test('upgrade removes the retired Shiguang admin token from local storage', () => {
  const values = new Map([['nas.guestInboxSession.v1', '{"token":"old-token"}']]);
  globalThis.uni = {
    getStorageSync: (key) => values.get(key),
    setStorageSync: (key, value) => values.set(key, value),
    removeStorageSync: (key) => values.delete(key),
  };
  clearLegacyGuestInboxSession();
  assert.equal(values.has('nas.guestInboxSession.v1'), false);
});
