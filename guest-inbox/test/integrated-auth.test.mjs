import assert from 'node:assert/strict';
import test from 'node:test';
import { adminToken, api, startApp } from './helpers.mjs';
import { forbidden } from '../lib/errors.mjs';

test('integrated inbox admin APIs trust the injected NAS admin identity and disable private login', async (t) => {
  const ctx = await startApp({
    authorizeAdmin: async (req) => {
      if (req.headers.authorization === 'Bearer nas-admin-session') return { kind: 'admin' };
      throw forbidden('ROOT_ONLY', 'NAS 管理员权限不足');
    },
  });
  t.after(() => ctx.stop());

  const denied = await api(ctx.base, '/api/admin/collections', { token: 'device-token' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'ROOT_ONLY');

  const accepted = await api(ctx.base, '/api/admin/collections', { token: 'nas-admin-session' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json.collections, []);

  const privateLogin = await api(ctx.base, '/api/admin/login', {
    method: 'POST',
    body: { password: 'test-admin-pass-123' },
  });
  assert.equal(privateLogin.status, 404);
});

test('switching to the shared NAS admin session revokes stored standalone inbox admin sessions', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.stop());
  const oldToken = await adminToken(ctx);
  assert.equal(ctx.app.store.state.sessions.some((session) => session.kind === 'admin'), true);

  await ctx.app.close();
  ctx.overrides.externalAdminAuth = true;
  ctx.overrides.authorizeAdmin = async () => ({ kind: 'admin' });
  await ctx.restart();

  assert.equal(ctx.app.store.state.sessions.some((session) => session.kind === 'admin'), false);
  assert.ok(oldToken);
});
