import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Exercise real native search against a temporary filesystem root, with a principal scoped to it.
test('native search returns scoped media with date/text pagination', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photos-native-'));
  const previous = { NAS_ROOTS: process.env.NAS_ROOTS, NAS_DATA: process.env.NAS_DATA, NAS_TOKEN: process.env.NAS_TOKEN };
  process.env.NAS_ROOTS = `/photos:${root}`;
  process.env.NAS_DATA = path.join(root, '.data');
  process.env.NAS_TOKEN = 'test-token';
  try {
    const dir = path.join(root, 'album');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'match.jpg'), 'a');
    await fs.writeFile(path.join(dir, 'other.png'), 'b');
    const { photosNative } = await import(`../src/photos-native.js?test=${Date.now()}`);
    const principal = { kind: 'device', userId: 'u1', dirs: ['album'] };
    const result = await photosNative.search(principal, { text: 'match', limit: 1 });
    assert.equal(result.count, 1);
    assert.equal(result.media[0].name, 'match.jpg');
    assert.equal(result.media[0].path, '/photos/album/match.jpg');
    assert.equal(result.truncated, false);
    await assert.rejects(() => photosNative.search({ ...principal, dirs: ['/photos/private'] }, { path: '/photos/album' }), { code: 'NO_DIR_ASSIGNED' });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
