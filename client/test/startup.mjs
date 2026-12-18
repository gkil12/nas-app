import assert from 'node:assert/strict';
import test from 'node:test';
import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { createReadyGate } from '../src/core/ready.ts';
import { KEYS } from '../src/platform/storage.ts';
import { useConnectionStore } from '../src/stores/connection.ts';
import { useSettingsStore } from '../src/stores/settings.ts';

const PROFILE = {
  id: 'startup-test',
  name: 'Startup test NAS',
  lanUrl: 'https://nas.test:8686',
  wanUrl: '',
  token: 'test-device-token',
};

function pingResponse(version = 'initial') {
  return {
    ok: true,
    service: 'nas-sync',
    version,
    serverTime: 1,
    chunkSize: 4 * 1024 * 1024,
    roots: [`/photos/${version}`],
    defaultTarget: `/photos/${version}`,
    features: {},
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Every request must consume a response planned by the test. Even a regression
// that starts an unexpected reconnect stays inside this fake transport.
async function connectionFixture(t, profilePatch = {}) {
  const previousPinia = getActivePinia();
  const previousUni = Object.getOwnPropertyDescriptor(globalThis, 'uni');
  const pinia = createPinia();
  const profile = { ...PROFILE, ...profilePatch };
  const storage = new Map([
    [KEYS.profile, JSON.stringify(profile)],
    [KEYS.deviceId, 'startup-test-device'],
  ]);
  const requests = [];
  const responses = [];
  const allResponses = [];

  globalThis.uni = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key),
    getSystemInfoSync: () => ({ uniPlatform: 'h5', system: 'test' }),
  };
  t.mock.method(globalThis, 'fetch', (url, options) => {
    requests.push({ url: String(url), ...options });
    const response = responses.shift();
    return response?.promise ?? Promise.reject(new Error(`Unexpected test request: ${url}`));
  });

  setActivePinia(pinia);
  const settings = useSettingsStore(pinia);
  const connection = useConnectionStore(pinia);
  t.after(() => {
    connection.disconnect();
    // Resolve abandoned probes too, so failed assertions cannot leave real
    // adapter timeout timers pending for another four seconds.
    for (const response of allResponses) {
      response.resolve(jsonResponse({ error: 'test cleanup' }, 503));
    }
    disposePinia(pinia);
    setActivePinia(previousPinia);
    if (previousUni) Object.defineProperty(globalThis, 'uni', previousUni);
    else delete globalThis.uni;
  });
  await connection.restore();
  assert.equal(settings.loaded, true);
  assert.equal(settings.isApp, false);
  assert.equal(settings.hasProfile, true);
  assert.equal(requests.length, 0, 'restoring saved configuration must not probe the NAS');

  return {
    connection,
    settings,
    storage,
    requests,
    nextResponse() {
      const response = deferred();
      responses.push(response);
      allResponses.push(response);
      return {
        succeed(body = pingResponse()) {
          response.resolve(jsonResponse(body));
        },
        fail() {
          response.reject(new TypeError('simulated NAS unavailable'));
        },
      };
    },
  };
}

function assertDisconnected(connection) {
  assert.equal(connection.status, 'idle');
  assert.equal(connection.online, false);
  assert.equal(connection.client, null);
  assert.equal(connection.ping, null);
  assert.equal(connection.mode, null);
  assert.equal(connection.activeUrl, '');
  assert.deepEqual(connection.probes, []);
  assert.equal(connection.message, '已断开');
}

async function connectFixture(fixture, body = pingResponse()) {
  const response = fixture.nextResponse();
  const pending = fixture.connection.connect();
  response.succeed(body);
  assert.equal(await pending, true);
  assert.equal(fixture.connection.status, 'online');
}

test('ReadyGate notifies all onOpen subscribers once when startup finishes', async () => {
  const gate = createReadyGate();
  const calls = [];
  gate.onOpen(() => calls.push('first'));
  gate.onOpen(() => calls.push('second'));
  const waiting = gate.wait();
  assert.deepEqual(calls, []);
  assert.equal(gate.open(), true);
  assert.equal(await waiting, 'open');
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(gate.open(), false);
  await Promise.resolve();
  assert.deepEqual(calls, ['first', 'second']);
});

test('ReadyGate onOpen after opening runs once in a microtask', async () => {
  const gate = createReadyGate();
  gate.open();
  let calls = 0;
  gate.onOpen(() => calls++);
  assert.equal(calls, 0, 'a late subscription must not re-enter its caller synchronously');
  await Promise.resolve();
  assert.equal(calls, 1);
  gate.open();
  await Promise.resolve();
  assert.equal(calls, 1);
});

test('ReadyGate can cancel an already-open subscription before its microtask', async () => {
  const gate = createReadyGate();
  gate.open();
  const calls = [];
  const cancel = gate.onOpen(() => calls.push('cancelled'));
  gate.onOpen(() => calls.push('active'));
  cancel();
  cancel();
  assert.deepEqual(calls, []);
  await Promise.resolve();
  assert.deepEqual(calls, ['active']);
});

test('ReadyGate wait timeout still allows onOpen to recover after late startup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = createReadyGate();
  let reloads = 0;
  gate.onOpen(() => reloads++);
  const expired = gate.wait(25);
  t.mock.timers.tick(25);
  assert.equal(await expired, 'timeout');
  assert.equal(gate.isOpen, false);
  assert.equal(reloads, 0);

  const waiting = gate.wait(25);
  assert.equal(gate.open(), true);
  assert.equal(await waiting, 'open');
  assert.equal(reloads, 1, 'timing out a wait must not unsubscribe the late recovery callback');
  t.mock.timers.tick(25);
  assert.equal(await expired, 'timeout');
  assert.equal(await gate.wait(), 'open');
  assert.equal(reloads, 1);
});

test('ReadyGate cancelled subscriptions stay silent without removing other listeners', async () => {
  const gate = createReadyGate();
  const calls = [];
  const cancel = gate.onOpen(() => calls.push('cancelled'));
  gate.onOpen(() => calls.push('active'));
  cancel();
  cancel();
  gate.open();
  await Promise.resolve();
  assert.deepEqual(calls, ['active']);
});

test('concurrent connect and auto-connect callers share one round of LAN/WAN probes', async (t) => {
  const fixture = await connectionFixture(t, { wanUrl: 'https://wan.nas.test' });
  const { connection, settings, requests, storage } = fixture;
  const lan = fixture.nextResponse();
  const wan = fixture.nextResponse();
  const first = connection.connect();
  const second = connection.connect();
  const automatic = connection.tryAutoConnect();
  assert.equal(connection.status, 'connecting');
  assert.deepEqual(requests.map((request) => request.url).sort(), [
    'https://nas.test:8686/api/v1/ping',
    'https://wan.nas.test/api/v1/ping',
  ]);
  assert.ok(requests.every((request) => request.method === 'GET'));

  lan.succeed();
  wan.succeed();
  // Pinia wraps action return values, so shared work is verified at the
  // transport boundary rather than by comparing the wrapper Promises.
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  await automatic;
  assert.equal(requests.length, 2);
  assert.equal(connection.online, true);
  assert.equal(connection.client.adapterName, 'fetch');
  assert.deepEqual(connection.ping, pingResponse());
  assert.equal(settings.profile.lastGoodUrl, connection.activeUrl);
  assert.equal(JSON.parse(storage.get(KEYS.profile)).lastGoodUrl, connection.activeUrl);
});

test('a failed shared connect round clears in-flight work so the next call can retry', async (t) => {
  const fixture = await connectionFixture(t);
  const { connection, requests } = fixture;
  const failed = fixture.nextResponse();
  const first = connection.connect();
  const second = connection.connect();
  assert.equal(requests.length, 1);
  failed.fail();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(connection.online, false);
  assert.equal(connection.client, null);
  assert.equal(connection.lastError.code, 'NO_CONNECTION');

  await connectFixture(fixture, pingResponse('retry'));
  assert.equal(requests.length, 2, 'retry must start a fresh probe instead of reusing the failed Promise');
  assert.deepEqual(connection.ping, pingResponse('retry'));
});

for (const outcome of ['success', 'failure']) {
  test(`disconnect ignores a pending connect's late ${outcome}`, async (t) => {
    const fixture = await connectionFixture(t);
    const { connection, settings, requests, storage } = fixture;
    const response = fixture.nextResponse();
    const pending = connection.connect();
    connection.disconnect();
    assertDisconnected(connection);
    if (outcome === 'success') response.succeed(pingResponse('stale'));
    else response.fail();

    assert.equal(await pending, false);
    assertDisconnected(connection);
    assert.equal(connection.lastError, null);
    assert.equal(settings.profile.lastGoodUrl, undefined);
    assert.equal(JSON.parse(storage.get(KEYS.profile)).lastGoodUrl, undefined);
    assert.equal(requests.length, 1);
  });
}

test('a disconnected old connect round cannot overwrite or clear a newer shared round', async (t) => {
  const fixture = await connectionFixture(t);
  const { connection, requests } = fixture;
  const oldResponse = fixture.nextResponse();
  const oldConnect = connection.connect();
  connection.disconnect();
  const newResponse = fixture.nextResponse();
  const newConnect = connection.connect();
  oldResponse.succeed(pingResponse('stale'));
  assert.equal(await oldConnect, false);
  assert.equal(connection.status, 'connecting');
  assert.equal(connection.client, null);

  const sharedNewConnect = connection.connect();
  assert.equal(requests.length, 2, 'settling the old round must not clear the new in-flight Promise');
  newResponse.succeed(pingResponse('fresh'));
  assert.deepEqual(await Promise.all([newConnect, sharedNewConnect]), [true, true]);
  assert.deepEqual(connection.ping, pingResponse('fresh'));
  assert.equal(connection.online, true);
});

for (const firstToFinish of ['old', 'new']) {
  test(`changing NAS profiles isolates probe rounds when the ${firstToFinish} round finishes first`, async (t) => {
    const fixture = await connectionFixture(t);
    const { connection, settings, requests, storage } = fixture;
    const oldResponse = fixture.nextResponse();
    const oldConnect = connection.connect();
    const newProfile = {
      ...PROFILE,
      id: 'replacement-profile',
      name: 'Replacement NAS',
      lanUrl: 'https://other-nas.test:9443',
      token: 'replacement-device-token',
      preferred: 'lan',
    };
    settings.updateProfile(newProfile);
    const newResponse = fixture.nextResponse();
    const newConnect = connection.connect();
    assert.equal(requests.length, 2, 'a changed profile must not share the previous profile probe');
    assert.equal(requests[1].url, `${newProfile.lanUrl}/api/v1/ping`);

    if (firstToFinish === 'old') {
      oldResponse.succeed(pingResponse('stale-profile'));
      assert.equal(await oldConnect, false);
      assert.equal(connection.status, 'connecting');
      assert.equal(connection.client, null);
      const sharedNewConnect = connection.connect();
      assert.equal(requests.length, 2, 'the old round must not clear the replacement round');
      newResponse.succeed(pingResponse('new-profile'));
      assert.deepEqual(await Promise.all([newConnect, sharedNewConnect]), [true, true]);
    } else {
      newResponse.succeed(pingResponse('new-profile'));
      assert.equal(await newConnect, true);
      const replacement = connection.client;
      oldResponse.succeed(pingResponse('stale-profile'));
      assert.equal(await oldConnect, false);
      assert.equal(connection.client, replacement);
    }

    const saved = { ...newProfile, lastGoodUrl: newProfile.lanUrl };
    assert.equal(connection.online, true);
    assert.equal(connection.activeUrl, newProfile.lanUrl);
    assert.deepEqual(connection.ping, pingResponse('new-profile'));
    assert.deepEqual(settings.profile, saved);
    assert.deepEqual(JSON.parse(storage.get(KEYS.profile)), saved);
  });
}

test('renaming the same NAS shares the current probe and preserves the newer name on save', async (t) => {
  const fixture = await connectionFixture(t);
  const { connection, settings, requests, storage } = fixture;
  const response = fixture.nextResponse();
  const first = connection.connect();
  const renamed = { ...settings.profile, name: 'Renamed while connecting' };
  settings.updateProfile(renamed);
  const second = connection.connect();
  assert.equal(requests.length, 1, 'a display-name edit must not create another probe round');
  response.succeed();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  const saved = { ...renamed, lastGoodUrl: PROFILE.lanUrl };
  assert.deepEqual(settings.profile, saved);
  assert.deepEqual(JSON.parse(storage.get(KEYS.profile)), saved);
});

test('online revalidate refreshes capabilities on the existing client', async (t) => {
  const fixture = await connectionFixture(t);
  await connectFixture(fixture);
  const client = fixture.connection.client;
  const response = fixture.nextResponse();
  const pending = fixture.connection.revalidate();
  response.succeed(pingResponse('refreshed'));
  await pending;
  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.connection.client, client);
  assert.equal(fixture.connection.online, true);
  assert.deepEqual(fixture.connection.ping, pingResponse('refreshed'));
});

test('a failed current revalidate still reconnects when no disconnect invalidates it', async (t) => {
  const fixture = await connectionFixture(t);
  await connectFixture(fixture);
  const client = fixture.connection.client;
  const response = fixture.nextResponse();
  const pending = fixture.connection.revalidate();
  const reconnect = fixture.nextResponse();
  reconnect.succeed(pingResponse('reconnected'));
  response.fail();
  await pending;
  assert.equal(fixture.requests.length, 3);
  assert.equal(fixture.connection.client, client, 'same-profile recovery preserves the upload queue client');
  assert.equal(fixture.connection.online, true);
  assert.deepEqual(fixture.connection.ping, pingResponse('reconnected'));
});

for (const outcome of ['success', 'failure']) {
  test(`disconnect invalidates an in-flight revalidate ping's late ${outcome}`, async (t) => {
    const fixture = await connectionFixture(t);
    await connectFixture(fixture);
    const response = fixture.nextResponse();
    const pending = fixture.connection.revalidate();
    assert.equal(fixture.requests.length, 2);
    fixture.connection.disconnect();
    assertDisconnected(fixture.connection);
    if (outcome === 'success') response.succeed(pingResponse('stale'));
    else response.fail();
    await pending;

    assertDisconnected(fixture.connection);
    assert.equal(fixture.requests.length, 2, 'a stale failed ping must not start a reconnect');
  });
}

for (const outcome of ['success', 'failure']) {
  test(`a stale revalidate ${outcome} cannot change a replacement connection`, async (t) => {
    const fixture = await connectionFixture(t);
    await connectFixture(fixture);
    const response = fixture.nextResponse();
    const pending = fixture.connection.revalidate();
    fixture.connection.disconnect();
    await connectFixture(fixture, pingResponse('replacement'));
    const replacement = fixture.connection.client;
    if (outcome === 'success') response.succeed(pingResponse('stale'));
    else response.fail();
    await pending;

    assert.equal(fixture.requests.length, 3);
    assert.equal(fixture.connection.client, replacement);
    assert.equal(fixture.connection.online, true);
    assert.deepEqual(fixture.connection.ping, pingResponse('replacement'));
  });
}
