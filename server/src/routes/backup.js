import { readJson, json, HttpError } from '../http.js';
import { config } from '../config.js';
import { BackupService } from '../backup-service.js';

export function register(router, service = null) {
  // Passing the parent-owned service also shares its scheduler and shutdown lifecycle.
  const backup = () => service ||= new BackupService();
  const read = (req) => readJson(req, config.maxBodyBytes);
  const limit = (query, key, fallback, max) => {
    const raw = query?.get(key);
    if (raw === null || raw === undefined) return fallback;
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw new HttpError(400, `${key} 必须是 1..${max} 的整数`, 'BAD_PARAM');
    return Number(raw);
  };
  router.add('GET', '/api/v1/backup/config', async (req, res, p, ctx) => {
    json(res, 200, backup().config(backup().auth(ctx)));
  });
  router.add('PUT', '/api/v1/backup/config', async (req, res, p, ctx) => {
    const b = await backup().auth(ctx, { write: true }), body = await read(req);
    json(res, 200, await backup().putConfig(b, body));
  });
  router.add('POST', '/api/v1/backup/check', async (req, res, p, ctx) => {
    const b = await backup().auth(ctx, { write: true });
    json(res, 200, await backup().check(b, await read(req)));
  });
  router.add('POST', '/api/v1/backup/report', async (req, res, p, ctx) => {
    const b = await backup().auth(ctx, { write: true });
    json(res, 200, backup().report(b, await read(req)));
  });
  router.add('GET', '/api/v1/backup/report', async (req, res, p, ctx) => {
    const b = backup().auth(ctx);
    json(res, 200, backup().runs(b, limit(ctx.query, 'limit', 20, 100), limit(ctx.query, 'days', 30, 36500)));
  });
  router.add('GET', '/api/v1/backup/runs', async (req, res, p, ctx) => {
    const b = backup().auth(ctx);
    json(res, 200, backup().runs(b, limit(ctx.query, 'limit', 20, 100), limit(ctx.query, 'days', 30, 36500)));
  });
  router.add('GET', '/api/v1/backup/stats', async (req, res, p, ctx) => {
    const b = backup().auth(ctx);
    json(res, 200, backup().runs(b, limit(ctx.query, 'limit', 10, 100), limit(ctx.query, 'days', 30, 36500)).devices);
  });
}
