import test from 'node:test';
import assert from 'node:assert/strict';
import { androidImagePage, selectMediaBridge } from '../src/platform/native-media.ts';
import { mediaSelfTest } from '../src/platform/media-selftest.ts';

function media(total, rejectPath = false) {
  const visited = [];
  const queries = [];
  let closed = 0;
  const pa = { invoke(target, method, ...args) {
    switch (method) {
      case 'query':
        queries.push(args);
        if (rejectPath && args[1].includes('_data')) throw Error('restricted column');
        return { cols: args[1] };
      case 'getCount': return total;
      case 'getColumnIndex': return target.cols.indexOf(args[0]);
      case 'moveToPosition': visited.push(args[0]); target.row = args[0]; return true;
      case 'getString': return ({ _id: String(target.row), bucket_display_name: ['Camera', 'WeiXin', null][target.row % 3] })[target.cols[args[0]]];
      case 'getLong': return 1;
      case 'close': closed++; break;
    }
  } };
  return { page: (...args) => androidImagePage(pa, {}, 'images', ...args), visited, queries, closed: () => closed };
}

test('all images reads only the requested window, including Weixin and ungrouped images', async () => {
  const m = media(10000);
  const first = await m.page(120, 3);
  assert.deepEqual(first.rows.map(r => r.id), ['120', '121', '122']);
  assert.equal(first.rows[1].album, 'WeiXin');
  assert.equal(first.total, 10000);
  assert.equal(first.next, 123);
  assert.deepEqual(m.visited, [120, 121, 122]);
  assert.deepEqual(m.queries[0].slice(2), [null, null, 'date_added DESC, _id DESC']);
  assert.equal((await m.page(9999, 120)).next, 10000);
  assert.equal(m.closed(), 2);
});

test('switching sources releases the cursor and stops further reads', async () => {
  const m = media(627);
  await m.page(0, 120, () => m.visited.length === 2);
  assert.deepEqual(m.visited, [0, 1]);
  assert.equal(m.closed(), 1);
});

test('preview uses the first 12 rows of the same cursor, without truncating or mutating the result', async () => {
  const m = media(527);
  const previews = [];
  const page = await m.page(0, 120, undefined, (rows, total) => {
    assert.equal(total, 527);
    assert.equal(m.visited.length, 12);
    previews.push(rows);
  });
  assert.deepEqual(previews, [page.rows.slice(0, 12)]);
  assert.equal(page.next, 120);
  assert.equal(page.rows.length, 120);
  assert.equal(m.queries.length, 1);
  assert.equal(m.closed(), 1);
  const unexpected = () => assert.fail('no preview when appending or reading a short page');
  await m.page(120, 120, undefined, unexpected);
  await media(12).page(0, 120, undefined, unexpected);
});

test('cancelling after preview or throwing during preview still closes the cursor', async () => {
  const m = media(527);
  let cancelled = false;
  await m.page(0, 120, () => cancelled, () => { cancelled = true; });
  assert.equal(m.visited.length, 12);
  assert.equal(m.closed(), 1);
  await assert.rejects(m.page(0, 120, undefined, () => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(m.closed(), 2);
});

test('self-test samples up to 64 bytes separately from thumbnail availability', async () => {
  for (const size of [7, 9000000]) {
    const calls = [];
    const result = await mediaSelfTest({ id: 'p' }, {
      assetSize: async () => size,
      readAsset: async (...args) => { calls.push(args); return new Uint8Array(args[2]); },
    }, async () => 'file:///cache.jpg');
    assert.deepEqual(calls, [['p', 0, Math.min(64, size)]]);
    assert.match(result.join(' '), /地址可用.*读取成功/);
  }
});

test('self-test cannot mistake cached thumbnails for readable original data', async () => {
  const test = (size, thumb) => mediaSelfTest({ id: 'p' }, {
    assetSize: async () => size, readAsset: async () => new Uint8Array(1),
  }, thumb);
  assert.match((await test(100, async () => 'cached')).join(' '), /地址可用.*不完整/);
  assert.match((await test(0, async () => { throw Error('missing'); })).join(' '), /未取得缩略图.*未取得原图大小/);
});

test('providers without absolute path access still return all image buckets', async () => {
  const m = media(3, true);
  const page = await m.page(0, 120);
  assert.equal(page.rows.length, 3);
  assert.equal(page.rows[1].album, 'WeiXin');
  assert.equal(m.queries.length, 2);
  assert.equal(m.closed(), 1);
});

test('first permission request awaits the user and detects selected-only access', async () => {
  const images = 'android.permission.READ_MEDIA_IMAGES';
  const selected = 'android.permission.READ_MEDIA_VISUAL_USER_SELECTED';
  const legacy = 'android.permission.READ_EXTERNAL_STORAGE';
  try {
    for (const [sdk, expected, granted] of [[32, [legacy], legacy], [33, [images], images], [34, [images, selected], selected], [35, [images, selected], null]]) {
      let allowed, asked;
      globalThis.plus = { os: { name: 'Android' }, android: {
        runtimeMainActivity: () => ({}), importClass: () => ({ SDK_INT: sdk }),
        invoke: (_, method, p) => p === allowed ? 0 : null,
        requestPermissions(perms, done) {
          asked = perms;
          queueMicrotask(() => { allowed = granted; done(); });
        },
      } };
      const bridge = selectMediaBridge();
      assert.equal(await bridge.ensurePermission(), !!granted);
      assert.deepEqual(asked, expected);
      assert.equal(bridge.imageAccess(), !granted ? 'denied' : granted === selected ? 'limited' : 'full');
    }
  } finally { delete globalThis.plus; }
});
