import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { HttpError, json, readJson } from './http.js';
import { safeResolve, PathError } from './safe-path.js';
import { assertWritePath } from './paths.js';
import { files, trash, audit, now, settings } from './db.js';
import { ownerOf, clientIp } from './auth.js';
import { moveFile } from './file-move.js';

const wrap = (e) => {
  if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
  throw e;
};
const list = (body, key = 'paths') => {
  const values = body?.[key];
  if (!Array.isArray(values) || values.length < 1) throw new HttpError(400, `缺少 ${key}`, 'MISSING_PATHS');
  if (values.length > 200) throw new HttpError(400, '一次最多处理 200 项', 'TOO_MANY');
  if (values.some((x) => typeof x !== 'string' || !x.trim())) throw new HttpError(400, `${key} 中含无效路径`, 'BAD_PATH');
  return [...new Set(values)];
};

export function register(router) {
  router.add('POST', '/api/v1/files/batch/move', async (req, res, p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const paths = list(body);
    if (typeof body.parent !== 'string' || !body.parent.trim()) throw new HttpError(400, '缺少 parent', 'MISSING_PARENT');
    const moved = [], failed = [];
    for (const filePath of paths) {
      try {
        const result = await moveFile({ path: filePath, parent: body.parent }, ctx);
        moved.push(result.path);
      } catch (e) { failed.push({ path: filePath, code: e.code || 'INTERNAL', message: e.message }); }
    }
    json(res, 200, { ok: failed.length === 0, moved, failed });
  });

  router.add('POST', '/api/v1/files/tags', async (req, res, p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const paths = list(body);
    const tags = Array.isArray(body.tags) ? [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))] : [];
    if (!tags.length || tags.length > 50 || tags.some((t) => t.length > 80)) throw new HttpError(400, 'tags 必须包含 1-50 个不超过 80 字符的标签', 'BAD_TAGS');
    if (!['add', 'remove'].includes(body.action)) throw new HttpError(400, 'action 只能是 add 或 remove', 'BAD_ACTION');
    const owner = ownerOf(ctx);
    const storeKey = `file-tags:${owner ?? '*'}`;
    let map;
    try { map = JSON.parse(settings.get(storeKey, '{}') || '{}'); } catch { map = {}; }
    let updated = 0;
    for (const filePath of paths) {
      let target;
      try { target = await safeResolve(filePath, config.roots); } catch (e) { wrap(e); }
      const rec = files.byPath(target.virtual, owner);
      if (owner != null && !rec) continue;
      const current = new Set(Array.isArray(map[target.virtual]) ? map[target.virtual] : []);
      for (const tag of tags) body.action === 'add' ? current.add(tag) : current.delete(tag);
      map[target.virtual] = [...current].sort();
      updated++;
    }
    settings.set(storeKey, JSON.stringify(map));
    json(res, 200, { ok: true, updated, tags: map });
  });

  router.add('GET', '/api/v1/files/tags', async (_req, res, _p, ctx) => {
    const owner = ownerOf(ctx);
    const storeKey = `file-tags:${owner ?? '*'}`;
    let tags;
    try { tags = JSON.parse(settings.get(storeKey, '{}') || '{}'); } catch { tags = {}; }
    json(res, 200, { ok: true, tags });
  });

  router.add('POST', '/api/v1/trash/restore-batch', async (req, res, p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const ids = list(body, 'ids');
    const owner = ownerOf(ctx), restored = [], failed = [];
    for (const id of ids) {
      const rec = trash.get(id);
      if (!rec || (owner != null && rec.owner_id !== owner)) { failed.push({ id, code: 'NOT_FOUND', message: '回收站里没有这一项' }); continue; }
      try {
        const target = await safeResolve(rec.virtual, config.roots);
        await assertWritePath(target.virtual, ctx.principal, config.roots);
        const st = await fsp.stat(rec.disk_path);
        if (!st.isFile()) throw new HttpError(404, '回收站文件不存在', 'BODY_MISSING');
        const existing = await fsp.lstat(target.abs).catch(() => null);
        if (existing) throw new HttpError(409, '原路径已被占用，请使用常规恢复接口生成新文件名', 'ALREADY_EXISTS');
        await fsp.mkdir(path.dirname(target.abs), { recursive: true });
        const hash = rec.sha256 || crypto.createHash('sha256').update(await fsp.readFile(rec.disk_path)).digest('hex');
        await fsp.rename(rec.disk_path, target.abs);
        files.insert({ sha256: hash, path: target.virtual, size: st.size, ownerId: rec.owner_id, deviceId: rec.device_id, uploadedAt: rec.uploaded_at ?? now() });
        trash.purgeOne(id);
        audit.add({ actor: ctx.principal?.name ?? null, action: 'restore', target: target.virtual, ip: clientIp(req) });
        restored.push({ id, path: target.virtual });
      } catch (e) { failed.push({ id, code: e.code || 'INTERNAL', message: e.message }); }
    }
    json(res, 200, { ok: failed.length === 0, restored, failed });
  });

  router.add('POST', '/api/v1/trash/purge-batch', async (req, res, p, ctx) => {
    const body = await readJson(req, config.maxBodyBytes);
    const ids = list(body, 'ids');
    const owner = ownerOf(ctx), purged = [], failed = [];
    for (const id of ids) {
      const rec = trash.get(id);
      if (!rec || (owner != null && rec.owner_id !== owner)) { failed.push({ id, code: 'NOT_FOUND', message: '回收站里没有这一项' }); continue; }
      try { await fsp.rm(rec.disk_path, { force: true }); trash.purgeOne(id); purged.push(id); }
      catch (e) { failed.push({ id, code: e.code || 'INTERNAL', message: e.message }); }
    }
    json(res, 200, { ok: failed.length === 0, purged: purged.length, ids: purged, failed });
  });
}
