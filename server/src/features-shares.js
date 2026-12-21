import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, json, readJson } from './http.js';
import { safeResolve, resolveSafe, sanitizeName, PathError } from './safe-path.js';

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const token = () => crypto.randomBytes(24).toString('base64url');
const id = () => crypto.randomUUID();
const cleanError = (e) => e instanceof PathError ? new HttpError(e.status, e.message, e.code) : e;

/** Independent persistent file-share feature. It does not alter index.js; mount register(router). */
export function createSharesFeature({ dbFile, roots = [], now = () => Date.now(), adminGuard } = {}) {
  if (!dbFile) throw new Error('createSharesFeature requires dbFile');
  const db = new DatabaseSync(dbFile);
  db.exec(`CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
    name TEXT, access_code_hash TEXT, expires_at INTEGER, max_access INTEGER,
    access_count INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER, allow_download INTEGER NOT NULL DEFAULT 1,
    allow_list INTEGER NOT NULL DEFAULT 1, allow_upload INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_access_at INTEGER
  ); CREATE INDEX IF NOT EXISTS idx_shares_token ON shares(token);`);
  db.exec(`CREATE TABLE IF NOT EXISTS share_visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT, share_id TEXT NOT NULL, at INTEGER NOT NULL,
    ip TEXT, action TEXT NOT NULL DEFAULT 'view', path TEXT NOT NULL DEFAULT '',
    ok INTEGER NOT NULL DEFAULT 1, code TEXT
  ); CREATE INDEX IF NOT EXISTS idx_share_visits_share ON share_visits(share_id, id DESC);`);
  const MAX_VISITS = 200;
  // 旧库升级：只给已有 shares 表补列，不动已有数据。
  const shareColumns = db.prepare('PRAGMA table_info(shares)').all().map((c) => c.name);
  if (!shareColumns.includes('last_access_at')) db.exec('ALTER TABLE shares ADD COLUMN last_access_at INTEGER');
  // A share page can issue 10+ queries; prepare each SQL text once instead of per call.
  const stmtCache = new Map();
  const stmt = (sql) => {
    let s = stmtCache.get(sql);
    if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
    return s;
  };
  const q = (sql, ...args) => stmt(sql).get(...args) ?? null;
  const all = (sql, ...args) => stmt(sql).all(...args);
  const run = (sql, ...args) => stmt(sql).run(...args);
  const shape = (r) => r && ({ ...r, allow_download: !!r.allow_download, allow_list: !!r.allow_list, allow_upload: !!r.allow_upload, lastAccessAt: r.last_access_at ?? null });
  const shapeVisit = (v) => ({ id: v.id, at: v.at, ip: v.ip || '', action: v.action, path: v.path || '', ok: !!v.ok, code: v.code || null, result: v.ok ? 'ok' : (v.code || 'error') });

  function recordVisit(shareId, visit = {}) {
    if (!shareId) return;
    try {
      run(`INSERT INTO share_visits (share_id, at, ip, action, path, ok, code) VALUES (?,?,?,?,?,?,?)`,
        shareId, Number.isFinite(Number(visit.at)) ? Number(visit.at) : now(), visit.ip || null,
        String(visit.action || 'view').slice(0, 24), String(visit.path || '').slice(0, 1024),
        visit.ok === true ? 1 : 0, visit.code || null);
      run(`DELETE FROM share_visits WHERE share_id=? AND id NOT IN
        (SELECT id FROM share_visits WHERE share_id=? ORDER BY id DESC LIMIT ?)`, shareId, shareId, MAX_VISITS);
    } catch (e) { console.error('[shares] 访问日志写入失败:', e.message); }
  }
  function listVisits(shareId, limit = 50) {
    const n = Math.max(1, Math.min(Number(limit) || 50, MAX_VISITS));
    return all('SELECT id, at, ip, action, path, ok, code FROM share_visits WHERE share_id=? ORDER BY id DESC LIMIT ?', shareId, n).map(shapeVisit);
  }

  function create(input = {}) {
    const p = String(input.path || '');
    // Validate now so invalid shares never reach persistent storage.
    if (!roots.length) throw new Error('shares roots are empty');
    const nowMs = now();
    try { resolveSafe(p, roots); } catch (e) { throw cleanError(e); }
    const rec = { id: id(), token: token(), path: p, name: input.name == null ? null : String(input.name),
      access_code_hash: input.accessCode ? sha(input.accessCode) : null,
      expires_at: input.expiresAt == null ? null : Number(input.expiresAt),
      max_access: input.maxAccess == null ? null : Number(input.maxAccess),
      allow_download: input.allowDownload === false ? 0 : 1,
      allow_list: input.allowList === false ? 0 : 1,
      allow_upload: input.allowUpload === true ? 1 : 0,
      created_at: nowMs, updated_at: nowMs };
    if (!Number.isFinite(rec.expires_at) && rec.expires_at !== null) throw new HttpError(400, 'expiresAt 无效', 'BAD_PARAM');
    if (!Number.isInteger(rec.max_access) || rec.max_access < 1) if (rec.max_access !== null) throw new HttpError(400, 'maxAccess 无效', 'BAD_PARAM');
    run(`INSERT INTO shares (id,token,path,name,access_code_hash,expires_at,max_access,allow_download,allow_list,allow_upload,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, rec.id, rec.token, rec.path, rec.name, rec.access_code_hash, rec.expires_at, rec.max_access,
      rec.allow_download, rec.allow_list, rec.allow_upload, rec.created_at, rec.updated_at);
    return shape(q('SELECT * FROM shares WHERE id=?', rec.id));
  }
  function list() { return all('SELECT * FROM shares ORDER BY created_at DESC').map(shape); }
  function get(idOrToken) { return shape(q('SELECT * FROM shares WHERE id=? OR token=?', idOrToken, idOrToken)); }
  function update(shareId, input = {}) {
    const old = q('SELECT * FROM shares WHERE id=?', shareId); if (!old) throw new HttpError(404, '分享不存在', 'NOT_FOUND');
    const fields = []; const vals = [];
    const map = { path: 'path', name: 'name', expiresAt: 'expires_at', maxAccess: 'max_access', allowDownload: 'allow_download', allowList: 'allow_list', allowUpload: 'allow_upload' };
    for (const [k, col] of Object.entries(map)) if (Object.hasOwn(input, k)) { fields.push(`${col}=?`); vals.push(k.startsWith('allow') ? (input[k] ? 1 : 0) : input[k]); }
    if (Object.hasOwn(input, 'accessCode')) { fields.push('access_code_hash=?'); vals.push(input.accessCode ? sha(input.accessCode) : null); }
    if (input.revoked !== undefined) { fields.push('revoked_at=?'); vals.push(input.revoked ? now() : null); }
    if (!fields.length) return shape(old); fields.push('updated_at=?'); vals.push(now(), shareId); run(`UPDATE shares SET ${fields.join(',')} WHERE id=?`, ...vals); return get(shareId);
  }
  function remove(shareId) { const r = run('DELETE FROM shares WHERE id=?', shareId); if (!r.changes) throw new HttpError(404, '分享不存在', 'NOT_FOUND'); run('DELETE FROM share_visits WHERE share_id=?', shareId); }
  function authorize(share, code) {
    if (!share || share.revoked_at) throw new HttpError(404, '分享不存在', 'NOT_FOUND');
    if (share.expires_at != null && Number(share.expires_at) <= now()) throw new HttpError(410, '分享已过期', 'EXPIRED');
    if (share.max_access != null && Number(share.access_count) >= Number(share.max_access)) throw new HttpError(410, '分享访问次数已用尽', 'MAX_ACCESS');
    if (share.access_code_hash && sha(code || '') !== share.access_code_hash) throw new HttpError(401, '访问码错误', 'BAD_ACCESS_CODE');
    const at = now();
    const changed = run('UPDATE shares SET access_count=access_count+1,last_access_at=?,updated_at=? WHERE id=? AND revoked_at IS NULL AND (max_access IS NULL OR access_count < max_access)', at, at, share.id);
    if (!changed.changes) throw new HttpError(410, '分享访问次数已用尽', 'MAX_ACCESS');
    return get(share.id);
  }
  async function resolve(share, child = '') {
    let base; try { base = await safeResolve(share.path, roots); } catch (e) { throw cleanError(e); }
    const virtual = child ? `${base.virtual.replace(/\/$/, '')}/${child}` : base.virtual;
    try { return await safeResolve(virtual, roots); } catch (e) { throw cleanError(e); }
  }
  async function listDir(share, child = '') {
    const r = await resolve(share, child); const entries = await fsp.readdir(r.abs, { withFileTypes: true });
    return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' }));
  }
  const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtTime = (ms) => { const d = new Date(Number(ms)); if (!Number.isFinite(d.getTime())) return ''; return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`;
  const shareName = (s) => String(s.name || path.basename(String(s.path).replace(/[\\/]+$/, '')) || '共享文件');

  function htmlDocument(title, body) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escHtml(title)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#f3f6fb;color:#172033;font:15px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:720px;margin:0 auto;padding:32px 16px 48px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;box-shadow:0 8px 30px rgba(15,23,42,.06)}
.eyebrow{margin:0;color:#3b6fd8;font-size:12px;font-weight:700;letter-spacing:.08em}h1{margin:6px 0 4px;font-size:24px;word-break:break-all}
.meta,.path{color:#64748b;font-size:13px;margin:0 0 16px}.list{list-style:none;padding:0;margin:0}
.row{display:flex;justify-content:space-between;gap:12px;padding:12px 14px;border:1px solid #e5eaf2;border-radius:10px;margin-bottom:8px;color:inherit;text-decoration:none;word-break:break-all}
a.row:hover{background:#f4f8ff;border-color:#b9cff5}.tag{color:#64748b;font-size:12px;flex:none}.back{display:inline-block;margin-bottom:10px;color:#3b6fd8;text-decoration:none}
.empty{color:#64748b;padding:24px 0}form{display:flex;gap:8px;margin:16px 0}input[type=password]{flex:1;border:1px solid #cbd5e1;border-radius:10px;padding:11px 12px;font-size:16px}
button{border:0;border-radius:10px;padding:11px 16px;background:#2563eb;color:#fff;font-size:15px;cursor:pointer}.err{color:#c62828}
.btn{display:inline-block;background:#2563eb;color:#fff;text-decoration:none;border-radius:10px;padding:11px 18px}.upload{margin-top:24px;padding-top:16px;border-top:1px solid #e5eaf2}
.upload h2{font-size:16px;margin:0 0 8px}#share-upload-msg{color:#64748b;font-size:13px}footer{color:#94a3b8;font-size:12px;text-align:center;margin-top:16px}
</style></head><body><main><div class="card">${body}</div><footer>家庭 NAS · 通过此链接公开分享</footer></main></body></html>`;
  }
  function sendHtml(res, status, html) {
    const buf = Buffer.from(html && html.startsWith('<!doctype') ? html : htmlDocument('分享', `<p>${escHtml(html)}</p>`));
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(buf);
    return undefined;
  }
  function renderCodePrompt(rec, attempted, child) {
    const action = `/s/${encodeURIComponent(rec.token)}`;
    return htmlDocument('需要访问码', `<p class="eyebrow">家庭 NAS · 分享</p><h1>${escHtml(shareName(rec))}</h1>
<p class="meta">该分享需要访问码。</p>
<form method="GET" action="${escHtml(action)}"><input type="hidden" name="path" value="${escHtml(child || '')}"><input type="password" name="code" placeholder="访问码" autocomplete="off" autofocus><button type="submit">进入分享</button></form>
${attempted ? '<p class="err">访问码不正确，请重试。</p>' : ''}`);
  }
  function renderShareError(title, message) {
    return htmlDocument(title, `<p class="eyebrow">家庭 NAS · 分享</p><h1>${escHtml(title)}</h1><p class="meta">${escHtml(message)}</p>`);
  }
  function renderSharePage(share, { code = '', child = '', entries = null, single = null } = {}) {
    const tokEnc = encodeURIComponent(share.token);
    const pageLink = (p) => { const q = new URLSearchParams(); if (code) q.set('code', code); if (p) q.set('path', p); const s = q.toString(); return '/s/' + tokEnc + (s ? '?' + s : ''); };
    const dlLink = (p) => { const q = new URLSearchParams(); q.set('path', p); if (code) q.set('code', code); return '/api/v1/share/' + tokEnc + '/download?' + q.toString(); };
    const capability = (share.allow_download ? '可下载' : '仅查看') + (share.allow_upload ? ' · 可上传' : '');
    const expiry = share.expires_at ? '有效期至 ' + fmtTime(share.expires_at) : '长期有效';
    let listing = '<p class="empty">该分享未开启目录浏览。</p>';
    if (single) {
      listing = `<p class="path">文件：${escHtml(single)}</p>${share.allow_download ? `<a class="btn" href="${escHtml(dlLink(child))}">下载文件</a>` : '<p class="empty">该分享未开放下载。</p>'}`;
    } else if (entries) {
      const crumbs = child.split('/').filter(Boolean); crumbs.pop();
      const parent = crumbs.join('/');
      const sorted = entries.slice().sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN') : a.type === 'directory' ? -1 : 1));
      const rows = sorted.map((e) => {
        const full = [child, e.name].filter(Boolean).join('/');
        const link = e.type === 'directory' ? pageLink(full) : (share.allow_download ? dlLink(full) : '');
        const inner = `<span>${escHtml(e.name)}${e.type === 'directory' ? '/' : ''}</span><span class="tag">${e.type === 'directory' ? '目录' : (share.allow_download ? '下载' : '文件')}</span>`;
        return link ? `<li><a class="row" href="${escHtml(link)}">${inner}</a></li>` : `<li><span class="row">${inner}</span></li>`;
      }).join('');
      listing = `<p class="path">位置：${escHtml('/' + child)} · ${entries.length} 项</p>${child ? `<a class="back" href="${escHtml(pageLink(parent))}">返回上一级</a>` : ''}<ul class="list">${rows || '<li class="empty">这个目录是空的。</li>'}</ul>`;
    }
    const upload = share.allow_upload ? `<section class="upload"><h2>上传文件</h2><input id="share-file" type="file"><button id="share-upload" type="button">上传</button><p id="share-upload-msg"></p></section>
<script>(function(){var b=document.getElementById('share-upload'),m=document.getElementById('share-upload-msg');b.addEventListener('click',async function(){var f=document.getElementById('share-file').files[0];if(!f){m.textContent='请先选择文件';return;}var q=new URLSearchParams(location.search),u='/api/v1/share/${tokEnc}'+(q.get('code')?'?code='+encodeURIComponent(q.get('code')):'');m.textContent='上传中…';b.disabled=true;try{var r=await fetch(u,{method:'PUT',headers:{'x-file-name':f.name},body:f});m.textContent=r.ok?'已上传：'+f.name:'上传失败（'+r.status+'）';if(r.ok)setTimeout(function(){location.reload();},500);}catch(e){m.textContent='上传失败';}finally{b.disabled=false;}});})();</script>` : '';
    return htmlDocument(shareName(share), `<p class="eyebrow">家庭 NAS · 分享</p><h1>${escHtml(shareName(share))}</h1>
<p class="meta">${escHtml(capability)} · ${escHtml(expiry)} · 已访问 ${Number(share.access_count) || 0} 次</p>${listing}${upload}`);
  }
  const isAdmin = (ctx) => adminGuard ? adminGuard(ctx) : ['root', 'admin'].includes(ctx?.principal?.kind);
  async function admin(req, res, params, ctx) {
    if (!isAdmin(ctx)) throw new HttpError(403, '需要管理员权限', 'FORBIDDEN');
    if (req.method === 'GET' && !params.id) return json(res, 200, { ok: true, shares: list() });
    if (req.method === 'POST') return json(res, 201, { ok: true, share: create(await readJson(req, 64 * 1024)) });
    if (req.method === 'GET') { const rec = get(params.id); if (!rec) throw new HttpError(404, '分享不存在', 'NOT_FOUND'); return json(res, 200, { ok: true, share: { ...rec, visits: listVisits(rec.id) } }); }
    if (req.method === 'PUT' || req.method === 'PATCH') return json(res, 200, { ok: true, share: update(params.id, await readJson(req, 64 * 1024)) });
    if (req.method === 'DELETE') { remove(params.id); return json(res, 200, { ok: true }); }
  }
  async function publicHandler(req, res, params, ctx) {
    const rec = get(params.token); const code = ctx?.query?.get('code') || (req.headers['x-share-code']);
    const child = ctx?.query?.get('path') || '';
    const action = req.method === 'GET' ? (params.action === 'download' ? 'download' : 'list') : 'upload';
    const ip = ctx?.ip || '';
    let share;
    try { share = authorize(rec, code); }
    catch (e) { recordVisit(rec?.id, { action, path: child, ip, ok: false, code: e.code || 'ERROR' }); throw e; }
    const done = (ok, errCode) => recordVisit(share.id, { action, path: child, ip, ok, code: errCode || null });
    try {
      if (req.method === 'GET' && (params.action === 'list' || !params.action)) { if (!share.allow_list) throw new HttpError(403, '分享未开放列目录', 'DENIED'); const entries = await listDir(share, child); done(true); return json(res, 200, { ok: true, path: child || '/', entries }); }
      if (req.method === 'GET' && params.action === 'download') { if (!share.allow_download) throw new HttpError(403, '分享未开放下载', 'DENIED'); const r = await resolve(share, child); const st = await fsp.stat(r.abs); if (!st.isFile()) throw new HttpError(400, '目标不是文件', 'NOT_FILE'); res.writeHead(200, { 'content-length': st.size, 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(r.abs))}` }); done(true); return fs.createReadStream(r.abs).pipe(res); }
      if (req.method === 'PUT' || req.method === 'POST') { if (!share.allow_upload) throw new HttpError(403, '分享未开放上传', 'DENIED'); const name = sanitizeName(child || req.headers['x-file-name'] || 'upload.bin'); const r = await resolve(share, ''); await fsp.mkdir(r.abs, { recursive: true }); const dest = path.join(r.abs, name); await new Promise((resolveP, reject) => { const out = fs.createWriteStream(dest, { flags: 'wx' }); req.pipe(out); out.on('finish', resolveP); out.on('error', reject); req.on('error', reject); }); done(true); return json(res, 201, { ok: true, name }); }
      throw new HttpError(405, '方法不允许', 'METHOD_NOT_ALLOWED');
    } catch (e) { done(false, e.code || 'ERROR'); throw e; }
  }
  async function pageHandler(req, res, params, ctx) {
    const rec = get(params.token);
    const code = ctx?.query?.get('code') || '';
    const child = ctx?.query?.get('path') || '';
    const ip = ctx?.ip || '';
    if (!rec) return sendHtml(res, 404, renderShareError('分享不存在', '链接不存在或已被删除。'));
    let share;
    try { share = authorize(rec, code); }
    catch (e) {
      recordVisit(rec.id, { action: 'view', path: child, ip, ok: false, code: e.code || 'ERROR' });
      if (e.code === 'BAD_ACCESS_CODE') return sendHtml(res, 401, renderCodePrompt(rec, Boolean(code), child));
      const title = e.code === 'EXPIRED' ? '分享已过期' : e.code === 'MAX_ACCESS' ? '访问次数已用尽' : '无法访问该分享';
      return sendHtml(res, e.status || 400, renderShareError(title, e.message));
    }
    try {
      const r = await resolve(share, child);
      const st = await fsp.stat(r.abs);
      if (st.isDirectory() && share.allow_list) { const entries = await listDir(share, child); recordVisit(share.id, { action: 'view', path: child, ip, ok: true }); return sendHtml(res, 200, renderSharePage(share, { code, child, entries })); }
      if (st.isFile()) { recordVisit(share.id, { action: 'view', path: child, ip, ok: true }); return sendHtml(res, 200, renderSharePage(share, { code, child, single: path.basename(r.abs) })); }
      recordVisit(share.id, { action: 'view', path: child, ip, ok: true });
      return sendHtml(res, 200, renderSharePage(share, { code, child }));
    } catch (e) {
      recordVisit(share.id, { action: 'view', path: child, ip, ok: false, code: e.code || 'ERROR' });
      return sendHtml(res, e.status || 400, renderShareError('无法打开该分享', e.message || '路径不可用'));
    }
  }
  function register(router) {
    router.add('GET', '/api/v1/shares', admin); router.add('POST', '/api/v1/shares', admin); router.add('GET', '/api/v1/shares/:id', admin); router.add('PUT', '/api/v1/shares/:id', admin); router.add('PATCH', '/api/v1/shares/:id', admin); router.add('DELETE', '/api/v1/shares/:id', admin);
    for (const action of ['list', 'download']) { router.add('GET', `/api/v1/share/:token/${action}`, (req, res, params, ctx) => publicHandler(req, res, { ...params, action }, ctx)); }
    router.add('GET', '/api/v1/share/:token', publicHandler); router.add('PUT', '/api/v1/share/:token', publicHandler); router.add('POST', '/api/v1/share/:token', publicHandler);
    router.add('GET', '/s/:token', pageHandler);
  }
  return { db, register, create, list, get, update, remove, authorize, recordVisit, listVisits, close: () => db.close() };
}

export const registerShares = (router, options) => createSharesFeature(options).register(router);
