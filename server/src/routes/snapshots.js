import fsp from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { json } from '../http.js';
import { requireRoot } from '../auth.js';

const statePath = path.join(config.dataDir, 'ops-snapshots.json');
// 生产根目录可能有几百 GB。默认给自动快照设预算，避免启动即长时间全盘读哈希；
// 可用 NAS_SNAPSHOT_MAX_FILES / NAS_SNAPSHOT_MAX_BYTES 调大（至少覆盖你关心的目录）。
const maxSnapshotFiles = Number(process.env.NAS_SNAPSHOT_MAX_FILES) > 0 ? Math.floor(Number(process.env.NAS_SNAPSHOT_MAX_FILES)) : 2000;
const maxSnapshotBytes = Number(process.env.NAS_SNAPSHOT_MAX_BYTES) > 0 ? Math.floor(Number(process.env.NAS_SNAPSHOT_MAX_BYTES)) : 256 * 1024 * 1024;

async function scanRoot(root) {
  let count = 0, bytes = 0, dirs = 0, errors = 0;
  let truncated = false;
  const entriesOut = [];
  const stack = [root.disk];
  while (stack.length && !truncated) {
    const dir = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { errors++; continue; }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { dirs++; stack.push(abs); }
      else if (entry.isFile()) {
        try {
          const st = await fsp.stat(abs);
          if (count >= maxSnapshotFiles || bytes + st.size > maxSnapshotBytes) { truncated = true; break; }
          const hash = crypto.createHash('sha256');
          const stream = createReadStream(abs);
          for await (const chunk of stream) hash.update(chunk);
          count++; bytes += st.size;
          entriesOut.push({ path: path.posix.join(root.virtual, path.relative(root.disk, abs).split(path.sep).join('/')), size: st.size, mtime: st.mtimeMs, sha256: hash.digest('hex') });
        } catch { errors++; }
      }
    }
  }
  return { root: root.virtual, files: count, directories: dirs, bytes, errors, truncated, entries: entriesOut };
}

async function readPrevious() {
  try { return JSON.parse(await fsp.readFile(statePath, 'utf8')); } catch { return null; }
}

export async function captureSnapshots() {
  const previous = await readPrevious();
  const roots = await Promise.all(config.roots.map(scanRoot));
  const snapshot = { at: Date.now(), roots };
  const old = new Map((previous?.roots || []).map((r) => [r.root, r]));
  const diff = roots.map((r) => {
    const before = old.get(r.root);
    const oldEntries = new Map((before?.entries || []).map((e) => [e.path, e]));
    const currentEntries = new Map(r.entries.map((e) => [e.path, e]));
    const added = r.entries.filter((e) => !oldEntries.has(e.path));
    const removed = (before?.entries || []).filter((e) => !currentEntries.has(e.path));
    const changed = r.entries.filter((e) => { const o = oldEntries.get(e.path); return o && (o.sha256 !== e.sha256 || o.size !== e.size); });
    return { root: r.root, files: r.files - (before?.files || 0), directories: r.directories - (before?.directories || 0), bytes: r.bytes - (before?.bytes || 0), added: added.length, removed: removed.length, changed: changed.length, baseline: Boolean(before) };
  });
  const alerts = roots.flatMap((r) => r.errors ? [{ code: 'ROOT_SCAN_ERRORS', root: r.root, count: r.errors }] : [])
    .concat(roots.filter((r) => r.truncated).map((r) => ({ code: 'SNAPSHOT_TRUNCATED', root: r.root, files: r.files, bytes: r.bytes })))
    .concat(diff.filter((d) => d.baseline && d.added + d.removed + d.changed >= 20).map((d) => ({ code: 'BULK_CHANGE', root: d.root, changed: d.added + d.removed + d.changed })));
  await fsp.mkdir(config.dataDir, { recursive: true });
  const tmp = `${statePath}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
  await fsp.rename(tmp, statePath);
  return { snapshot, previousAt: previous?.at ?? null, diff, alerts };
}

let timer = null;

/** 每日快照：默认 24h 一次；可用 NAS_SNAPSHOT_TICK_MS 覆盖（测试用，下限 1s）。 */
export function startSnapshotScheduler(intervalMs = Number(process.env.NAS_SNAPSHOT_TICK_MS) || 24 * 60 * 60 * 1000) {
  if (timer) clearInterval(timer);
  const every = Number(intervalMs);
  if (!Number.isFinite(every) || every < 1000) throw new Error('snapshot interval must be >= 1000ms');
  timer = setInterval(() => {
    captureSnapshots().then((r) => { if (r.alerts.length) console.warn('[snapshots]', JSON.stringify(r.alerts)); })
      .catch((e) => console.error('[snapshots]', e.message));
  }, every);
  timer.unref();
  return timer;
}

export function stopSnapshotScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function register(router) {
  router.add('GET', '/api/v1/ops/snapshots', async (req, res, p, ctx) => {
    requireRoot({ principal: ctx?.principal });
    json(res, 200, await captureSnapshots());
  });

  router.add('GET', '/api/v1/ops/snapshots/baseline', async (req, res, p, ctx) => {
    requireRoot({ principal: ctx?.principal });
    const snapshot = await readPrevious();
    json(res, 200, { available: Boolean(snapshot), snapshot });
  });
}
