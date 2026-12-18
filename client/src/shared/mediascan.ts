/**
 * 相册枚举的纯逻辑层。
 *
 * 平台只负责「把系统给的原始条目吐出来」，剩下的事全在这里：
 * 归一化、去重、排序、Live Photo 配对、连拍分组。
 *
 * 为什么把这一层单独抽出来：这些规则**都是会静默出错的**——
 *   · Live Photo 的 `.mov` 伴生文件没配对 → 备份出来只有一张静止图，动的那半丢了；
 *   · 连拍一次性几百张的时间戳几乎相同 → 若按时间排序，会和使用者预期完全不一致；
 *   · iOS 在部分权限下不给文件名 → 必须自己合成，否则同名文件互相覆盖。
 * 三类错误都不会抛异常，只会在用户几周后翻相册时被发现。
 * 放在这里，就能在 Node 里把规则钉死，而不必等接上真机。
 */

/** 平台枚举出来的一条原始记录。字段名与各平台 API 的对应关系写在 adapters 里 */
export interface RawMediaEntry {
  /** 稳定标识：Android 用 MediaStore 的 _ID，iOS 用 PHAsset.localIdentifier */
  id: string;
  /**
   * 绝对文件路径（Android 的 `_data` 列）。
   *
   * 存在的理由是调试出来的：`resolver.openInputStream(content://media/external/images/media/<id>)`
   * 在这台机器上**返回 null 而不是抛异常**，于是「按 id 读字节」「按 id 出缩略图」
   * 两条路同时静默失败，界面上只有空白格子加一句「源文件已不存在」。
   * 而同一条记录用 `_data` 拿到的绝对路径可以正常 `FileInputStream` 打开。
   */
  dataPath?: string;
  /** 平台给的文件名。可能为空（iOS 在某些权限下不给） */
  name?: string;
  size?: number;
  /** 修改时间（毫秒） */
  mtime?: number;
  /** 拍摄时间（毫秒）。优先于 mtime 参与排序与日期分层 */
  takenAt?: number;
  /** 相册名，如「相机胶卷」「截图」「微信」 */
  album?: string;
  mimeType?: string;
  isVideo?: boolean;
  durationMs?: number;
  width?: number;
  height?: number;
  /** 连拍组标识。iOS 的 burstIdentifier / Android 的 GROUP_ID */
  burstId?: string;
  /** iOS 的 mediaSubtypes 是否标记为 Live Photo */
  isLivePhoto?: boolean;
}

export interface MediaEntry {
  id: string;
  name: string;
  size: number;
  mtime: number;
  takenAt: number;
  album: string;
  isVideo: boolean;
  durationMs?: number;
  width?: number;
  height?: number;
  /** 连拍组。同一组的条目在 UI 上折叠成一条 */
  burstId?: string;
  /** 这条是某个 Live Photo 的 mov 伴生 */
  livePhotoCompanionOf?: string;
  /** 这条有 mov 伴生（即它自己是一张 Live Photo 的静帧） */
  hasLivePhotoCompanion?: boolean;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** 把毫秒时间戳变成 `20261008_142530` */
export function stampOf(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '00000000_000000';
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'avi', 'mkv', '3gp', 'wmv', 'flv', 'webm', 'ts', 'mts']);

export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

export function isVideoName(name: string): boolean {
  return VIDEO_EXT.has(extOf(name));
}

export function baseNameOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? name : name.slice(0, dot);
}

/**
 * 平台没给文件名时合成一个。
 *
 * 用「拍摄时间 + 序号」而不是随机数：用户将来在 NAS 上翻到这些文件时，
 * 光看名字就知道是什么时候拍的、属于哪一批。随机名做不到这一点，
 * 而且每次重新枚举都会变，破坏账本的稳定标识。
 */
export function synthesizeName(entry: RawMediaEntry, index: number): string {
  const ms = entry.takenAt ?? entry.mtime ?? Date.now();
  const stamp = stampOf(ms);
  const ext = entry.mimeType ? extFromMime(entry.mimeType) : entry.isVideo ? 'mp4' : 'jpg';
  const prefix = entry.isVideo ? 'VID' : 'IMG';
  return `${prefix}_${stamp}_${pad(index % 1000, 3)}.${ext}`;
}

/**
 * MIME → 扩展名。
 *
 * 存在的理由：App 端 `chooseImage` 的临时副本**有时不带来文件名**，
 * 而它带来的 `type` 是可靠的。原来这里是不管三七二十一填 `jpg` ——
 * 一张 HEIC 或 PNG 会被写成 `.jpg` 传上 NAS，用户在群晖里点开就是打不开。
 * 认不出时返回 `bin`（调用方据此决定要不要退到自己那个兜底扩展名）。
 */
export function extFromMime(mime: string): string {
  const m = String(mime ?? '').toLowerCase();
  if (m.includes('heic') || m.includes('heif')) return 'heic';
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('bmp')) return 'bmp';
  if (m.includes('quicktime')) return 'mov';
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('3gpp')) return '3gp';
  if (m.includes('webm')) return 'webm';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  return 'bin';
}

/** 系统给临时副本加的时间戳前缀：`1791767690165_mmexport1791350246299.jpg` */

/**
 * 把系统临时副本的文件名还原成手机上的原始文件名。
 *
 * **这是「NAS 上的文件名为什么是一串数字」的答案。** App 端 `chooseImage`
 * 不把原始文件交给我们，而是复制一份到应用沙盒，**并在原名前加一个毫秒时间戳**。
 * 真机上拿到的就是 `1791767690165_mmexport1791350246299.jpg` —— 前面那 13 位
 * 是复制那一刻的 `Date.now()`，跟这张照片毫无关系，却被当成名字传上了 NAS。
 *
 * 判据刻意收紧到 **13 位数字开头**：`IMG_20261012_171430.jpg` 这类手机原生命名
 * 里也有长数字段，连拍序号 `_1`、`_2` 也一样，剥错就是把用户真正的名字改坏 ——
 * 而**改名没有回滚**，错一次 NAS 上就永久留下一批错名字。
 * 10 位（秒级）也刻意不剥：手机相机的文件名里有 10 位时间戳的写法。
 *
 * 返回空串表示这个名字里没留下任何原始信息（只剩一个复制时间戳），
 * 由调用方用一个自造名字顶上 —— 那也比把时间戳当名字传上去强。
 */
export function restoreOriginalName(name: string): string {
  const s = String(name ?? '').trim();
  // ① `<13位>_<原名>`：把前缀剥掉，剩下的就是原名（可能没有扩展名，照原样收）
  const withRest = /^(\d{13})_(.*)$/.exec(s);
  if (withRest) return withRest[2];
  // ② `<13位>.<ext>` 或纯 `<13位>`：只有复制时刻的信息，名字丢了
  if (/^\d{13}(\.[A-Za-z0-9]{1,5})?$/.test(s)) return '';
  return s;
}

/**
 * 归一化 + 去重 + 排序。
 *
 * 排序键是 `takenAt`（拍摄时间）而不是 `mtime`：从别的手机拷过来的照片，
 * mtime 是拷贝那一刻，一堆照片会挤在同一天，用户按日期分层时会觉得"全乱了"。
 * 拍摄时间才是他心里的那个时间。
 *
 * 去重按 id。**不按文件名去重** —— 同一个相册里 `IMG_0001.JPG` 完全可能有两张
 * （不同来源的照片拷到一起），按文件名去重会静默丢一张。
 */
export function normalizeMedia(raw: readonly RawMediaEntry[]): MediaEntry[] {
  const seen = new Set<string>();
  const out: MediaEntry[] = [];

  raw.forEach((r, i) => {
    if (!r || !r.id) return;
    if (seen.has(r.id)) return;
    seen.add(r.id);

    const name = r.name && r.name.trim() ? r.name.trim() : synthesizeName(r, i);
    const takenAt = r.takenAt ?? r.mtime ?? 0;
    out.push({
      id: r.id,
      name,
      size: Math.max(0, r.size ?? 0),
      mtime: r.mtime ?? takenAt,
      takenAt,
      album: r.album || '未分组',
      isVideo: r.isVideo ?? isVideoName(name),
      durationMs: r.durationMs,
      width: r.width,
      height: r.height,
      burstId: r.burstId,
    });
  });

  // 时间倒序（新的在前），同一时刻的按名字倒序，保证顺序稳定可复现
  out.sort((a, b) => (b.takenAt - a.takenAt) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return out;
}

/**
 * Live Photo 配对。
 *
 * iOS 把一张 Live Photo 暴露成两个独立资源：一张 HEIC/JPG 静帧 + 一个同名的 MOV。
 * 不配对的话，备份出来只有静帧，而「照片动起来的那三秒」永远丢了 ——
 * 用户不会立刻发现，但那是**不可恢复的损失**。
 *
 * 配对规则：静帧与视频的**基名相同**且拍摄时间相差 2 秒以内。
 * 放宽到 2 秒是因为两段资源的时间戳由系统分别写入，不保证完全一致。
 */
export function pairLivePhotos(entries: readonly MediaEntry[], windowMs = 2000): MediaEntry[] {
  const out = entries.map((e) => ({ ...e }));
  const stillByBase = new Map<string, MediaEntry>();
  for (const e of out) {
    if (e.isVideo) continue;
    const key = baseNameOf(e.name).toLowerCase();
    // 同名的多张静帧只认第一张（列表已排序，就是最新的那张）
    if (!stillByBase.has(key)) stillByBase.set(key, e);
  }

  for (const e of out) {
    if (!e.isVideo) continue;
    const still = stillByBase.get(baseNameOf(e.name).toLowerCase());
    if (!still) continue;
    // 系统分别写入两段资源的时间戳，不保证完全一致，给 2 秒余量
    if (Math.abs((still.takenAt || 0) - (e.takenAt || 0)) > windowMs) continue;
    e.livePhotoCompanionOf = still.id;
    still.hasLivePhotoCompanion = true;
  }
  return out;
}

export interface BurstGroup {
  burstId: string;
  entries: MediaEntry[];
  /** 建议保留的那一张（分辨率最高、其次体积最大） */
  keeper: MediaEntry;
}

/**
 * 连拍分组。
 *
 * 优先用平台给的 burstId（iOS 的 burstIdentifier、Android 的 GROUP_ID）。
 * 平台没给时才退化到按名字猜：连拍产生的文件名通常是 `IMG_1234`、`IMG_1234_1`…
 * 且时间戳彼此相差不到 2 秒。
 *
 * 名字猜测本身是有歧义的（`IMG_1234` 既可能是相机序号，也可能是某组的第 0 帧），
 * 所以只把它当兜底：主路径永远是平台给的 burstId。歧义靠**2 秒时间窗**收掉 ——
 * 连拍是同一瞬间连按，而两张普通照片之间几乎不可能只差 2 秒。
 *
 * 为什么值得单独处理：一次连拍几百张，全量备份上去既占空间，
 * 又会让时间轴看起来像「同一天拍了几百张一模一样的照片」。
 * 折叠成一组、默认只勾选推荐保留的那张，是用户真正想要的默认值。
 */
export function groupBursts(entries: readonly MediaEntry[], windowMs = 2000): BurstGroup[] {
  const groups = new Map<string, MediaEntry[]>();

  // ① 平台显式给的组
  for (const e of entries) {
    if (!e.burstId) continue;
    const arr = groups.get(e.burstId);
    if (arr) arr.push(e);
    else groups.set(e.burstId, [e]);
  }

  // ② 猜：基名去掉结尾的 `_数字` 后相同，且时间接近
  //
  // 注意是 **反复** 剥（`(?:[_-]\d+)+$` 而不是 `[_-]\d+$`）。
  // 一次连拍的命名是 `IMG_1234`、`IMG_1234_1`、`IMG_1234_2`……
  // 只剥一次的话，第一帧变成 `img`、其余帧变成 `img_1234`，
  // 两者不同 → **第一帧永远归不进组**，用户会看到「3 张一组 + 1 张散的」。
  const guessed = new Map<string, MediaEntry[]>();
  for (const e of entries) {
    if (e.burstId) continue;
    const base = baseNameOf(e.name).replace(/(?:[_-]\d+)+$/, '').toLowerCase();
    const arr = guessed.get(base);
    if (arr) arr.push(e);
    else guessed.set(base, [e]);
  }
  for (const [base, arr] of guessed) {
    if (arr.length < 2) continue;
    // 时间跨度太大说明只是重名，不是连拍
    const times = arr.map((x) => x.takenAt || 0).sort((a, b) => a - b);
    const maxGap = times.reduce((m, t, i) => (i === 0 ? 0 : Math.max(m, t - times[i - 1])), 0);
    if (maxGap > windowMs) continue;
    groups.set(`guess:${base}`, arr);
  }

  const out: BurstGroup[] = [];
  for (const [burstId, arr] of groups) {
    if (arr.length < 2) continue;
    const sorted = [...arr].sort((a, b) => area(b) - area(a) || b.size - a.size);
    out.push({ burstId, entries: [...arr].sort((a, b) => b.takenAt - a.takenAt), keeper: sorted[0] });
  }
  return out.sort((a, b) => (b.entries[0]?.takenAt ?? 0) - (a.entries[0]?.takenAt ?? 0));
}

const area = (e: MediaEntry): number => (e.width ?? 0) * (e.height ?? 0);

/**
 * 连拍组里「该留哪张、其余哪些可以跳过」。
 *
 * 与 `groupBursts` 的区别只在用途：那个返回「组 → 成员」，供 UI 展示分组；
 * 这个返回「保留 + 其余」，供**入队前过滤**用。
 *
 * 判据放在这里而不是各页面自写，是因为它直接决定「用户少备份了哪些照片」：
 * 两处各写一份，迟早出现「相册页留的是最高清那张、内容页留的是体积最大那张」，
 * 同一批连拍走不同入口得到不同结果 —— 而这种差异用户几乎不可能发现。
 *
 * 判据：**分辨率**优先，其次**体积**。不用文件名或顺序，因为连拍里
 * 第一张未必是拍得最好的一张（手抖、对焦未完成）。
 */
export function burstKeeps(entries: readonly MediaEntry[]): { keep: MediaEntry; all: MediaEntry[] }[] {
  const map = new Map<string, MediaEntry[]>();
  for (const e of entries) {
    if (!e.burstId) continue;
    const arr = map.get(e.burstId);
    if (arr) arr.push(e);
    else map.set(e.burstId, [e]);
  }
  const out: { keep: MediaEntry; all: MediaEntry[] }[] = [];
  for (const arr of map.values()) {
    // 单张的「组」不算连拍，否则每张照片都会多一次无意义的比较
    if (arr.length < 2) continue;
    const keep = [...arr].sort(
      (a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) || b.size - a.size,
    )[0];
    out.push({ keep, all: arr });
  }
  return out;
}

/** 连拍里该跳过的 id 集合。入队前直接拿去 filter */
export function burstSkipIds(entries: readonly MediaEntry[]): Set<string> {
  const skip = new Set<string>();
  for (const g of burstKeeps(entries)) {
    for (const e of g.all) if (e.id !== g.keep.id) skip.add(e.id);
  }
  return skip;
}

export interface AlbumSummary {
  album: string;
  count: number;
  bytes: number;
  videoCount: number;
  /** 该相册里最新一张的拍摄时间 */
  latestAt: number;
}

/** 按相册汇总。相册页的每一行都从这里来 */
export function summarizeAlbums(entries: readonly MediaEntry[]): AlbumSummary[] {
  const map = new Map<string, AlbumSummary>();
  for (const e of entries) {
    let s = map.get(e.album);
    if (!s) {
      s = { album: e.album, count: 0, bytes: 0, videoCount: 0, latestAt: 0 };
      map.set(e.album, s);
    }
    s.count += 1;
    s.bytes += e.size;
    if (e.isVideo) s.videoCount += 1;
    if (e.takenAt > s.latestAt) s.latestAt = e.takenAt;
  }
  return [...map.values()].sort((a, b) => b.latestAt - a.latestAt);
}

export interface MediaStats {
  count: number;
  bytes: number;
  photos: number;
  videos: number;
  livePhotos: number;
  burstGroups: number;
  /** 连拍里可以省下的条数（折叠后只留 keeper） */
  burstSkippable: number;
}

export function summarizeMedia(entries: readonly MediaEntry[], bursts: readonly BurstGroup[]): MediaStats {
  let bytes = 0;
  let photos = 0;
  let videos = 0;
  let live = 0;
  for (const e of entries) {
    bytes += e.size;
    if (e.isVideo) videos += 1;
    else photos += 1;
    if (e.hasLivePhotoCompanion) live += 1;
  }
  return {
    count: entries.length,
    bytes,
    photos,
    videos,
    livePhotos: live,
    burstGroups: bursts.length,
    burstSkippable: bursts.reduce((a, g) => a + g.entries.length - 1, 0),
  };
}
