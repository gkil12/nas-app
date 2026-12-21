import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { HttpError, json, readJson } from '../http.js';
import { safeResolve, uniquePath, PathError } from '../safe-path.js';
import { assertWritePath } from '../paths.js';
import { files, trash, settings, now, audit } from '../db.js';
import { conflictPolicyOf, dedupModeOf, CONFLICT_POLICIES, DEDUP_MODES } from '../policy.js';
import { requireRoot, clientIp, ownerOf } from '../auth.js';
import { TYPE_ORDER, classifyExtension } from '../filetype.js';

const wrap = (e) => {
  if (e instanceof PathError) throw new HttpError(e.status, e.message, e.code);
  throw e;
};

/** 流式算 sha256。回收站里 sha256 为空时（文件是手动放进 NAS 的、没经过上传接口）用它补上 */
function sha256File(abs) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(abs);
    s.on('error', reject);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 从回收站恢复一个文件。
 *
 * 两条不可妥协的规则：
 * ① **绝不覆盖现有文件** —— 原位置可能已被新上传的同名文件占用，
 *    此时让路（a.jpg → a (1).jpg），而不是把它吃掉。恢复操作误删别人的数据，
 *    性质比「恢复失败」严重得多。
 * ② 文件本体若已被外部删掉，连回收站记录一并清掉，不留悬空条目 ——
 *    否则用户会反复点「恢复」却总是失败，且永远清不掉那一行。
 * ③ **恢复前回算完整性** —— 见下方 `TRASH_CORRUPTED`。
 */
async function restoreOne(id, owner, principal) {
  const rec = trash.get(id);
  if (!rec) throw new HttpError(404, `回收站里没有这一项：${id}`, 'NOT_FOUND');
  // 多用户隔离：非管理员只能恢复自己这个成员的回收站条目。越权与「不存在」同义。
  if (owner != null && rec.owner_id !== owner) throw new HttpError(404, `回收站里没有这一项：${id}`, 'NOT_FOUND');

  const st = await fsp.stat(rec.disk_path).catch(() => null);
  if (!st || !st.isFile()) {
    trash.purgeOne(id);
    throw new HttpError(410, '回收站里的文件本体已不存在，记录已清理', 'BODY_MISSING');
  }

  // ③ 恢复前回算完整性。
  // 回收站里的文件就是磁盘上一个普通文件，可能被外部改过（用户手工动过、
  // 宿主上的其他程序写过、磁盘出错）。原先这里直接 rename，被改过的内容会
  // **静默回到归档** —— 而「归档」这个位置对用户意味着「可信」，一份被悄悄
  // 换掉的文件混进去，比恢复失败严重得多。
  // 不一致就拒绝，并**把记录留在回收站**（purgeOne 不调）：用户还能进去看一眼。
  // sha256 为空（文件是手工拷进 NAS 的、没走过上传接口）时无从校验，按原样恢复。
  if (rec.sha256) {
    const actual = await sha256File(rec.disk_path);
    if (actual !== String(rec.sha256).toLowerCase()) {
      throw new HttpError(
        409,
        `回收站里的文件内容已改变，拒绝恢复（声明 ${String(rec.sha256).slice(0, 12)}…，实为 ${actual.slice(0, 12)}…）`,
        'TRASH_CORRUPTED',
      );
    }
  }

  let target;
  try {
    target = await safeResolve(rec.virtual, config.roots);
  } catch (e) {
    wrap(e);   // 根被移出配置、或挂载掉了 → 转成带 code 的 HttpError
  }

  // 恢复是**写操作**，同样要过三道闸：删除时合法不代表恢复时还合法 ——
  // 这中间管理员可能已经把这位成员的目录收回去了。原路径不再可写就不能恢复回去。
  try {
    await assertWritePath(rec.virtual, principal, config.roots);
  } catch (e) {
    wrap(e);
  }

  // 原目录可能连同文件一起被清过。此处创建是安全的：safeResolve 已经验过根可见，
  // 不是在替「没挂上的幽灵目录」补空壳。
  await fsp.mkdir(path.dirname(target.abs), { recursive: true });

  const abs = await uniquePath(target.abs);
  try {
    await fsp.rename(rec.disk_path, abs);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.copyFile(rec.disk_path, abs);
    await fsp.unlink(rec.disk_path);
  }

  const st2 = await fsp.stat(abs);
  // uniquePath 只改文件名不动目录，所以虚拟路径就是把末段换掉
  const dirVirtual = path.posix.dirname(target.virtual);
  const finalVirtual = dirVirtual === '/' ? `/${path.basename(abs)}` : `${dirVirtual}/${path.basename(abs)}`;

  files.insert({
    sha256: rec.sha256 || (await sha256File(abs)),
    path: finalVirtual,
    size: st2.size,
    mtime: Math.round(st2.mtimeMs),
    deviceId: rec.device_id ?? null,
    uploadedAt: rec.uploaded_at ?? now(),
    ownerId: rec.owner_id,
  });
  trash.purgeOne(id);

  return { id, path: finalVirtual, size: st2.size, renamed: finalVirtual !== rec.virtual };
}

/**
 * 把一个已归档文件移进回收站，并抹掉它的 files 记录。
 *
 * 删除文件（DELETE /files）与清理重复（POST /duplicates/resolve）共用这一段。
 * 分开写两份的代价不是代码重复，而是**不一致**：一边漏了 files.remove，
 * 库里就留下一条指向不存在文件的记录，下一次清理会把同一个位置再删一遍、
 * 报一个看不懂的 ENOENT。抽出来是让这两条路永远同步。
 *
 * 跨卷时 rename 会 EXDEV，回退为复制 + 删源。
 */
async function trashOne(virtual, abs, size, rec) {
  const dir = path.join(config.dataDir, 'trash');
  await fsp.mkdir(dir, { recursive: true });
  const dest = path.join(dir, `${now()}-${crypto.randomBytes(4).toString('hex')}-${path.basename(abs)}`);
  try {
    await fsp.rename(abs, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.copyFile(abs, dest);
    await fsp.unlink(abs);
  }

  const id = crypto.randomUUID();
  trash.add({
    id,
    virtual,
    diskPath: dest,
    size,
    sha256: rec?.sha256,
    deviceId: rec?.device_id,          // 一并带走，恢复时原样写回
    uploadedAt: rec?.uploaded_at,
    deletedAt: now(),
    purgeAt: now() + config.trashRetentionDays * 86400_000,
    ownerId: rec?.owner_id,            // 归属一并带走，恢复/清空按它隔离
  });
  files.remove(virtual, rec?.owner_id ?? null);
  return { id, path: virtual, size };
}

export function register(router) {
  /** 秒传查询入口：客户端可以先问一句「这个哈希你有了吗」再决定传不传 */
  router.add('GET', '/api/v1/files/hash/:sha256', async (req, res, p, ctx) => {
    const sha = String(p.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(400, 'sha256 格式不正确', 'BAD_HASH');
    const hits = files.byHash(sha, ownerOf(ctx));
    const alive = [];
    for (const h of hits) {
      let abs;
      try {
        abs = await safeResolve(h.path, config.roots);
      } catch {
        continue;
      }
      const st = await fsp.stat(abs.abs).catch(() => null);
      if (st) alive.push({ path: h.path, size: h.size, uploadedAt: h.uploaded_at, deviceId: h.device_id });
    }
    json(res, 200, { found: alive.length > 0, copies: alive, sha256: sha });
  });

  /** 已归档文件列表，按落点前缀过滤（「已备份」页用） */
  router.add('GET', '/api/v1/files', async (req, res, p, ctx) => {
    const prefix = ctx.query.get('path') || '';
    let virtual = prefix;
    if (virtual) {
      let t;
      try {
        t = await safeResolve(virtual, config.roots);
      } catch (e) {
        wrap(e);
      }
      virtual = t.virtual;
    }
    // 分页在 SQL 层做。原先是全量取回再 slice —— 归档几万条后，
    // 「只想要前 200 条」也要把整张表读进内存，白白拖慢第一次打开。
    const limit = Math.min(Math.max(Number(ctx.query.get('limit')) || 200, 1), 2000);
    const offset = Math.max(Number(ctx.query.get('offset')) || 0, 0);
    const dirPrefix = virtual === '' ? '' : virtual.replace(/\/?$/, '/');
    const q = (ctx.query.get('q') || '').trim();
    const owner = ownerOf(ctx);

    const total = q ? files.countSearch(dirPrefix, q, owner) : files.countUnder(dirPrefix, owner);
    const pageRows = q ? files.pageSearch(dirPrefix, q, limit, offset, owner) : files.pageUnder(dirPrefix, limit, offset, owner);
    const rows = pageRows.map((r) => ({
      path: r.path,
      name: path.posix.basename(r.path),
      size: r.size,
      sha256: r.sha256.slice(0, 16),
      uploadedAt: r.uploaded_at,
      /** 拍摄时间。null 表示「不知道」（客户端上报为空或不可信），与「1970 年」不是一回事 */
      takenAt: r.taken_at ?? null,
      deviceId: r.device_id ?? null,
    }));
    json(res, 200, {
      path: virtual,
      q,
      count: rows.length,
      total,
      offset,
      limit,
      hasMore: offset + rows.length < total,   // 客户端据此决定要不要继续翻页
      files: rows,
    });
  });

  /**
   * 跨根搜索。文件列表接口按目录前缀过滤，但「我记得传过一个叫 XX 的东西」
   * 这种需求没法从目录出发 —— 用户根本不记得当初选了哪个落点。
   *
   * 除关键词 q 外，还支持按类型（type，图片/视频/…/其他）与设备（device，设备 id）
   * 筛选 —— 统计页的「类型分布」「设备排行」下钻就靠这两个参数。三者至少给一个。
   */
  router.add('GET', '/api/v1/search', async (req, res, p, ctx) => {
    const q = (ctx.query.get('q') || '').trim();
    const type = (ctx.query.get('type') || '').trim();
    const device = (ctx.query.get('device') || '').trim();
    const tag = (ctx.query.get('tag') || '').trim();
    const place = (ctx.query.get('place') || '').trim();
    const parseTime = (raw, name) => {
      if (!raw) return undefined;
      // 10 位是 Unix 秒、13 位是毫秒；之前把 10 位直接当毫秒，2001 年的数会被
      // Date 当 1970 年附近 —— 同一个值还因 /^\d{10,13}$/ 而跳过 Date.parse 校验。
      if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
      if (/^\d{13}$/.test(raw)) return Number(raw);
      const t = Date.parse(raw);
      if (!Number.isFinite(t)) throw new HttpError(400, `${name} 不是有效日期`, 'BAD_DATE');
      return t;
    };
    const from = parseTime((ctx.query.get('from') || '').trim(), 'from');
    const to = parseTime((ctx.query.get('to') || '').trim(), 'to');
    if (from !== undefined && to !== undefined && from > to) throw new HttpError(400, 'from 不能晚于 to', 'BAD_DATE_RANGE');

    if (type && !TYPE_ORDER.includes(type)) throw new HttpError(400, '未知类型', 'BAD_TYPE');
    if (!q && !type && !device && !tag && !place && from === undefined && to === undefined) {
      throw new HttpError(400, '至少需要 q / type / device / tag / place / from / to 之一', 'MISSING_QUERY');
    }
    if (q && q.length < 2) throw new HttpError(400, '搜索词至少 2 个字符', 'QUERY_TOO_SHORT');

    const limit = Math.min(Math.max(Number(ctx.query.get('limit')) || 100, 1), 500);
    const offset = Math.max(Number(ctx.query.get('offset')) || 0, 0);

    const filter = { q, type, device, owner: ownerOf(ctx), from, to };
    let total;
    let matched;
    // 标签和地点是「文件之外」的元数据：老库没有列，存在 settings 的 JSON 里。
    // 只能在候选集上过滤后再分页；之前先算的 total/matched 会被覆盖，白查两次。
    // 这里拿到完整候选集后自己 slice，否则超过 5000 条时 total 会被截断成 5000。
    if (tag || place) {
      const ownerKey = ownerOf(ctx) ?? '*';
      const readMap = (key) => { try { return JSON.parse(settings.get(key, '{}') || '{}'); } catch { return {}; } };
      const tags = readMap(`file-tags:${ownerKey}`);
      const places = readMap(`photo-meta:${ownerKey}`) || {};
      const matchedAll = files.searchFiltered(filter, 2147483647, 0).filter((r) => {
        if (tag && !(Array.isArray(tags[r.path]) && tags[r.path].includes(tag))) return false;
        if (place) {
          const meta = places[r.path];
          const pn = meta && typeof meta === 'object' ? String(meta.place ?? '') : '';
          if (pn !== place) return false;
        }
        return true;
      });
      total = matchedAll.length;
      matched = matchedAll.slice(offset, offset + limit);
    } else {
      total = files.countSearchFiltered(filter);
      matched = files.searchFiltered(filter, limit, offset);
    }
    const rows = matched.map((r) => ({
      path: r.path,
      name: path.posix.basename(r.path),
      type: classifyExtension(path.posix.extname(r.path).slice(1)),
      size: r.size,
      sha256: r.sha256.slice(0, 16),
      uploadedAt: r.uploaded_at,
      takenAt: r.taken_at ?? null,
      deviceId: r.device_id ?? null,
    }));
    json(res, 200, {
      q,
      type,
      device,
      tag,
      place,
      from: from ?? null,
      to: to ?? null,
      count: rows.length,
      total,
      offset,
      limit,
      hasMore: offset + rows.length < total,
      files: rows,
    });
  });

  /**
   * 删除：进回收站而不是直接抹掉，保留 30 天。
   * 跨卷时 rename 会 EXDEV，回退为复制 + 删除源文件。
   */
  router.add('DELETE', '/api/v1/files', async (req, res, p, ctx) => {
    const q = ctx.query.get('path');
    if (!q) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
    let target;
    try {
      target = await safeResolve(q, config.roots);
    } catch (e) {
      wrap(e);
    }
    const st = await fsp.stat(target.abs).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, `文件不存在：${target.virtual}`, 'NOT_FOUND');

    // 判序：**路径闸在前（403），归属判在后（404）**。两种越权语义分工明确（见 3.6）：
    //   ① 越出被分配的目录 / 唯一根 → 403 OUT_OF_MEMBER_DIR / OUT_OF_ROOT
    //      —— 与 fs/list、fs/stat、fs/mkdir、uploads/init 完全一致。同一类错误
    //      在所有入口都必须是同一个码，否则客户端没法统一处理。
    //   ② 范围之内、但这份文件不是自己的（管理员往我的目录里放过东西）→ 404
    //      —— 不暴露「这个位置存在但不属于你」。
    // 反过来（归属判在前）会让 ① 也变成 404，于是「范围外」在 DELETE 上是 404、
    // 在别处却是 403 —— 同一个越权两套语义，正是要避免的。
    // 两种顺序都不泄露存在性：范围外的路径一律 403，与文件是否存在无关；
    // 范围内的「不存在」与「不是自己的」都是 404。
    try {
      await assertWritePath(target.virtual, ctx.principal, config.roots);
    } catch (e) {
      wrap(e);
    }

    const owner = ownerOf(ctx);
    const rec = files.byPath(target.virtual, owner);
    if (owner != null && !rec) throw new HttpError(404, `文件不存在：${target.virtual}`, 'NOT_FOUND');

    // 移进回收站而不是物理删除。走的是与「清理重复」同一段代码，
    // 免得两条删除路径对 files 表的处理悄悄分家。
    const { id } = await trashOne(target.virtual, target.abs, st.size, rec);
    audit.add({ actor: req.principal?.name ?? null, action: 'delete', target: target.virtual, ip: clientIp(req) });

    json(res, 200, { ok: true, id, trashed: target.virtual, retentionDays: config.trashRetentionDays });
  });

  /** 回收站清单 */
  router.add('GET', '/api/v1/trash', async (req, res, p, ctx) => {
    const items = trash.list(ownerOf(ctx));
    json(res, 200, {
      retentionDays: config.trashRetentionDays,
      count: items.length,
      totalBytes: items.reduce((a, t) => a + t.size, 0),
      items: items.map((t) => ({
        id: t.id,
        path: t.virtual,
        name: path.posix.basename(t.virtual),
        size: t.size,
        deletedAt: t.deleted_at,
        purgeAt: t.purge_at,
      })),
    });
  });

  /**
   * 恢复。批量，且**单项失败不影响其余** ——
   * 用户勾了十项、其中一项的落点根已被移出配置，不该害得另外九项也恢复不了。
   */
  router.add('POST', '/api/v1/trash/restore', async (req, res, p, ctx) => {
    const b = await readJson(req, config.maxBodyBytes);
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : b.id ? [String(b.id)] : [];
    if (!ids.length) throw new HttpError(400, '缺少 id 或 ids', 'MISSING_ID');
    if (ids.length > 200) throw new HttpError(400, '一次最多恢复 200 项', 'TOO_MANY');

    const owner = ownerOf(ctx);
    const restored = [];
    const failed = [];
    for (const id of ids) {
      try {
        const done = await restoreOne(id, owner, ctx.principal);
        restored.push(done);
        audit.add({ actor: req.principal?.name ?? null, action: 'restore', target: done.path, ip: clientIp(req) });
      } catch (e) {
        failed.push({ id, code: e.code || 'INTERNAL', message: e.message });
      }
    }
    json(res, 200, { ok: restored.length > 0, restored, failed });
  });

  /** 彻底删除一项。物理删除，不进回收站 —— 这个动作不可逆，客户端必须二次确认 */
  router.add('DELETE', '/api/v1/trash/:id', async (req, res, p, ctx) => {
    const rec = trash.get(String(p.id));
    if (!rec) throw new HttpError(404, `回收站里没有这一项：${p.id}`, 'NOT_FOUND');
    const owner = ownerOf(ctx);
    if (owner != null && rec.owner_id !== owner) throw new HttpError(404, `回收站里没有这一项：${p.id}`, 'NOT_FOUND');
    await fsp.rm(rec.disk_path, { force: true });
    trash.purgeOne(rec.id);
    // purged 恒为「条数」，与清空接口保持同一形状，客户端才能共用一个响应类型
    json(res, 200, { ok: true, purged: 1, freedBytes: rec.size, path: rec.virtual });
  });

  /** 清空回收站 */
  router.add('DELETE', '/api/v1/trash', async (req, res, p, ctx) => {
    const items = trash.list(ownerOf(ctx));
    let freed = 0;
    for (const t of items) {
      // 单个删不掉（权限、已被外部移走）不该阻塞整批清理
      await fsp.rm(t.disk_path, { force: true }).catch(() => {});
      trash.purgeOne(t.id);
      freed += t.size;
    }
    json(res, 200, { ok: true, purged: items.length, freedBytes: freed });
  });

  /**
   * 找出 NAS 上内容相同的文件组。
   *
   * 「去重」这个需求有两个方向，缺一不可：
   *   ① 别再重复**传**进来   —— init/complete 的判定，在 uploads.js
   *   ② 已经把重复**存**下来的，找出来清掉
   * 只有①的话，用户看得到「以后不会了」，却收拾不了「已经有的」——
   * 而那些多半正是他去提这个需求的原因：盘上已经躺着好几个 G 的重复照片。
   *
   * 两份以上的才算重复，单份不列 —— 否则就是把整个归档倒给手机。
   */
  router.add('GET', '/api/v1/duplicates', async (req, res, p, ctx) => {
    const owner = ownerOf(ctx);
    const groups = files.duplicateGroups(200, owner);
    const out = [];
    let wasted = 0;

    for (const g of groups) {
      const copies = [];
      for (const rec of files.byHash(g.sha256, owner)) {
        let abs;
        try {
          abs = await safeResolve(rec.path, config.roots);
        } catch {
          continue;   // 记录落在白名单之外
        }
        const st = await fsp.stat(abs.abs).catch(() => null);
        // 库里可能留着指向已被外部删掉的路径的记录。这种是脏数据，不是重复 ——
        // 算进可释放空间的话，用户清完会发现空间一点没多，然后就不信这个功能了。
        if (!st?.isFile()) continue;
        copies.push({
          path: rec.path,
          size: st.size,
          uploadedAt: rec.uploaded_at,
          deviceId: rec.device_id ?? null,
        });
      }
      if (copies.length < 2) continue;

      // 新→旧。默认「保留最早那份」是在 resolve 里定的，这里只负责排序展示，
      // 让用户一眼看到最近落进来的那几份（通常就是该清掉的）
      copies.sort((a, b) => (b.uploadedAt ?? 0) - (a.uploadedAt ?? 0));
      const size = copies[0].size;
      const wastedBytes = size * (copies.length - 1);
      wasted += wastedBytes;
      out.push({ sha256: g.sha256, size, count: copies.length, wastedBytes, copies });
    }

    // 能省最多空间的排最前 —— 用户是来清空间的，不是来按哈希排序的
    out.sort((a, b) => b.wastedBytes - a.wastedBytes);

    json(res, 200, {
      groups: out,
      groupCount: out.length,
      fileCount: out.reduce((a, g) => a + g.count, 0),
      totalWastedBytes: wasted,
      retentionDays: config.trashRetentionDays,
    });
  });

  /**
   * 清理一组重复：留一份，其余进回收站。
   *
   * 刻意**走回收站而不是物理删除**。用户点这个按钮时多半只想省点空间，
   * 而「哪一份该留」是算法替他做的判断（默认留最早上传的那份）。
   * 判断错了却把文件彻底抹掉，就没有回头路；回收站 30 天，够他反悔。
   *
   * 逐项容错：其中一份移不动（权限、已被外部移走）不该让整组清理中止，
   * 否则用户会陷在「有一份永远删不掉，于是整组都清不了」里。
   */
  router.add('POST', '/api/v1/duplicates/resolve', async (req, res, p, ctx) => {
    const b = await readJson(req, config.maxBodyBytes);
    const sha = String(b.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(400, 'sha256 格式不正确', 'BAD_HASH');

    const owner = ownerOf(ctx);
    const recs = files.byHash(sha, owner);
    if (recs.length < 2) throw new HttpError(404, '这个哈希没有重复项', 'NOT_DUPLICATED');

    // 挑「保留」的位置：显式指定的优先，否则留**最早上传**的那份 ——
    // 它最可能是用户最初归档进来的，后面落下的（重传、硬链接出来的）才是冗余。
    let keepPath = b.keep ? String(b.keep) : null;
    if (keepPath) {
      if (!recs.some((r) => r.path === keepPath)) {
        throw new HttpError(400, `要保留的路径不在这一组里：${keepPath}`, 'KEEP_NOT_IN_GROUP');
      }
    } else {
      keepPath = [...recs].sort((a, c) => (a.uploaded_at ?? 0) - (c.uploaded_at ?? 0))[0].path;
    }

    const trashed = [];
    const failed = [];
    for (const rec of recs) {
      if (rec.path === keepPath) continue;
      try {
        const abs = await safeResolve(rec.path, config.roots);
        // 清理重复也是删除：保留下来那一份可以不在自己的目录里，
        // 但**要移走的那一份**必须在自己的目录里，否则越权。
        await assertWritePath(rec.path, ctx.principal, config.roots);
        const st = await fsp.stat(abs.abs).catch(() => null);
        if (!st?.isFile()) {
          // 文件本体已经不在（外部删掉了），记录一并清掉 ——
          // 否则它每次都会作为「一条清不掉的重复」出现在列表里
          files.remove(rec.path, owner);
          failed.push({ path: rec.path, code: 'BODY_MISSING', message: '文件本体已不存在，记录已清理' });
          continue;
        }
        trashed.push(await trashOne(rec.path, abs.abs, st.size, rec));
      } catch (e) {
        failed.push({ path: rec.path, code: e.code || 'INTERNAL', message: e.message });
      }
    }

    audit.add({
      actor: req.principal?.name ?? null,
      action: 'dedup-resolve',
      target: keepPath,
      ip: clientIp(req),
      detail: `trashed=${trashed.length} failed=${failed.length}`,
    });

    json(res, 200, {
      ok: failed.length === 0,
      sha256: sha,
      kept: keepPath,
      trashed,
      failed,
      freedBytes: trashed.reduce((a, t) => a + t.size, 0),
    });
  });

  /** 上传策略与其它可调参数 */
  router.add('GET', '/api/v1/settings', async (req, res) => {
    json(res, 200, {
      conflictPolicy: conflictPolicyOf(),
      dedupMode: dedupModeOf(),
      chunkSize: config.chunkSize,
      trashRetentionDays: config.trashRetentionDays,
      defaultTarget: config.defaultTarget,
    });
  });

  /**
   * 改全局上传策略。
   *
   * **要求主令牌**：`conflictPolicy` / `dedupMode` 是服务端级别的设置，
   * 影响的是「所有人的文件怎么落地」。一台普通设备能改它，就等于
   * 任何一把设备令牌都能把全家的去重关掉、或者把冲突策略改成覆盖 ——
   * 那与「令牌管理接口只认主令牌」的口径自相矛盾。
   *
   * 读接口（上面的 GET）不设限：客户端要能显示当前策略。
   */
  router.add('POST', '/api/v1/settings', async (req, res, p, ctx) => {
    requireRoot(ctx);
    const b = await readJson(req, config.maxBodyBytes);
    // 用 !== undefined 而不是 if (b.x)：空字符串是一个明确的非法值，
    // 该报错告诉用户，而不是静默忽略掉、让他以为设置成功了
    if (b.conflictPolicy !== undefined) {
      if (!CONFLICT_POLICIES.includes(b.conflictPolicy)) {
        throw new HttpError(400, `conflictPolicy 只能是 ${CONFLICT_POLICIES.join(' / ')}`, 'BAD_POLICY');
      }
      settings.set('conflictPolicy', b.conflictPolicy);
    }
    if (b.dedupMode !== undefined) {
      if (!DEDUP_MODES.includes(b.dedupMode)) {
        throw new HttpError(400, `dedupMode 只能是 ${DEDUP_MODES.join(' / ')}`, 'BAD_POLICY');
      }
      settings.set('dedupMode', b.dedupMode);
    }
    json(res, 200, { ok: true, conflictPolicy: conflictPolicyOf(), dedupMode: dedupModeOf() });
  });
}
