import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  api,
  adminToken,
  completeUpload,
  createCollection,
  createUpload,
  guestToken,
  patchChunk,
  sha256,
  startApp,
} from './helpers.mjs';

const CATEGORIES = ['other', 'photography', 'baby', 'travel', 'project', 'wedding'];
const THEMES = ['minimal', 'nature', 'warm', 'wedding'];

async function patchCollection(ctx, admin, collection, body) {
  return api(ctx.base, `/api/admin/collections/${collection.id}`, {
    method: 'PATCH', token: admin, body,
  });
}

async function assertCollectionViews(ctx, admin, expected, token) {
  const publicRes = await api(ctx.base, `/api/public/collections/${expected.slug}`);
  assert.equal(publicRes.status, 200, publicRes.text);
  assert.equal(publicRes.json.collection.category, expected.category);
  assert.equal(publicRes.json.collection.theme, expected.theme);
  assert.equal('storagePath' in publicRes.json.collection, false);
  assert.equal('accessCodeHash' in publicRes.json.collection, false);
  assert.equal('fileCount' in publicRes.json.collection, false);

  const sessionRes = await api(ctx.base, '/api/session', { token });
  assert.equal(sessionRes.status, 200, sessionRes.text);
  assert.deepEqual(sessionRes.json.collection, publicRes.json.collection);

  const adminRes = await api(ctx.base, '/api/admin/collections', { token: admin });
  assert.equal(adminRes.status, 200, adminRes.text);
  const listed = adminRes.json.collections.find((item) => item.id === expected.id);
  assert.equal(listed.category, expected.category);
  assert.equal(listed.theme, expected.theme);
  assert.equal(listed.storagePath, expected.storagePath);
}

test('所有分类默认极简主题；未选分类时默认通用收件', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const neutral = await createCollection(ctx, { title: '通用文件收件箱' }, admin);
  assert.equal(neutral.category, 'other');
  assert.equal(neutral.theme, 'minimal');
  assert.equal(ctx.app.store.getCollectionById(neutral.id).theme, 'minimal');

  for (const category of CATEGORIES) {
    const collection = await createCollection(ctx, { title: `分类默认值 ${category}`, category }, admin);
    assert.equal(collection.category, category);
    assert.equal(collection.theme, 'minimal', `分类 ${category} 不能隐式改变主题`);
  }
});

test('全部分类与主题组合独立持久化，公开/管理/会话接口在重启后保持一致', async (t) => {
  // This matrix creates 24 valid guests in one minute; production keeps its 20/IP limit.
  const ctx = await startApp({ sessionPerIp: 30 });
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const created = [];
  for (const category of CATEGORIES) {
    for (const theme of THEMES) {
      const collection = await createCollection(ctx, {
        title: `${category} ${theme}`, category, theme, storagePath: `matrix/${category}/${theme}`,
      }, admin);
      assert.equal(collection.category, category);
      assert.equal(collection.theme, theme);
      const session = await api(ctx.base, `/api/public/collections/${collection.slug}/session`, {
        method: 'POST', body: {},
      });
      assert.equal(session.status, 200, session.text);
      assert.equal(session.json.collection.category, category);
      assert.equal(session.json.collection.theme, theme);
      created.push({ collection, token: session.json.token });
    }
  }
  await ctx.restart();
  for (const { collection, token } of created) {
    const stored = ctx.app.store.getCollectionById(collection.id);
    assert.equal(stored.category, collection.category);
    assert.equal(stored.theme, collection.theme);
    await assertCollectionViews(ctx, admin, collection, token);
  }
});

test('分类和主题 POST/PATCH 拒绝非法值且不留下部分变更', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '校验原始值', category: 'project', theme: 'nature' }, admin);
  const before = structuredClone(ctx.app.store.getCollectionById(collection.id));
  for (const field of ['category', 'theme']) {
    const invalid = field === 'category'
      ? ['unknown', 'minimal', 'Other', '', null, 1, true, [], {}]
      : ['unknown', 'photography', 'Minimal', '', null, 1, true, [], {}];
    for (const value of invalid) {
      const label = `${field}=${JSON.stringify(value)}`;
      const post = await api(ctx.base, '/api/admin/collections', {
        method: 'POST', token: admin, body: { title: '不应创建', [field]: value },
      });
      assert.equal(post.status, 422, label + ' ' + post.text);
      assert.equal(post.json.code, 'INVALID_FIELD');
      const patch = await patchCollection(ctx, admin, collection, { title: '不应修改', [field]: value });
      assert.equal(patch.status, 422, label + ' ' + patch.text);
      assert.equal(patch.json.code, 'INVALID_FIELD');
      assert.deepEqual(ctx.app.store.getCollectionById(collection.id), before);
    }
  }
  assert.equal(ctx.app.store.listCollections().length, 1);
  await ctx.restart();
  assert.deepEqual(ctx.app.store.getCollectionById(collection.id), before);
});

test('分类/主题 PATCH 不移动已有文件、不改变续传数据或存储配置', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, {
    title: '交付文件', category: 'photography', theme: 'nature', storagePath: 'deliveries/current',
  }, admin);
  const guest = await guestToken(ctx, collection.slug);
  const completeData = Buffer.from('completed-document-content');
  const complete = await createUpload(ctx, guest, {
    name: 'report.txt', relativePath: 'docs/report.txt', size: completeData.length,
    lastModified: 1, fingerprint: sha256(completeData),
  });
  assert.equal((await patchChunk(ctx, guest, complete.id, 0, completeData)).status, 200);
  assert.equal((await completeUpload(ctx, guest, complete.id)).status, 200);
  const pendingData = Buffer.from('partial-upload-stays-at-this-offset');
  const pending = await createUpload(ctx, guest, {
    name: 'raw.bin', relativePath: 'source/raw.bin', size: pendingData.length,
    lastModified: 2, fingerprint: sha256(pendingData),
  });
  assert.equal((await patchChunk(ctx, guest, pending.id, 0, pendingData.subarray(0, 11))).status, 200);
  const before = structuredClone(ctx.app.store.getCollectionById(collection.id));
  const uploads = structuredClone(ctx.app.store.state.uploads);
  const sessions = structuredClone(ctx.app.store.state.sessions);

  for (const theme of THEMES) {
    const changed = await patchCollection(ctx, admin, collection, { theme });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.json.collection.theme, theme);
    assert.equal(changed.json.collection.category, 'photography');
  }
  for (const category of CATEGORIES) {
    const changed = await patchCollection(ctx, admin, collection, { category });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.json.collection.category, category);
    assert.equal(changed.json.collection.theme, 'wedding', '修改分类不能自动覆盖主题');
  }
  const final = await patchCollection(ctx, admin, collection, { category: 'travel', theme: 'warm' });
  assert.equal(final.status, 200, final.text);
  const { category: ignoredCategory, theme: ignoredTheme, updatedAt: ignoredUpdate, ...stableBefore } = before;
  const { category, theme, updatedAt, ...stableAfter } = ctx.app.store.getCollectionById(collection.id);
  assert.deepEqual(stableAfter, stableBefore);
  assert.equal(category, 'travel');
  assert.equal(theme, 'warm');
  assert.deepEqual(ctx.app.store.state.uploads, uploads);
  assert.deepEqual(ctx.app.store.state.sessions, sessions);

  await ctx.restart();
  assert.deepEqual(ctx.app.store.state.uploads, uploads);
  assert.deepEqual(ctx.app.store.state.sessions, sessions);
  assert.deepEqual(await fsp.readFile(path.join(ctx.root, 'files', 'deliveries/current/docs/report.txt')), completeData);
  assert.deepEqual(await fsp.readFile(ctx.app.store.partPath(pending.id)), pendingData.subarray(0, 11));
  await assertCollectionViews(ctx, admin, { ...collection, category: 'travel', theme: 'warm' }, guest);
});

test('旧元数据缺少主题时始终返回 minimal，不因婚礼分类改写元数据', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const collection = await createCollection(ctx, { title: '已有婚礼邀请', category: 'wedding', theme: 'wedding' }, admin);
  const guest = await guestToken(ctx, collection.slug);
  delete ctx.app.store.getCollectionById(collection.id).theme;
  await ctx.app.store.persist();
  await ctx.restart();
  await assertCollectionViews(ctx, admin, { ...collection, theme: 'minimal' }, guest);
  assert.equal(Object.hasOwn(ctx.app.store.getCollectionById(collection.id), 'theme'), false);
  const metadata = JSON.parse(await fsp.readFile(ctx.app.config.metadataFile, 'utf8'));
  assert.equal(Object.hasOwn(metadata.collections.find((item) => item.id === collection.id), 'theme'), false);
});

test('新增中性演示不覆盖 wedding-demo、其他邀请、上传文件或现有会话', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const admin = await adminToken(ctx);
  const legacy = await createCollection(ctx, {
    title: '自行修改过的婚礼邀请', subtitle: '旧标题保留', category: 'wedding', theme: 'warm',
    description: '历史交付说明', storagePath: 'wedding-archive', recipientName: '原收件人',
  }, admin);
  ctx.app.store.getCollectionById(legacy.id).slug = 'wedding-demo';
  await ctx.app.store.persist();
  const legacyGuest = await guestToken(ctx, 'wedding-demo');
  const data = Buffer.from('already-delivered-originals');
  const upload = await createUpload(ctx, legacyGuest, {
    name: 'legacy.jpg', relativePath: 'originals/legacy.jpg', size: data.length,
    lastModified: 1, fingerprint: sha256(data),
  });
  assert.equal((await patchChunk(ctx, legacyGuest, upload.id, 0, data)).status, 200);
  assert.equal((await completeUpload(ctx, legacyGuest, upload.id)).status, 200);
  const other = await createCollection(ctx, { title: '其他收件邀请', category: 'project', theme: 'nature' }, admin);
  const otherGuest = await guestToken(ctx, other.slug);
  await createUpload(ctx, otherGuest, {
    name: 'pending.bin', relativePath: 'pending.bin', size: 123, lastModified: 2, fingerprint: 'pending-original',
  });
  const collections = structuredClone(ctx.app.store.state.collections);
  const uploads = structuredClone(ctx.app.store.state.uploads);
  const sessions = structuredClone(ctx.app.store.state.sessions);

  ctx.overrides.demo = true;
  ctx.overrides.seedDemo = true;
  await ctx.restart();
  for (const prior of collections) assert.deepEqual(ctx.app.store.getCollectionById(prior.id), prior);
  assert.deepEqual(ctx.app.store.state.uploads, uploads);
  assert.deepEqual(ctx.app.store.state.sessions, sessions);
  const neutral = ctx.app.store.getCollectionBySlug('inbox-demo');
  assert.equal(neutral.title, '文件就位，安心交付');
  assert.equal(neutral.category, 'other');
  assert.equal(neutral.theme, 'minimal');
  assert.equal(ctx.app.store.listCollections().length, collections.length + 1);
  assert.deepEqual(await fsp.readFile(path.join(ctx.root, 'files', 'wedding-archive/originals/legacy.jpg')), data);
  const legacySession = await api(ctx.base, '/api/session', { token: legacyGuest });
  assert.equal(legacySession.status, 200);
  assert.equal(legacySession.json.uploads[0].id, upload.id);
  assert.equal(legacySession.json.collection.title, '自行修改过的婚礼邀请');
  const seededState = structuredClone(ctx.app.store.state);
  assert.equal(await ctx.app.store.ensureDemoCollection(), false, '已有 inbox-demo 时不能重复种子');
  assert.deepEqual(ctx.app.store.state, seededState);
});

test('生产环境不创建中性或婚礼演示，即使请求 seedDemo', async (t) => {
  const ctx = await startApp({
    production: true, seedDemo: true, adminPassword: 'Correct-Horse-9-Battery',
  });
  t.after(() => ctx.stop());
  assert.equal(ctx.app.store.listCollections().length, 0);
  assert.equal((await api(ctx.base, '/api/public/collections/inbox-demo')).status, 404);
  assert.equal((await api(ctx.base, '/api/public/collections/wedding-demo')).status, 404);
});
