import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { HttpError } from './http.js';
import { resolveSafe } from './safe-path.js';
import { assertPhotoDiskScope, isMediaType, joinVirtual, mediaTypeOf, resolvePhotoView } from './photos-scope.js';

/**
 * 自研照片层：**零新增进程/容器**的照片浏览。
 *
 * 背景（用户 2026-12-09 的决定）：PiGallery2 要单独一个容器，用户明确不要。
 * 于是这一层长在 nas-sync 自己身上 —— 同一进程、同一端口、同一套鉴权与限速。
 *
 * ── 三条设计取舍，都写在这里免得日后又被当成 bug ──────────────────────
 *
 * ① **目录优先，不做全量索引。** 大型 NAS 目录可能包含数十万图片文件。
 *    任何「先把全部照片扫进 SQLite」的做法在低功耗 NAS 上都要跑几十分钟，
 *    还会因为新增/改名长期漂移。这里只列**当前这一层目录**，看到哪儿算哪儿 ——
 *    与 PiGallery2 的「disk is the source of truth」同一个立场，但更省。
 *
 * ② **拍摄时间用文件 mtime。** 不读 EXIF：读 EXIF 要给每个文件多开一次读取，
 *    而 384k 文件的目录里一次列目录就要付这个代价。mtime 对「按日期分组」够用，
 *    误差只出现在「拷来拷去改了 mtime」的老照片上。真需要 EXIF 时再补，别在这里假装。
 *
 * ③ **缩略图懒生成 + 落盘缓存，sharp 是可选依赖。**
 *    只有被看到的图才生成缩略图；缓存键含 mtime 与 size，文件一改就换键，
 *    所以不需要失效逻辑。sharp 装不上时**不阻断启动**：缩略图接口降级为直出原图，
 *    日志里说清楚一次 —— 总比整个服务起不来强。
 */

/** 缩略图三档，与引擎模式（320/1080/2160）对齐：客户端两套实现看到的图尺寸一致 */
const SIZE_PX = { small: 320, medium: 1080, large: 2160 };
const DEFAULT_SIZE = 'small';

/** 一次列目录最多回多少个媒体项。超出仍如实报总数，只是这一屏给不了那么多 */
const MAX_MEDIA = 4000;
const STAT_BATCH = 32;
const newestFirst = (a, b) => b.takenAt - a.takenAt || a.name.localeCompare(b.name);

/**
 * 递归看几层。**备份默认按「年/月」分层**（`resolveSubdir` 的 `date` 规则），
 * 相册只列一层时，一个装满照片的「日常照」会显示 0 张 —— 真机上就是这么撞出来的。
 * 三层覆盖「相册/设备/年/月」这类真实分层（实测夹具是 照片/日常照/2026/10）。
 */
const DEEP_MAX_DEPTH = 3;

/** 递归时最多看多少个目录项。到量就停并如实标 truncated，绝不把整棵 384k 树的桩都踩一遍 */
const DEEP_MAX_ENTRIES = 3000;

/** 系统目录 / 索引目录：DSM 自己在里面放缩略图与回收站，列出来只会污染相册 */
const RESERVED = new Set(['@eaDir', '#recycle', '@recycle', '@tmp', '@unlink', 'Thumbs.db', '.DS_Store', 'desktop.ini']);
const isReserved = (name) => name.startsWith('.') || RESERVED.has(name) || name.startsWith('SYNOINDEX_');

const cleanSize = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return Object.hasOwn(SIZE_PX, s) ? s : DEFAULT_SIZE;
};

const contentTypeOf = (name) => {
  const ext = path.extname(name).toLowerCase();
  return ({
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif',
    '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v',
    '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
    '.3gp': 'video/3gpp',
  })[ext] || 'application/octet-stream';
};

/* ─────────────────────── sharp：可选依赖 ─────────────────────── */

let sharpPromise = null;
let warnedNoSharp = false;

/**
 * 只在真的要生成缩略图时才 import sharp。
 * 装不上就返回 null，**永不 throw** —— 见文件头 ③。
 */
function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp')
      .then((m) => m.default)
      .catch((e) => {
        if (!warnedNoSharp) {
          warnedNoSharp = true;
          console.warn(`[photos] 没有可用的 sharp（${e.message}）。缩略图将直出原图，列表与浏览不受影响。`);
        }
        return null;
      });
  }
  return sharpPromise;
}

/* ─────────────────────── 缩略图缓存 ─────────────────────── */

const thumbDir = () => path.join(config.dataDir, 'thumbs');

const thumbKey = (virtual, stat, px) =>
  crypto.createHash('sha1').update(`${virtual}\u0000${stat.mtimeMs}\u0000${stat.size}\u0000${px}`).digest('hex');

const thumbFile = (key) => path.join(thumbDir(), key.slice(0, 2), `${key}.jpg`);

/** 同键并发只生成一次：网格一次滚过去会同时要二十张，别让同一张被编码二十遍 */
const inFlight = new Map();

/**
 * 生成（或取缓存）一张缩略图，返回文件路径。
 *
 * 先写临时文件再 rename：rename 在同一文件系统上是原子的，
 * 于是「半个 JPEG」永远不会被下一次请求读到 —— 这正是客户端最怕的「花屏」来源。
 */
async function ensureThumb(virtual, abs, stat, px) {
  const key = thumbKey(virtual, stat, px);
  if (inFlight.has(key)) return inFlight.get(key);
  const job = (async () => {
    // 在第一次异步查盘前登记任务，命中磁盘缓存时也只查一次。
    const file = thumbFile(key);
    try {
      await fsp.access(file);
      return file;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const sharp = await loadSharp();
    if (!sharp) return null;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await sharp(abs)
      .rotate() // 手机照片的 EXIF 方向不读就会躺倒；rotate() 无参按 EXIF 自动摆正
      .resize(px, px, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toFile(tmp);
    await fsp.rename(tmp, file);
    return file;
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}

/**
 * 有界递归：相册卡要答「这个目录里到底有多少张」。
 *
 * 与 ① 的立场不冲突 —— 这里仍然**不建索引、不预扫**，只是把「这一层」放宽成
 * 「这一子树到 N 层」，而且全程受两个上限约束（层数、条目数）。任何一个子目录
 * 被删、没权限、是坏链接，都只跳过那一支：一张封面失败不该让整条横滑变红。
 */
async function collectDeep(absRoot, virtualRoot, depth, rootEntries) {
  let budget = DEEP_MAX_ENTRIES;
  let truncated = false;
  const media = [];
  const stack = [{ abs: absRoot, virtual: virtualRoot, level: 0 }];
  while (stack.length) {
    const here = stack.pop();
    let entries;
    try {
      entries = here.level === 0 ? rootEntries : await fsp.readdir(here.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (isReserved(entry.name)) continue;
      if (budget-- <= 0) return { media, truncated: true };
      if (entry.isDirectory()) {
        if (here.level < depth) {
          stack.push({
            abs: path.join(here.abs, entry.name),
            virtual: joinVirtual(here.virtual, entry.name),
            level: here.level + 1,
          });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const type = mediaTypeOf(entry.name);
      if (!isMediaType(type)) continue;
      let st;
      try {
        st = await fsp.stat(path.join(here.abs, entry.name));
      } catch {
        continue;
      }
      media.push({
        name: entry.name,
        path: joinVirtual(here.virtual, entry.name),
        type,
        size: st.size,
        takenAt: Math.trunc(st.mtimeMs),
        width: null,
        height: null,
      });
    }
  }
  return { media, truncated };
}

/* ─────────────────────── 对外能力 ─────────────────────── */

export const photosNative = {
  /** 给 App 看：这层**始终在**（不依赖任何外部引擎） */
  info() {
    return { configured: true, mode: 'native' };
  },

  /**
   * 列一层目录：子目录 + 媒体。不传 path 就是该成员的默认目录。
   *
   * 分批读取媒体元数据，避免一次性排队整个相册的 stat。坏链接只跳过单项。
   */
  async listDir(principal, virtual, options = {}) {
    const view = resolvePhotoView(principal, virtual);
    await assertPhotoDiskScope(principal, view);
    const { abs } = resolveSafe(view, config.roots);

    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        throw new HttpError(404, `目录不存在：${view}`, 'NOT_FOUND');
      }
      throw e;
    }

    const directories = [];
    const media = [];
    let mediaCount = 0;
    function addEntry(entry, st) {
      if (st.isDirectory()) {
        directories.push({ name: entry.name, path: joinVirtual(view, entry.name) });
        return;
      }
      if (options.deep || !st.isFile()) return;
      const type = mediaTypeOf(entry.name);
      // 文档、安装包、压缩包不进相册：它们解不出缩略图，而回退是「直出原图」，
      // 一个几十 MB 的 apk 顶在网格里就是一次白跑流量（见 photos-scope 里 mediaTypeOf 的说明）
      if (!isMediaType(type)) return;
      mediaCount++;
      media.push({
        name: entry.name,
        path: joinVirtual(view, entry.name),
        type,
        size: st.size,
        takenAt: Math.trunc(st.mtimeMs), // 见文件头 ②
        width: null,
        height: null,
      });
    }

    for (let i = 0; i < entries.length; i += STAT_BATCH) {
      // deep 由 collectDeep 统一读取普通文件，首层这里只需找目录（包括链接）。
      const batch = entries.slice(i, i + STAT_BATCH).filter((d) => !isReserved(d.name)
        && (!d.isFile() || (!options.deep && isMediaType(mediaTypeOf(d.name)))));
      if (!batch.length) continue;
      const stats = await Promise.allSettled(batch.map((d) => fsp.stat(path.join(abs, d.name))));
      stats.forEach((result, j) => {
        if (result.status === 'fulfilled') addEntry(batch[j], result.value);
      });
      // 每积累一屏再裁剪，保留全局最新的一屏和完整计数。
      if (media.length >= MAX_MEDIA * 2) {
        media.sort(newestFirst);
        media.length = MAX_MEDIA;
      }
    }

    // 新的在前：相册第一眼应该是最新的照片，与主流相册一致
    media.sort(newestFirst);
    directories.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

    // 显式要 deep 才算子树：默认仍是「只这一层」，省掉不必要的一次遍历
    if (options.deep) {
      const deep = await collectDeep(abs, view, Number.isFinite(options.depth) ? options.depth : DEEP_MAX_DEPTH, entries);
      deep.media.sort(newestFirst);
      return {
        path: view,
        enginePath: null,
        directories,
        media: deep.media.slice(0, MAX_MEDIA),
        count: { directories: directories.length, media: deep.media.length, truncated: deep.truncated },
      };
    }

    return {
      path: view,
      enginePath: null, // 自研层没有「引擎侧路径」这回事，如实给 null 而不是编一个
      directories,
      media: media.slice(0, MAX_MEDIA),
      count: { directories: directories.length, media: mediaCount },
    };
  },

  /**
   * 取缩略图 / 原图。返回 `{ status, contentType, contentLength, stream }`，路由层直接回给 App。
   *
   * 缩略图走磁盘缓存（`fs.createReadStream`），原图直出；**两者都不进内存**。
   */
  async openMedia(principal, virtual, { size } = {}) {
    const view = resolvePhotoView(principal, virtual, { required: true });
    await assertPhotoDiskScope(principal, view);
    const { abs } = resolveSafe(view, config.roots);

    const st = await fsp.stat(abs).catch((e) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw new HttpError(404, `文件不存在：${view}`, 'NOT_FOUND');
      throw e;
    });
    if (st.isDirectory()) throw new HttpError(400, '这是一个目录，不是图片', 'IS_DIRECTORY');

    const name = path.basename(view);

    if (size) {
      const kind = mediaTypeOf(name);
      if (kind !== 'photo') {
        // 视频封面要抽帧，那是 ffmpeg 的活，不是本进程的。如实说，别回一张坏图
        throw new HttpError(501, '视频缩略图暂不支持（需要抽帧），请先下载原片', 'THUMB_UNSUPPORTED');
      }
      const px = SIZE_PX[cleanSize(size)];
      const cached = await ensureThumb(view, abs, st, px).catch((e) => {
        // 解码失败（HEIC 无解码器、文件损坏）：回退到原图，客户端至少能看到东西
        if (!warnedNoSharp) console.warn(`[photos] 生成缩略图失败（${name}）：${e.message}`);
        return null;
      });
      if (cached) {
        const s = await fsp.stat(cached);
        return {
          status: 200,
          contentType: 'image/jpeg',
          contentLength: s.size,
          stream: fs.createReadStream(cached),
        };
      }
    }

    return {
      status: 200,
      contentType: contentTypeOf(name),
      contentLength: st.size,
      stream: fs.createReadStream(abs),
    };
  },

  /** 有界、即时的文件系统检索；只遍历成员可见路径，不建立全量持久索引。 */
  async search(principal, params = {}) {
    const view = resolvePhotoView(principal, params.path);
    await assertPhotoDiskScope(principal, view);
    const { abs } = resolveSafe(view, config.roots);
    const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
    const offset = Math.max(0, Number(params.offset) || 0);
    const from = Number.isFinite(params.from) ? params.from : -Infinity;
    const to = Number.isFinite(params.to) ? params.to : Infinity;
    const text = String(params.text ?? '').trim().toLocaleLowerCase();
    const maxEntries = 50000;
    const stack = [{ abs, virtual: view, depth: 0 }];
    const media = [];
    const candidates = [];
    let scanned = 0;
    let truncated = false;
    while (stack.length) {
      const here = stack.pop();
      let entries;
      try { entries = await fsp.readdir(here.abs, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (isReserved(entry.name)) continue;
        if (++scanned > maxEntries) { truncated = true; stack.length = 0; break; }
        const childAbs = path.join(here.abs, entry.name);
        if (entry.isDirectory()) {
          if (here.depth < 32) stack.push({ abs: childAbs, virtual: joinVirtual(here.virtual, entry.name), depth: here.depth + 1 });
          continue;
        }
        if (!entry.isFile()) continue;
        const type = mediaTypeOf(entry.name);
        if (!isMediaType(type) || (text && !entry.name.toLocaleLowerCase().includes(text))) continue;
        candidates.push({ name: entry.name, virtual: joinVirtual(here.virtual, entry.name), type, abs: childAbs });
      }
    }
    // 逐文件 await stat 会让 50000 个候选串行排队；按 128 个一批并发，排序后的结果与原先一致。
    for (let i = 0; i < candidates.length; i += 128) {
      const got = await Promise.all(candidates.slice(i, i + 128).map(async (c) => {
        let st;
        try { st = await fsp.stat(c.abs); } catch { return null; }
        const takenAt = Math.trunc(st.mtimeMs);
        if (takenAt < from || takenAt > to) return null;
        return { name: c.name, path: c.virtual, type: c.type, size: st.size, takenAt, width: null, height: null, place: null };
      }));
      for (const m of got) if (m) media.push(m);
    }
    media.sort(newestFirst);
    return { path: view, limit, offset, media: media.slice(offset, offset + limit), count: media.length, truncated };
  },

  /** 自研层基于文件名给出简单联想；搜索服务保持无索引依赖。 */
  async autocomplete(principal, text) {
    const q = String(text ?? '').trim().toLocaleLowerCase();
    if (!q) return { terms: [] };
    const result = await this.search(principal, { text: q, limit: 100 });
    return { terms: [...new Set(result.media.map((m) => m.name))].slice(0, 20) };
  },

  /** 引擎对账只对引擎有意义 */
  async reconcile() {
    throw new HttpError(501, '自研照片层没有引擎账号需要核对了', 'NO_ENGINE');
  },
};
