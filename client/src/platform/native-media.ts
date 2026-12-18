import {
  type MediaEntry,
  type RawMediaEntry,
  normalizeMedia,
  pairLivePhotos,
  groupBursts,
  restoreOriginalName,
  type BurstGroup,
} from '../shared/mediascan';
import { type ScanFilter, DEFAULT_SCAN_FILTER, shouldSkip } from '../shared/scanfilter';
import { recordDiagError } from '../shared/diag';
import { createYielder } from '../shared/yield';
import type { ByteRange, SourceAdapter, SourceFile, SourceStat } from '../core/source';
import { decodeChannelRange, decodeStreamRange, iosDataToUint8, javaBytesToUint8Async, looksLikeZeroFill } from './native-file-read';
import { androidThumbnail, type ThumbnailBytes } from './thumbnail';
import { localThumbnail } from './local-thumbnail';

/**
 * 原生相册枚举（边界表第 1 项）。
 *
 * ## 为什么是这个结构
 *
 * `plus.android` / `plus.ios` 能反射调用系统 API，所以「遍历相册」**不需要**
 * 自己写原生插件 —— 但反射代码只能在真机上跑，办公室里一行都验证不了。
 *
 * 于是这里把「能验证的」和「不能验证的」彻底分开：
 *
 *   ┌──────────────────────────────┐
 *   │ MediaScanner  分页·过滤·排序·配对  │  ← 纯逻辑，Node 里全测过
 *   ├──────────────────────────────┤
 *   │ NativeMediaBridge  接口          │  ← 传进传出都是普通数据
 *   ├──────────────────────────────┤
 *   │ Android/iOS 反射实现             │  ← 只能在真机上验
 *   └──────────────────────────────┘
 *
 * 桥之上的一切都能用假桥单测（见 test/run.ts 里的 FakeMediaBridge）。
 * 真机上出问题，问题一定在桥里 —— 排查范围从「整个相册备份模块」
 * 缩到「两个文件里那几个 java/objc 调用」。
 *
 * ## 读取而不是复制
 *
 * 桥只负责「枚举」和「按偏移读字节」。**不把相册拷进临时目录再上传** ——
 * 那会在手机上凭空多占一份与相册等大的空间，而用户装这个 App 的动机
 * 恰恰是手机空间不够。
 */

/** 相册（系统相册是"桶"，Android 用 BUCKET_ID，iOS 用 PHAssetCollection） */
export interface NativeAlbum {
  id: string;
  name: string;
  count: number;
  /** iOS 的智能相册（如"最近项目"）不是真实集合，落点规则里要区别对待 */
  isSmart?: boolean;
}

export interface BridgeCapabilities {
  /** 能列举相册 */
  albums: boolean;
  /** 能按相册分页列举资源 */
  assets: boolean;
  /** 能按偏移读字节（不能读就只能枚举，导出时得另想办法） */
  randomRead: boolean;
  /** 能通过系统选择器让用户授权某个目录 */
  directoryPicker: boolean;
  /** 面向用户的说明。能力缺失时必须说清楚原因，不能只是"失败" */
  note: string;
}

/**
 * 平台桥。实现者只需要保证「传进去 id、传出来普通数据」，
 * 不承担任何业务规则 —— 过滤、排序、配对都在 MediaScanner 里。
 */
export interface NativeMediaBridge {
  readonly platform: 'android' | 'ios' | 'unsupported';
  capabilities(): BridgeCapabilities;
  /** 首次调用时才申请权限并初始化，避免 App 一启动就弹权限框 */
  ensurePermission(): Promise<boolean>;
  imageAccess?(): 'full' | 'limited' | 'denied';
  listAlbums(): Promise<NativeAlbum[]>;
  /** 仅用于本机手动选择，不能加入 listAlbums，否则会影响自动扫描。 */
  listImagePage?(offset: number, limit: number, cancelled?: () => boolean, onPreview?: ImagePreview): Promise<ImagePage>;
  /** 分页列举。系统一次给几万条会把 WebView 撑死，必须分页 */
  listAssets(albumId: string, offset: number, limit: number): Promise<RawMediaEntry[]>;
  /** 按偏移读字节。返回的数组长度必须等于 length */
  readAsset(assetId: string, offset: number, length: number): Promise<Uint8Array>;
  /** 资源大小。用 dateTaken 等元数据拿不到时单独问 */
  assetSize(assetId: string): Promise<number>;
  /**
   * 取一张缩略图（已编码的字节，如 JPEG）。拿不到返回 null，UI 用占位图兜底。
   *
   * 放在桥里而不是「读原图再在 JS 里解码」：原图可能是几十 MB 的 HEIC，
   * 而系统已经算好了 512px 缩略图 —— 读它比读原图省两个数量级。
   */
  getThumbnail(assetId: string, maxPx: number, isVideo: boolean): Promise<ThumbnailBytes | null>;
  getThumbnailUrl?(assetId: string, maxPx: number, revision: string): Promise<string>;
  /**
   * 按文件名（可加大小约束）反查一条资源。
   *
   * 存在的理由：App 端 `chooseImage` 只给一个临时副本，**不带手机上的原始文件名、
   * 也不带拍摄日期**（`mtime` 是复制那一刻）。要满足「名字与手机一致 + 带上拍摄日期」，
   * 唯一的路就是拿临时副本的名字回系统索引里问一次。
   *
   * 查不到、或者认不准，一律返回 `null` —— 这是「有最好」的能力，不是必须的，
   * 调用方必须能退回临时副本。
   */
  findByName(name: string, size?: number): Promise<RawMediaEntry | null>;
  /** 释放 native 引用（Android 的 Cursor、iOS 的 Objective-C 对象） */
  release(): void;
}

// ———————————————————————————— 能力探测 ————————————————————————————

interface PlusAndroid {
  requestPermissions?(permissions: string[], success: () => void, failure: () => void): void;
  runtimeMainActivity(): unknown;
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  newObject(...args: unknown[]): unknown;
  onCallback?: unknown;
}

interface PlusIos {
  importClass(name: string): unknown;
  importProtocol?(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  implements?(name: string): unknown;
  deleteObject?(obj: unknown): void;
}

declare const plus:
  | undefined
  | {
      os: { name: string };
      android?: PlusAndroid;
      ios?: PlusIos;
      io: { resolveLocalFileSystemURL(url: string, ok: (e: unknown) => void, fail: (e: unknown) => void): void };
      gallery?: { save(path: string, ok: () => void, fail: (e: unknown) => void): void };
    };

const plusOs = (): 'android' | 'ios' | 'none' => {
  if (typeof plus === 'undefined' || !plus) return 'none';
  const n = String(plus.os?.name ?? '').toLowerCase();
  if (n === 'android') return 'android';
  if (n === 'ios') return 'ios';
  return 'none';
};

export const isAndroid = (): boolean => plusOs() === 'android';
export const isIos = (): boolean => plusOs() === 'ios';

function unsupportedBridge(note: string): NativeMediaBridge {
  return {
    platform: 'unsupported',
    capabilities: () => ({
      albums: false,
      assets: false,
      randomRead: false,
      directoryPicker: false,
      note,
    }),
    async ensurePermission() {
      return false;
    },
    async listAlbums() {
      return [];
    },
    async listAssets() {
      return [];
    },
    async readAsset() {
      throw new Error(note);
    },
    async assetSize() {
      throw new Error(note);
    },
    async getThumbnail() {
      return null;
    },
    async findByName() {
      return null;
    },
    release() {},
  };
}

// ———————————————————————————— Android · MediaStore ————————————————————————————

/**
 * MediaStore 的列。Android 10 起分区存储，`DATA`（真实路径）对第三方应用不可用，
 * 所以不能走「拿到路径再当普通文件读」那条路 —— 必须用 ContentResolver。
 * 这也是为什么这个桥要自己实现 `readAsset`，而不能复用 plus.io。
 *
 * **列名写错不是「少一个字段」，是整个查询被系统拒绝。**
 * 这里原来写的是 `size`，而 MediaStore 的列名是 `_size`（同一个文件里
 * `queryAssetSize` 用的就是 `_size`）—— `resolver.query()` 带一个不存在的
 * 投影列会抛 `IllegalArgumentException`，于是「扫描相册」这条路整条跑不起来，
 * 界面表现却只是「点了一下没反应」。
 *
 * 另外 `relative_path` / `group_id` / `duration` 是 API 29+ 才有的列，
 * 老系统上同样会让整条查询失败 —— 所以下面留了一份「一定存在」的核心列，
 * 全量列失败时用它重试（宁可少几个字段，也不能让整条路打不开）。
 */
const ANDROID_COLUMNS = [
  '_id',
  '_display_name', // 真名是 `_display_name`，写成 display_name 会被 provider 拒掉
  '_size',
  '_data', // 绝对路径。见 RawMediaEntry.dataPath 的注释
  'date_added', // 秒
  'date_modified', // 秒
  'datetaken', // 毫秒，可能为 null。注意没有下划线：写 date_taken 直接被 provider 拒
  'mime_type',
  'width',
  'height',
  'duration',
  'bucket_id',
  'bucket_display_name',
  'relative_path',
  'group_id', // 连拍组，API 29+
];

/**
 * 列表页（只画格子）用的投影。
 *
 * 真机上「点本机要卡两三秒」的一半账单在这里：`queryAndroidRows` 每读一列就是
 * 一次 JS→Java 过桥，15 列 × 120 行 = 1800 次同步调用，全压在 JS 线程上。
 * 格子上要的只是「哪一张、多大、什么类型、什么时候拍的、文件在哪」——
 * width/height/duration/group_id/relative_path/date_modified 这 6 列不取，
 * 每行省 6 次过桥（见 listAssets 的 pageProjection）。
 */
const ANDROID_COLUMNS_PAGE = [
  '_id',
  '_display_name',
  '_size',
  '_data',
  'date_added',
  'datetaken',
  'mime_type',
  'bucket_display_name',
];

/** 从 API 1 起就存在的列。任何一条查询失败都退到这一组重试 */
const ANDROID_COLUMNS_CORE = [
  '_id',
  '_display_name', // 真名是 `_display_name`，写成 display_name 会被 provider 拒掉
  '_size',
  '_data',
  'date_added',
  'date_modified',
  'datetaken',
  'mime_type',
  'bucket_id',
  'bucket_display_name',
];

/** 从 Cursor 安全地取一个字符串。列不存在 / 值为 null 都返回 undefined，不抛 */
function cursorString(cursor: unknown, plusA: PlusAndroid, index: number): string | undefined {
  try {
    const v = plusA.invoke(cursor, 'getString', index);
    return v === null || v === undefined ? undefined : String(v);
  } catch {
    return undefined;
  }
}

function cursorLong(cursor: unknown, plusA: PlusAndroid, index: number): number | undefined {
  try {
    const v = plusA.invoke(cursor, 'getLong', index);
    return v === null || v === undefined ? undefined : Number(v);
  } catch {
    return undefined;
  }
}

function columnIndex(cursor: unknown, plusA: PlusAndroid, name: string): number {
  try {
    return Number(plusA.invoke(cursor, 'getColumnIndex', name));
  } catch {
    return -1;
  }
}

/** `content://media/external/images/media` —— MediaStore 的图片集合，API 1 至今没变过 */
export const MEDIA_IMAGES_URI = 'content://media/external/images/media';

/**
 * 解析「图片集合」的 uri。
 *
 * 正常路径是 `MediaStore.Images.Media.EXTERNAL_CONTENT_URI`，但它是一条**三级
 * 属性链**，而且中间两段是**嵌套类**（Images / Video 都是 MediaStore 的内部类）。
 * plus.android 各运行时对「嵌套类能不能当属性取」并不一致，取不到就是 undefined。
 *
 * 取不到时不要猜、也不要让 undefined 流进 `resolver.query()` —— 那会抛一个
 * 看不懂的原生异常，或者更糟：返回一个空 Cursor。症状是**相册列表永远是空的**，
 * 而界面上只会说「没找到照片」，用户会去怀疑自己的相册里是不是真的没东西。
 *
 * 所以退到字面量 URI。这个值从 API 1 起就没变过，兜底没有任何风险。
 */
export function resolveExternalMediaUri(
  nested: unknown,
  literal: string,
  parse: (uri: string) => unknown,
): unknown {
  if (nested !== undefined && nested !== null) return nested;
  return parse(literal);
}

/**
 * 一个资源可能落在哪几张 MediaStore 表里。
 *
 * 同一个 `_id` 在整个 MediaStore 里是全局一致的，但**打开流必须用资源
 * 所属那张表的 content uri**：拿 images 的 uri 去开一个视频会失败。
 * 而 `file`（统一视图）表并非所有设备都注册，所以要按顺序试。
 *
 * 纯函数，单测直接钉住顺序 —— 少写一条，那类资源就整批传不了。
 */
/**
 * `_id → 绝对路径`。列目录时顺手记下，读字节 / 出缩略图 / 量大小时直接用。
 *
 * 为什么要这张表：真机上 `openInputStream`/`openFileDescriptor` 对
 * `content://media/external/...` 一律返回 null（不抛异常），而同一张图的
 * `_data` 路径可以正常打开。所以「按 id 走 ContentResolver」这条路在这台
 * MIUI 上根本不通，必须有一条按路径走的路兜住。
 */
const pathById = new Map<string, string>();

/** 调试用：某条资产记下来的绝对路径（自检页要它） */
export function dataPathOf(assetId: string): string | undefined {
  return pathById.get(assetId);
}

export function assetContentUris(assetId: string): string[] {
  const id = encodeURIComponent(String(assetId ?? ''));
  return [
    `content://media/external/images/media/${id}`,
    `content://media/external/video/media/${id}`,
    `content://media/external/file/${id}`,
    `content://media/external/audio/media/${id}`,
  ];
}

/**
 * 一行 Cursor → RawMediaEntry。
 * 导出成独立函数是为了能在测试里直接喂一个「假 cursor」——
 * 这一层最容易错的是 Android 的**时间单位**和**列名**：
 * date_added / date_modified 是**秒**，`datetaken` 是**毫秒**（且真名没有下划线，
 * 写成 `date_taken` 会被 MediaProvider 报 `Invalid column date_taken`）。
 * 混用会让整个相册的时间轴偏到 1970 年，而它不会报任何错。
 */
export function extractAndroidRow(
  getString: (name: string) => string | undefined,
  getLong: (name: string) => number | undefined,
): RawMediaEntry | null {
  const id = getString('_id');
  if (!id) return null;

  const dataPath = getString('_data');
  if (dataPath) pathById.set(id, dataPath);

  const mime = getString('mime_type') ?? '';
  const takenRaw = getLong('datetaken');
  const addedSec = getLong('date_added');
  const modifiedSec = getLong('date_modified');

  // 优先拍摄时间；没有就退到 date_added（秒 → 毫秒）
  const mtime = modifiedSec ? modifiedSec * 1000 : addedSec ? addedSec * 1000 : 0;
  const takenAt = takenRaw && takenRaw > 0 ? takenRaw : mtime;

  const relPath = getString('relative_path') ?? '';
  const bucket = getString('bucket_display_name');

  return {
    id,
    dataPath,
    name: getString('_display_name'),
    // 列名是 `_size` 而不是 `size`。写错的话 getLong 只会拿到 undefined → 0，
    // 界面上「大小」那一栏永远是 0，而上传本身走的是 assetSize()，看不出异常
    size: getLong('_size') ?? 0,
    mtime,
    takenAt,
    album: bucket || relPath.replace(/^\/|\/$/g, '') || '相机胶卷',
    mimeType: mime || undefined,
    isVideo: mime.startsWith('video/'),
    durationMs: getLong('duration') ?? undefined,
    width: getLong('width') ?? undefined,
    height: getLong('height') ?? undefined,
    burstId: getLong('group_id') ? String(getLong('group_id')) : undefined,
  };
}

/**
 * 查一批行。**列集合失败会自动退到核心列重试一次。**
 *
 * 为什么值得单独写：`resolver.query()` 只要投影里有一个不存在的列就整条抛错，
 * 而我们想要的字段里有一半是 API 29+ 才有的。不重试的话，症状是
 * 「老一点儿的系统上，扫描相册这条路整个打不开」—— 而这条路是唯一能拿到
 * 手机原始文件名与拍摄时间的地方。
 */
function queryAndroidRows(
  plusA: PlusAndroid,
  resolver: unknown,
  uri: unknown,
  selection: string | null,
  args: (string | number)[] | null,
  sort: string | null,
  preferred?: readonly string[],
): RawMediaEntry[] {
  // 返回 null 表示「这组列被 provider 拒了」，和「查得到但确实是空的」区分开。
  // plus.android 不会把 provider 抛的 IllegalArgumentException 变成 JS 异常，
  // 它把整条查询**吞成一个 null cursor** —— 所以「cursor 为空」在这里必须当成
  // 失败信号去换一组列，否则症状就是相册里明明有 105 张、界面说 0 项。
  const attempt = (cols: readonly string[]): RawMediaEntry[] | null => {
    const cursor = plusA.invoke(resolver, 'query', uri, [...cols], selection, args, sort);
    if (!cursor) return null;
    const idx = new Map<string, number>();
    for (const c of cols) idx.set(c, columnIndex(cursor, plusA, c));

    const out: RawMediaEntry[] = [];
    try {
      while (Number(plusA.invoke(cursor, 'moveToNext'))) {
        const row = extractAndroidRow(
          (name) => {
            const i = idx.get(name) ?? -1;
            return i < 0 ? undefined : cursorString(cursor, plusA, i);
          },
          (name) => {
            const i = idx.get(name) ?? -1;
            return i < 0 ? undefined : cursorLong(cursor, plusA, i);
          },
        );
        if (row) out.push(row);
      }
    } finally {
      try {
        plusA.invoke(cursor, 'close');
      } catch {
        /* ignore */
      }
    }
    return out;
  };

  // 先试调用方给的窄投影（列表页），再试全列，最后退到老系统也认的核心列。
  // 顺序有讲究：窄投影被拒时不能直接放弃 —— 那等于「列表页在某些机器上空白」。
  const candidates: readonly (readonly string[])[] = preferred
    ? [preferred, ANDROID_COLUMNS, ANDROID_COLUMNS_CORE]
    : [ANDROID_COLUMNS, ANDROID_COLUMNS_CORE];
  for (const cols of candidates) {
    try {
      const rows = attempt(cols);
      if (rows) return rows;
    } catch {
      // 老系统上 duration / relative_path / group_id 这些列不存在，直接抛，换下一组
    }
  }
  return [];
}

/**
 * 把「已经取回来的整批行」按 offset/limit 切片 —— 给不支持 SQL 分页的机器兜底。
 *
 * 单独抽出来是为了能直接测：切片边界写错（少一条、重复一条）不会报错，
 * 只会让用户在翻页时莫名少一张照片，比崩溃更难发现。
 */
export function slicePage<T>(rows: readonly T[], offset: number, limit: number): T[] {
  const skip = Math.max(0, Math.floor(offset) || 0);
  const want = Math.max(0, Math.floor(limit) || 0);
  if (!want) return [];
  return rows.slice(skip, skip + want);
}

/**
 * 这台机器的 MediaStore 认不认 sortOrder 里的 `LIMIT/OFFSET`。
 *
 * 结论来自真机：小米平板（M2105K81AC / Android 13）上把
 * `date_added DESC LIMIT 120 OFFSET 0` 当 sortOrder 传进去，provider 直接抛
 * `IllegalArgumentException`（命令行复现：`content query --sort '... LIMIT 120'`
 * 报 `Error while accessing provider:media`，去掉 LIMIT 就正常）。更麻烦的是
 * 抛出的异常在部分宿主上被吞成 `null` 游标，于是 queryAndroidRows 返回空数组 ——
 * 界面上就是「相册数出来了、条目一条都没有」，跟「相册里真的什么都没有」
 * 长得一模一样，这轮排查就卡在这个静默上。
 *
 * 所以先探一次（只取 1 行，一次进程一辈子），探不到就走「全取回来再切片」。
 * `LIMIT 1` 都读不到一行的设备，多半本来就是空库，走慢路也不会更慢。
 */
let androidSqlPaging: boolean | null = null;

function sqlPagingSupported(plusA: PlusAndroid, resolver: unknown, imagesUri: unknown): boolean {
  if (androidSqlPaging !== null) return androidSqlPaging;
  let cursor: unknown = null;
  try {
    cursor = plusA.invoke(resolver, 'query', imagesUri, ['_id'], null, null, 'date_added DESC LIMIT 1');
    androidSqlPaging = !!cursor && Number(plusA.invoke(cursor, 'moveToFirst')) === 1;
  } catch {
    androidSqlPaging = false;
  } finally {
    if (cursor) {
      try {
        plusA.invoke(cursor, 'close');
      } catch {
        /* ignore */
      }
    }
  }
  return androidSqlPaging;
}

/**
 * 首片读到全 0 —— 「长度对、内容空」这个静默故障的签名。
 *
 * 只在 offset 为 0 时判：文件中间本来就可能出现连续的 0（视频的空白帧、
 * 图片的填充区），拿它当判据会误伤；而真实媒体文件开头一个字节都不带
 * 0x00 是不可能的。真机上出过的那次，正是首片 130271 个字节全 0 却一路
 * 通过了长度、哈希、分片、合并四道校验，最后在 NAS 上落了个打不开的文件。
 */
export function isZeroFillAtStart(bytes: Uint8Array, offset: number): boolean {
  return offset === 0 && looksLikeZeroFill(bytes);
}

/** `new FileInputStream(FileDescriptor)`。newObject 收不收类名字符串各宿主不一致，两条都试 */
function newFileInputStream(pa: PlusAndroid, fd: unknown): unknown {
  try {
    return pa.newObject('java.io.FileInputStream', fd);
  } catch {
    return pa.newObject(pa.importClass('java.io.FileInputStream'), fd);
  }
}

/** `new FileInputStream(String path)`。newObject 收不收类名字符串各宿主不一致，两条都试 */
function newFileInputStreamByPath(pa: PlusAndroid, path: string): unknown {
  try {
    const byName = pa.newObject('java.io.FileInputStream', path);
    if (byName) return byName;
  } catch {
    /* 换下一种写法 */
  }
  try {
    return pa.newObject(pa.importClass('java.io.FileInputStream'), path);
  } catch {
    return null;
  }
}

/**
 * 按绝对路径读一段字节：`FileInputStream(path)` → `getChannel()` → `readChannelRange`。
 *
 * 这条路**完全绕开 ContentResolver**。见 `pathById` 的注释：真机上按 content uri
 * 打开一律得到 null，而绝对路径能正常打开。
 */
async function readViaFilePath(
  pa: PlusAndroid,
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array | null> {
  let fis: unknown = null;
  try {
    fis = newFileInputStreamByPath(pa, path);
    if (!fis) return null;
    const channel = pa.invoke(fis, 'getChannel');
    if (!channel) return null;
    const got = await decodeChannelRange(pa, channel, offset, length, javaBytesToUint8Async);
    return got && !isZeroFillAtStart(got, offset) ? got : null;
  } catch {
    return null;
  } finally {
    try {
      if (fis) pa.invoke(fis, 'close');
    } catch {
      /* ignore */
    }
  }
}

/** `new java.io.File(path).length()`。读不出返回 0（调用方据此退到下一条路） */
function fileLengthOf(pa: PlusAndroid, path: string): number {
  try {
    let f: unknown = null;
    try {
      f = pa.newObject('java.io.File', path);
    } catch {
      f = null;
    }
    if (!f) {
      try {
        f = pa.newObject(pa.importClass('java.io.File'), path);
      } catch {
        f = null;
      }
    }
    if (!f) return 0;
    const n = Number(pa.invoke(f, 'length'));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * 整张原图当缩略图的体积上限。
 *
 * 真机实测（2026-12-12，475 张）：合计 123MB、平均 266KB、中位 184KB、最大 6.0MB，
 * 只有 10 张超过 1MB。所以「原图直接给 WebView 显示」在一屏之内是几十 MB 的量级，
 * 完全扛得住；真正要挡的只是那几张大图。
 */
const WHOLE_FILE_THUMB_LIMIT = 1536 * 1024;

/** 按扩展名猜 MIME：WebView 靠它选解码器，猜错只会退成占位图 */
function mimeOfPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic';
  return 'image/jpeg';
}

/**
 * 把原图整块读出来交给页面当缩略图用（页面用 WebView 自己的解码器画）。
 *
 * 为什么不走 `BitmapFactory`：真机上 `BitmapFactory.decodeFile(路径)` 与
 * `Uri.parse(...)` 都返回 null（同一个文件 `java.io.File.length()` 却是正常的
 * 140920），说明这个运行时里**静态方法调用**普遍取不到结果，而实例方法、
 * 构造器都是好的。既然 `FileInputStream`+`getChannel` 的按路径读字节已经验证可用，
 * 就干脆不碰位图工厂：读字节 → data URL → 交给 WebView 缩。
 *
 * 只读整块、一旦读到的长度与 `length()` 不一致就放弃 —— 截断的 JPEG 会渲染成
 * 半张糊图，比占位图更让人困惑。
 */
async function wholeFileAsThumb(pa: PlusAndroid, path: string): Promise<ThumbnailBytes | null> {
  const len = fileLengthOf(pa, path);
  if (!len || len > WHOLE_FILE_THUMB_LIMIT) return null;
  const bytes = await readViaFilePath(pa, path, 0, len);
  if (!bytes || bytes.length !== len) return null;
  return { bytes, mime: mimeOfPath(path) };
}

export interface ImagePage { rows: RawMediaEntry[]; total: number; next: number }
/** 只供首次绘制，完整页读取成功后才提交游标。12 项恰好兼容三列和四列。 */
type ImagePreview = (rows: readonly RawMediaEntry[], total: number) => void;
const PREVIEW_ROWS = 12;

/** 直接翻系统图片库。只把当前页搬过桥，保留没有 bucket_id 的图片。 */
export async function androidImagePage(
  pa: PlusAndroid, resolver: unknown, imagesUri: unknown, offset: number, limit: number,
  cancelled: () => boolean = () => false,
  onPreview?: ImagePreview,
): Promise<ImagePage> {
  let cols = ANDROID_COLUMNS_PAGE;
  const query = () => pa.invoke(resolver, 'query', imagesUri, [...cols], null, null, 'date_added DESC, _id DESC');
  let cursor: unknown;
  try { cursor = query(); } catch { /* 部分设备拒绝投影 _data */ }
  if (!cursor) {
    cols = cols.filter(c => c !== '_data');
    cursor = query();
  }
  if (!cursor) throw new Error('无法读取系统图片库，请检查照片访问权限后重试');
  try {
    const total = Number(pa.invoke(cursor, 'getCount'));
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('无法获取图片数量');
    const rows: RawMediaEntry[] = [];
    let next = Math.min(total, Math.max(0, Math.floor(offset)));
    const end = Math.min(total, next + Math.max(1, Math.floor(limit)));
    const idx = new Map(cols.map(c => [c, columnIndex(cursor, pa, c)]));
    const yieldFrame = createYielder(16);
    while (next < end && !cancelled()) {
      if (!Number(pa.invoke(cursor, 'moveToPosition', next))) throw new Error('图片库已变化，请刷新后重试');
      next++;
      const row = extractAndroidRow(
        name => idx.has(name) ? cursorString(cursor, pa, idx.get(name)!) : undefined,
        name => idx.has(name) ? cursorLong(cursor, pa, idx.get(name)!) : undefined,
      );
      if (row) rows.push(row);
      if (onPreview && offset === 0 && next === PREVIEW_ROWS && next < end && !cancelled()) {
        onPreview(rows.slice(), total);
      }
      await yieldFrame.maybeYield();
    }
    return { rows, total, next };
  } finally {
    pa.invoke(cursor, 'close');
  }
}

function createAndroidBridge(): NativeMediaBridge {
  const plusA = (): PlusAndroid => {
    const a = plus?.android;
    if (!a) throw new Error('Android 运行时不可用');
    return a;
  };

  const images = 'android.permission.READ_MEDIA_IMAGES';
  const selected = 'android.permission.READ_MEDIA_VISUAL_USER_SELECTED';
  const legacy = 'android.permission.READ_EXTERNAL_STORAGE';
  let sdk = 0;
  function permissions(): string[] {
    try {
      sdk ||= Number((plusA().importClass('android.os.Build$VERSION') as { SDK_INT: number }).SDK_INT);
    } catch { /* 旧基座无法读取 SDK 时交给系统判断 */ }
    if (!sdk) return [images, selected, legacy];
    return sdk >= 34 ? [images, selected] : sdk === 33 ? [images] : [legacy];
  }
  function imageAccess(): 'full' | 'limited' | 'denied' {
    const pa = plusA();
    const activity = pa.runtimeMainActivity();
    for (const permission of permissions()) {
      try {
        const result = pa.invoke(activity, 'checkSelfPermission', permission);
        if (result === 0 || result === '0') return permission === selected ? 'limited' : 'full';
      } catch { /* 未知权限 */ }
    }
    return 'denied';
  }

  /** 懒加载的类引用。importClass 不便宜，每帧都调会明显拖慢列表滚动 */
  let refs: {
    main: unknown;
    resolver: unknown;
    imagesUri: unknown;
    uri: { parse(u: string): unknown };
  } | null = null;

  /** SQL 分页不可用时的整批行缓存（按相册），见 listAssets 里的注释 */
  let fallbackRows: { albumId: string; rows: RawMediaEntry[] } | null = null;

  function ensureRefs() {
    if (refs) return refs;
    const pa = plusA();
    const main = pa.runtimeMainActivity();
    const resolver = pa.invoke(main, 'getContentResolver');
    const MediaStore = pa.importClass('android.provider.MediaStore') as {
      Images?: { Media?: { EXTERNAL_CONTENT_URI?: unknown } };
    } | null;
    refs = {
      main,
      resolver,
      imagesUri: resolveExternalMediaUri(
        MediaStore?.Images?.Media?.EXTERNAL_CONTENT_URI,
        MEDIA_IMAGES_URI,
        (u) => pa.invoke(pa.importClass('android.net.Uri'), 'parse', u),
      ),
      uri: pa.importClass('android.net.Uri') as { parse(u: string): unknown },
    };
    return refs;
  }

  /** 打开一个相册资源的输入流，失败返回 null */
  function openAssetStream(assetId: string): unknown {
    const pa = plusA();
    const { resolver, uri: Uri } = ensureRefs();
    for (const raw of assetContentUris(assetId)) {
      try {
        const stream = pa.invoke(resolver, 'openInputStream', pa.invoke(Uri, 'parse', raw));
        if (stream) return stream;
      } catch {
        /* 这张表里没有这个 id，试下一张 */
      }
    }
    return null;
  }

  /**
   * 读一个 asset 的字节。
   *
   * 用 ContentResolver 而不是找真实路径：Android 10+ 上第三方应用拿不到
   * `DATA` 列里的路径，而相册里绝大多数资源都在那里。
   *
   * **每次读取独立开流**，不按 assetId 复用。
   *
   * 原来这里复用一条流并用 `entry.pos` 记账，为的是省掉重复的 skip。
   * 但队列对**同一个文件**是 3 路并发读不同分片（chunkConcurrency = 3），
   * `entry.pos` 会被三个协程交替改写：A 跳到 4 MB 之后，B 以为自己也在
   * 4 MB 处，于是 B 拿到的是错位的数据。它不会立刻报错 —— 长度是对的、
   * 每一片看起来都正常，只有最终合并的哈希对不上。这种 bug 从现象几乎
   * 反推不回原因，不值得为省一次 skip 去冒。
   *
   * ## 两条通路，顺序不能反
   *
   * 真机上出过一次**最危险的那种故障**：上传显示成功，NAS 上的文件大小正确、
   * 内容却是 130271 个 0x00，用任何看图软件都打不开。定位结果是「JS 侧造数组、
   * 交给 Java 往里填」这个形状在 plus.android 上不成立（详见 native-file-read.ts
   * 里 readChannelRange 的注释）—— 数据被写进了一份传参时复制出来的副本，
   * `read()` 的返回值却是真的，于是所有长度自检全部放行。
   *
   * 所以现在的顺序是：先 `openFileDescriptor` + `getChannel()`（Java 自己分配内存），
   * 拿不到才退到 InputStream（老写法，个别宿主上仍可能是唯一能走的一条）。
   * 每条都做长度校验，且**首片还要过一遍「是不是全 0」**——长度对、内容空
   * 是唯一能骗过所有下游校验的失败，必须在源头拦掉。
   */
  async function readAsset(assetId: string, offset: number, length: number): Promise<Uint8Array> {
    const pa = plusA();

    // 通路零：按 `_data` 绝对路径直读。真机上这是唯一真正走通过的一条，
    // 因为 ContentResolver 对 content uri 一律返回 null（不抛异常，最阴的一种失败）
    const knownPath = pathById.get(assetId);
    if (knownPath) {
      const viaFile = await readViaFilePath(pa, knownPath, offset, length);
      if (viaFile) return viaFile;
    }

    const viaChannel = await readAssetViaChannel(pa, assetId, offset, length);
    if (viaChannel) return viaChannel;

    const viaStream = await readAssetViaStream(pa, assetId, offset, length);
    if (viaStream) return viaStream;

    // 走到这里意味着两条原生通路都交不出可信的字节。记一条进诊断页 ——
    // 任务详情页会显示这条错误，但用户很可能只截了「我的 → 诊断」那一屏。
    const message = `无法从相册读取 ${assetId}（偏移 ${offset}，${length} 字节）：通道与流两条原生通路都没能拿到可用字节`;
    recordDiagError('相册读取', new Error(message));
    throw new Error(message);
  }

  /** 通路一：openFileDescriptor → FileInputStream → FileChannel（Java 侧分配，首选） */
  async function readAssetViaChannel(
    pa: PlusAndroid,
    assetId: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array | null> {
    const { resolver, uri: Uri } = ensureRefs();
    for (const raw of assetContentUris(assetId)) {
      let pfd: unknown = null;
      try {
        pfd = pa.invoke(resolver, 'openFileDescriptor', pa.invoke(Uri, 'parse', raw), 'r');
      } catch {
        continue; // 这张表里没有这个 id
      }
      if (!pfd) continue;
      try {
        const fis = newFileInputStream(pa, pa.invoke(pfd, 'getFileDescriptor'));
        const channel = fis ? pa.invoke(fis, 'getChannel') : null;
        if (channel) {
          try {
            const got = await decodeChannelRange(pa, channel, offset, length, javaBytesToUint8Async);
            if (got && !isZeroFillAtStart(got, offset)) return got;
          } finally {
            try {
              pa.invoke(fis, 'close');
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* 换个 uri 继续 */
      } finally {
        try {
          pa.invoke(pfd, 'close');
        } catch {
          /* ignore */
        }
      }
    }
    return null;
  }

  /** 通路二：openInputStream + InputStream（老写法，兜底） */
  async function readAssetViaStream(
    pa: PlusAndroid,
    assetId: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array | null> {
    const stream = openAssetStream(assetId);
    if (!stream) return null;
    try {
      const got = await decodeStreamRange(pa, stream, offset, length, javaBytesToUint8Async);
      return got && !isZeroFillAtStart(got, offset) ? got : null;
    } finally {
      try {
        pa.invoke(stream, 'close');
      } catch {
        /* 关不掉就交给 GC */
      }
    }
  }

  return {
    platform: 'android',
    capabilities: () => ({
      albums: true,
      assets: true,
      randomRead: true,
      directoryPicker: true,
      note: '通过 MediaStore 读取相册。Android 10 及以上无需「所有文件访问权限」。',
    }),

    imageAccess,
    async ensurePermission() {
      if (imageAccess() !== 'denied') return true;
      const pa = plusA();
      try {
        if (pa.requestPermissions) {
          await new Promise<void>((resolve, reject) => pa.requestPermissions!(permissions(), resolve, reject));
          return imageAccess() !== 'denied';
        }
        pa.invoke(pa.runtimeMainActivity(), 'requestPermissions', permissions(), 1001);
      } catch {
        /* 请求失败按未授权处理，由调用方提示用户去设置里开 */
      }
      // 旧基座没有权限回调，用户可手动刷新。
      return false;
    },

    async listImagePage(offset, limit, cancelled, onPreview) {
      const { resolver, imagesUri } = ensureRefs();
      return androidImagePage(plusA(), resolver, imagesUri, offset, limit, cancelled, onPreview);
    },

    async listAlbums() {
      const pa = plusA();
      const { resolver, imagesUri } = ensureRefs();
      const cols = ['bucket_id', 'bucket_display_name', '_id'];
      const cursor = pa.invoke(resolver, 'query', imagesUri, cols, null, null, 'bucket_display_name ASC');
      if (!cursor) return [];

      const buckets = new Map<string, NativeAlbum>();
      const idxId = columnIndex(cursor, pa, 'bucket_id');
      const idxName = columnIndex(cursor, pa, 'bucket_display_name');
      const yieldFrame = createYielder(16);
      try {
        while (Number(pa.invoke(cursor, 'moveToNext'))) {
          const id = cursorString(cursor, pa, idxId) ?? String(cursorLong(cursor, pa, idxId) ?? '');
          const name = cursorString(cursor, pa, idxName) ?? '未命名相册';
          const key = id || name;
          const cur = buckets.get(key);
          if (cur) cur.count += 1;
          else buckets.set(key, { id: key, name, count: 1 });
          await yieldFrame.maybeYield();
        }
      } finally {
        try {
          pa.invoke(cursor, 'close');
        } catch {
          /* ignore */
        }
      }
      return [...buckets.values()].sort((a, b) => b.count - a.count);
    },

    async listAssets(albumId, offset, limit) {
      const pa = plusA();
      const { resolver, imagesUri } = ensureRefs();
      const selection = 'bucket_id = ?';
      const args = [albumId];
      const want = Math.max(1, limit);
      const skip = Math.max(0, offset);
      // 分页下推到 SQL：LIMIT/OFFSET 写在 sortOrder 里，避免把几万行拉进 JS。
      // 但**不是每台机器都认**——见 sqlPagingSupported 的注释。
      if (sqlPagingSupported(pa, resolver, imagesUri)) {
        const sort = `date_added DESC LIMIT ${want} OFFSET ${skip}`;
        return queryAndroidRows(pa, resolver, imagesUri, selection, args, sort, ANDROID_COLUMNS_PAGE);
      }
      // 兜底路径按相册缓存整批行：不分页的话，一个 2 万张的相册每翻一页都要
      // 重读 2 万行（扫描时 pageSize=500 → 40 次全表读），慢到用户以为卡死。
      // 缓存只在 offset 回到 0（重新扫描）或换相册时失效。
      if (!fallbackRows || fallbackRows.albumId !== albumId || skip === 0 || skip >= fallbackRows.rows.length) {
        fallbackRows = {
          albumId,
          rows: queryAndroidRows(pa, resolver, imagesUri, selection, args, 'date_added DESC', ANDROID_COLUMNS_PAGE),
        };
      }
      return slicePage(fallbackRows.rows, skip, want);
    },

    /**
     * 用文件名反查一条资源 —— 「系统只给了临时副本」时的找回路径。
     *
     * 先按 `_display_name + _size` 查（两个一起用，才不会在一堆同名
     * `IMG_0001.jpg` 里认错张）；查不到再放宽到只按名字，且**只认唯一命中**：
     * 出现两条同名时宁可放弃回查，也不能赌一张 —— 赌错的后果是把用户的
     * A 照片当成 B 传上去，而且看不出来。
     *
     * 这里的「只取 4 条」在 JS 里切，不再往 sortOrder 里塞 `LIMIT 4`：
     * 本机（小米 M2105K81AC / Android 13）的 MediaProvider 直接拒掉带 LIMIT
     * 的 sortOrder，整条查询抛错，回查永远返回 0 条。
     */
    async findByName(name, size) {
      const pa = plusA();
      const { resolver, imagesUri } = ensureRefs();
      const exact = size && size > 0;
      const selection = exact ? '_display_name = ? AND _size = ?' : '_display_name = ?';
      const args = exact ? [name, size] : [name];
      const rows = queryAndroidRows(pa, resolver, imagesUri, selection, args, 'date_added DESC').slice(0, 4);
      if (rows.length === 1) return rows[0];
      if (rows.length > 1 && exact) return rows[0]; // 名字与大小都对上了，取最新的一条
      return null;
    },

    async assetSize(assetId) {
      const pa = plusA();
      const { resolver, uri: Uri } = ensureRefs();

      // 先问文件系统：`_data` 路径 + File.length() 是最直接、也最不可能被
      // provider 参数匹配问题坑掉的一条（真机上 MediaStore 查询这条路拿不到长度）
      const knownPath = pathById.get(assetId);
      if (knownPath) {
        const byFile = fileLengthOf(pa, knownPath);
        if (byFile > 0) return byFile;
      }
      // 挨张表查真实大小。
      //
      // 这里原来只查 images 表。视频、音频于是拿到 0，而 createMediaSource.stat
      // 把 0 当成「源已消失」（那个判断本身没错：资源真被删时系统确实返回 0），
      // 结果就是相册里明明还在的视频，上传时被报成「源文件已不存在」。
      //
      // 查询形式刻意与「列相册」那条**同一条通路**（selection 带 `?` + 非空 args
      // + 非空 sortOrder）：那条在真机上已经证明能跑通，而原来这套单独写的
      // `query(uri, ['_size'], null, null, null)` 恒返回 0 —— 三个 null 参数会让
      // plus.android 匹配不到重载、异常被吞成空 cursor，症状是每张照片都被判成
      // 「源文件已不存在」。
      for (const raw of assetContentUris(assetId)) {
        const rows = queryAndroidRows(
          pa,
          resolver,
          pa.invoke(Uri, 'parse', raw),
          '_id = ?',
          [assetId],
          '_id ASC',
        );
        const size = rows[0]?.size ?? 0;
        if (size > 0) return size;
      }
      recordDiagError(
        '相册大小',
        new Error(`MediaStore 里找不到 ${assetId} 的大小（images/video/file/audio 四张表都查过了）`),
      );
      return 0;
    },

    readAsset,

    async getThumbnailUrl(assetId, maxPx, revision) {
      return localThumbnail(pathById.get(assetId) || '', `${assetId}-${revision}`, maxPx);
    },

    async getThumbnail(assetId, maxPx, isVideo) {
      const pa = plusA();
      const { resolver, uri } = ensureRefs();
      return androidThumbnail(
        pa,
        resolver,
        (u) => pa.invoke(uri, 'parse', u),
        assetId,
        maxPx,
        isVideo,
        pathById.get(assetId),
        (p) => wholeFileAsThumb(pa, p),
      );
    },

    release() {
      refs = null;
      fallbackRows = null;
      pathById.clear();
    },
  };
}

// ———————————————————————————— iOS · PHPhotoLibrary ————————————————————————————

function createIosBridge(): NativeMediaBridge {
  const plusI = (): PlusIos => {
    const i = plus?.ios;
    if (!i) throw new Error('iOS 运行时不可用');
    return i;
  };

  /**
   * iOS 上拿到 PHAsset 的字节，唯一可靠的路径是 `PHAssetResourceManager`，
   * 它要求一个 completion block。plus.ios 用 `implements` 声明协议、
   * 再用 `plus.ios.invoke(obj, 'performSelector:withObject:')` 回调，
   * 这段代码只能在真机上验证。
   *
   * 因此这里的策略是：**先把资源导出到 App 沙盒里的临时文件，再走普通文件读取**。
   * 代价是每个文件多一次拷贝（上传完即删），收益是读字节这条链路
   * 回到了 plus.io 这条已经被验证过的路径上。
   */
  const tempPaths = new Map<string, string>();
  const handles = new Map<string, unknown>();

  return {
    platform: 'ios',
    capabilities: () => ({
      albums: true,
      assets: true,
      randomRead: false,
      directoryPicker: true,
      note: '通过 PhotoKit 枚举相册。读字节需要先把资源导出到 App 沙盒（临时占用与文件等大的空间）。',
    }),

    async ensurePermission() {
      const pi = plusI();
      try {
        const lib = pi.importClass('PHPhotoLibrary') as { authorizationStatus(): number; requestAuthorization(a: (s: number) => void): void };
        // 3 = PHAuthorizationStatusAuthorized，4 = Limited（iOS 14+ 有限相册，也能用）
        const st = Number(lib.authorizationStatus());
        if (st === 3 || st === 4) return true;
        lib.requestAuthorization(() => {});
      } catch {
        return false;
      }
      return false;
    },

    async listAlbums() {
      const pi = plusI();
      const PHAssetCollection = pi.importClass('PHAssetCollection') as {
        fetchAssetCollectionsWithTypeSubtypeOptions(type: number, subtype: number, options: unknown): {
          count: number;
          objectAtIndex(i: number): unknown;
        };
      };
      // 2 = PHAssetCollectionTypeAlbum（用户相册），1 = PHAssetCollectionTypeSmartAlbum
      const result = PHAssetCollection.fetchAssetCollectionsWithTypeSubtypeOptions(2, 2, null);
      const out: NativeAlbum[] = [];
      for (let i = 0; i < Number(result.count); i += 1) {
        const c = result.objectAtIndex(i);
        handles.set(`album:${i}`, c);
        const title = String(pi.invoke(c, 'localizedTitle') ?? '未命名相册');
        const id = String(pi.invoke(c, 'localIdentifier') ?? `album-${i}`);
        handles.set(id, c);
        out.push({ id, name: title, count: 0 });
      }
      return out;
    },

    async listAssets(albumId, offset, limit) {
      const pi = plusI();
      const PHAsset = pi.importClass('PHAsset') as {
        fetchAssetsInAssetCollectionOptions(col: unknown, opts: unknown): {
          count: number;
          objectAtIndex(i: number): unknown;
        };
        fetchAssetsWithOptions(opts: unknown): { count: number; objectAtIndex(i: number): unknown };
      };
      const PHFetchOptions = pi.importClass('PHFetchOptions') as { new (): unknown };

      const opts = new PHFetchOptions();
      pi.invoke(opts, 'setSortDescriptors', [
        pi.invoke(pi.importClass('NSSortDescriptor'), 'sortDescriptorWithKey:ascending:', 'creationDate', false),
      ]);
      // PhotoKit 不支持 SQL 式分页，只能整体取回再切片。
      // 对个人相册（几万条）这个数组在内存里是可以接受的，
      // 真正的内存压力来自缩略图，而这里只拿元数据。
      const collection = handles.get(albumId);
      const result = collection
        ? PHAsset.fetchAssetsInAssetCollectionOptions(collection, opts)
        : PHAsset.fetchAssetsWithOptions(opts);

      const total = Number(result.count);
      const from = Math.max(0, offset);
      const to = Math.min(total, from + Math.max(1, limit));
      const out: RawMediaEntry[] = [];

      for (let i = from; i < to; i += 1) {
        const a = result.objectAtIndex(i);
        const id = String(pi.invoke(a, 'localIdentifier') ?? `asset-${i}`);
        const creation = pi.invoke(a, 'creationDate');
        const modification = pi.invoke(a, 'modificationDate');
        // NSDate → JS 毫秒：timeIntervalSince1970 * 1000
        const takenAt = creation ? Number(pi.invoke(creation, 'timeIntervalSince1970')) * 1000 : 0;
        const mtime = modification ? Number(pi.invoke(modification, 'timeIntervalSince1970')) * 1000 : takenAt;
        const mediaType = Number(pi.invoke(a, 'mediaType') ?? 1);
        const subtypes = Number(pi.invoke(a, 'mediaSubtypes') ?? 0);
        const resources = Number(pi.invoke(a, 'pixelWidth') ?? 0);
        const pixelHeight = Number(pi.invoke(a, 'pixelHeight') ?? 0);
        const duration = Number(pi.invoke(a, 'duration') ?? 0);
        const burst = pi.invoke(a, 'burstIdentifier');

        handles.set(id, a);
        out.push({
          id,
          // PHAsset 没有「文件名」，真正的文件名在 PHAssetResource 上，
          // 要再取一次。这里留空，由 mediascan 合成一个带时间戳的稳定名字。
          name: undefined,
          size: 0, // 需要 PHAssetResource，见 assetSize
          mtime,
          takenAt,
          album: '相机胶卷',
          isVideo: mediaType === 2,
          durationMs: mediaType === 2 ? Math.round(duration * 1000) : undefined,
          width: resources || undefined,
          height: pixelHeight || undefined,
          // 1 = PHAssetMediaSubtypePhotoLive
          isLivePhoto: (subtypes & 1) !== 0,
          burstId: burst ? String(burst) : undefined,
        });
      }
      return out;
    },

    async readAsset(assetId, offset, length) {
      const path = tempPaths.get(assetId);
      if (!path) {
        throw new Error(
          'iOS 相册读字节链路尚未打通：这个资源还没有导出到本机。' +
            '当前版本 iOS 不支持直接备份整个相册，请改用「选择并立即备份」。',
        );
      }
      const pi = plusI();
      const NSFileHandle = pi.importClass('NSFileHandle') as {
        fileHandleForReadingAtPath(p: string): unknown;
      };
      const fh = NSFileHandle.fileHandleForReadingAtPath(path);
      try {
        pi.invoke(fh, 'seekToFileOffset', offset);
        const data = pi.invoke(fh, 'readDataOfLength', length);
        const byteLen = Number(pi.invoke(data, 'length'));
        if (byteLen !== length) throw new Error(`读取 ${path} 失败：期望 ${length}，实得 ${byteLen}`);
        return iosDataToUint8(pi, data, length);
      } finally {
        try {
          pi.invoke(fh, 'closeFile');
        } catch {
          /* ignore */
        }
      }
    },

    async assetSize(assetId) {
      const pi = plusI();
      // kCFURLFileSizeKey 要拿真实文件才准，所以先确保已导出
      const path = tempPaths.get(assetId);
      if (path) {
        return new Promise<number>((resolve) => {
          plus?.io.resolveLocalFileSystemURL(
            path,
            (entry) => {
              (entry as { getMetadata(ok: (m: { size?: number }) => void, fail: (e: unknown) => void): void })
                .getMetadata((m) => resolve(m.size ?? 0), () => resolve(0));
            },
            () => resolve(0),
          );
        });
      }
      // 未导出时用 PHAssetResource 的元数据估算
      const a = handles.get(assetId);
      if (!a) return 0;
      const PHAssetResource = pi.importClass('PHAssetResource') as {
        assetResourcesForAsset(a: unknown): { count: number; objectAtIndex(i: number): unknown };
      };
      const res = PHAssetResource.assetResourcesForAsset(a);
      if (!Number(res.count)) return 0;
      const r0 = res.objectAtIndex(0);
      const v = pi.invoke(r0, 'valueForKey', 'fileSize');
      return v === null || v === undefined ? 0 : Number(v);
    },

    /**
     * iOS 上暂时不支持按名字反查。
     *
     * 不是偷懒：PhotoKit 里按文件名查要走 `PHAsset fetchAssetsWithOptions` +
     * 一个用**谓词字符串**构造的 NSPredicate，而 `plus.ios` 这条桥上
     * 「构造带参数的谓词」没有可靠的写法（`predicateWithFormat:` 的变参
     * 被翻译成什么完全取决于运行时）。赌错的代价是拿回一批**不相干的资源**
     * 并当成用户选的那张传上去 —— 比「不回查」严重得多。
     *
     * 所以这里明确返回 null：调用方退回系统给的临时副本，
     * 名字照原名、扩展名照原格式，只是拿不到拍摄日期（改用当天）。
     */
    async findByName() {
      return null;
    },

    /**
     * iOS 缩略图暂不实现，返回 null 由 UI 用占位图兜底。
     *
     * 不是偷懒：PHImageManager.requestImageForAsset 是 completion block 异步，
     * 而 plus.ios 对「带参数 + 回调 block」的调用没有可靠写法（与 findByName
     * 里 NSPredicate 的困境同源）。赌错的代价是拿回错图当缩略图显示 ——
     * 比「没有缩略图」更糟。等 iOS 的字节读取链路（materialize）补齐后再一起做。
     */
    async getThumbnail() {
      return null;
    },

    release() {
      const pi = plus?.ios;
      for (const obj of handles.values()) {
        try {
          pi?.deleteObject?.(obj);
        } catch {
          /* ignore */
        }
      }
      handles.clear();
      tempPaths.clear();
    },
  };
}

/** 选一个可用的桥。都不是则返回一个「明确说自己不可用」的桥 */
export function selectMediaBridge(): NativeMediaBridge {
  if (isAndroid()) return createAndroidBridge();
  if (isIos()) return createIosBridge();
  return unsupportedBridge(
    '「扫描相册」需要系统级的相册访问：Android 走 MediaStore，iOS 走 PhotoKit。' +
      '网页版没有这个能力，只能用「选择并立即备份」。',
  );
}

// ———————————————————————————— 扫描器（可单测）————————————————————————————

export interface ScanProgress {
  phase: 'albums' | 'assets' | 'finalize';
  /** 已扫描条数 */
  scanned: number;
  /** 已知总数。未知时为 0 —— UI 该显示不确定进度条而不是 0% */
  total: number;
}

export interface ScanOptions {
  /** 只扫这些相册。空表示全部 */
  albumIds?: readonly string[];
  /** 单个相册最多扫多少条。防止用户误开一个十年前的相册把内存打满 */
  perAlbumLimit?: number;
  /** 分页大小 */
  pageSize?: number;
  filter?: ScanFilter;
  onProgress?: (p: ScanProgress) => void;
  signal?: { aborted: boolean };
}

export interface ScanResult {
  entries: MediaEntry[];
  /** 连同 Live Photo 伴生一起（有的静帧会带出一个 mov） */
  withCompanions: MediaEntry[];
  bursts: BurstGroup[];
  albums: NativeAlbum[];
  skipped: number;
}

/**
 * 扫描器：桥之上的全部业务规则。
 *
 * 三个刻意的行为：
 *  ① **分批 yield**。每页之间让出事件循环，否则扫一个几万张的相册会把 UI 冻住
 *     十几秒，用户以为 App 卡死了。
 *  ② **可取消**。用户点返回时立刻停，已扫的部分保留（下次从账本接着走）。
 *  ③ **按拍摄时间倒序、先扫最近的**。用户最想先备份的永远是最近的，
 *     而扫描中途被取消时，先扫的部分就是他最需要的部分。
 */
export class MediaScanner {
  private readonly bridge: NativeMediaBridge;
  private readonly options: ScanOptions;

  constructor(bridge: NativeMediaBridge, options: ScanOptions = {}) {
    this.bridge = bridge;
    this.options = options;
  }

  async scan(): Promise<ScanResult> {
    const filter = this.options.filter ?? DEFAULT_SCAN_FILTER;
    const pageSize = this.options.pageSize ?? 500;
    const limit = this.options.perAlbumLimit ?? 20000;

    let albums = await this.bridge.listAlbums();
    if (this.options.albumIds?.length) {
      const want = new Set(this.options.albumIds);
      albums = albums.filter((a) => want.has(a.id));
    }
    // 张数多的相册排前面：用户最可能想备份的是「相机胶卷」而不是某个只有三张的相册
    albums.sort((a, b) => b.count - a.count);
    this.options.onProgress?.({ phase: 'albums', scanned: albums.length, total: albums.length });

    const raw: RawMediaEntry[] = [];
    let skipped = 0;

    for (const album of albums) {
      let offset = 0;
      let got = 0;
      for (;;) {
        if (this.options.signal?.aborted) break;
        const page = await this.bridge.listAssets(album.id, offset, pageSize);
        if (!page.length) break;

        for (const r of page) {
          // 过滤要在**枚举阶段**做，不能等排完序再滤 ——
          // 用户要是把 20 万张缩略图都读进来再筛掉，内存已经爆了
          const decision = shouldSkip(
            `${album.name}/${r.name ?? r.id}`,
            r.name ?? '',
            r.size ?? 0,
            filter,
          );
          if (decision.skip) {
            skipped += 1;
            continue;
          }
          raw.push({ ...r, album: r.album || album.name });
        }

        got += page.length;
        offset += page.length;
        this.options.onProgress?.({ phase: 'assets', scanned: raw.length, total: 0 });
        // 让出事件循环。少了这一行，几万条的相册会把 UI 冻住
        await Promise.resolve();
        if (page.length < pageSize || got >= limit) break;
      }
      if (this.options.signal?.aborted) break;
    }

    this.options.onProgress?.({ phase: 'finalize', scanned: raw.length, total: raw.length });

    const entries = normalizeMedia(raw);
    const withCompanions = pairLivePhotos(entries);
    const bursts = groupBursts(withCompanions);

    return { entries, withCompanions, bursts, albums, skipped };
  }
}

/** 把扫描结果转成待上传的 SourceFile 形状所需的字段（只取需要的，避免依赖 core） */
export function toUploadCandidate(e: MediaEntry): {
  key: string;
  name: string;
  size: number;
  mtime: number;
  albumName: string;
  takenAt: number;
} {
  return {
    key: mediaKeyOf(e.id),
    name: e.name,
    size: e.size,
    mtime: e.mtime,
    albumName: e.album,
    takenAt: e.takenAt,
  };
}

/** MediaEntry → 传输内核要的 SourceFile。相册扫描与临时副本回查两条路共用 */
export function mediaSourceFileOf(e: MediaEntry): SourceFile {
  const c = toUploadCandidate(e);
  return { key: c.key, name: c.name, size: c.size, mtime: c.mtime, albumName: c.albumName, takenAt: c.takenAt };
}

/**
 * 拿系统临时副本的名字，回相册索引里找回真身。
 *
 * 这条路径存在的唯一理由：App 端 `chooseImage` 给的是**副本**，而副本上的
 * 三样东西全不可信 —— 名字（前面被打了一个复制时间戳）、大小（可能是压缩过的）、
 * 时间（复制那一刻）。真身全在索引里：`_display_name` / `_size` / `datetaken` /
 * `mime_type`。找回来之后连 `key` 都换成 `media:<id>`，于是字节也走原生直读、
 * 不再经那份可能被压缩过的副本。
 *
 * **回查失败必须是静默的**：这条路上任何异常都不该让用户传不出去东西。
 * 宁可退回临时副本（名字难看、日期不准），也不能因为「查不到」而报错。
 */
export async function lookupLibraryAsset(
  bridge: NativeMediaBridge,
  rawName: string,
  size?: number,
): Promise<MediaEntry | null> {
  const name = restoreOriginalName(rawName);
  if (!name) return null;
  try {
    const row = await bridge.findByName(name, size);
    if (!row) return null;
    const [entry] = normalizeMedia([row]);
    return entry ?? null;
  } catch {
    return null;
  }
}

// ———————————————————————————— 接进传输内核 ————————————————————————————

/**
 * key 前缀。
 *
 * 用前缀而不是别的方式区分来源，是因为 `SourceFile.key` 是**要落盘进账本**的
 * 唯一标识：它必须在 App 重启之后依然能判断出「这个 key 该找哪个来源要字节」。
 * 前缀是最便宜、也最看得懂的做法。
 */
export const MEDIA_KEY_PREFIX = 'media:';

export function mediaKeyOf(assetId: string): string {
  return `${MEDIA_KEY_PREFIX}${assetId}`;
}

export function isMediaKey(key: string): boolean {
  return key.startsWith(MEDIA_KEY_PREFIX);
}

/**
 * 把相册桥接成 SourceAdapter。
 *
 * 接上之后，上传内核（分片、断点续传、秒传、并发重试）**一行都不用改** ——
 * 它只认 `readRange`/`stat`，不关心字节是从 blob、沙盒文件还是 MediaStore 来的。
 * 这正是当初把内核写成依赖注入的直接回报。
 */
export function createMediaSource(bridge: NativeMediaBridge): SourceAdapter {
  const android = bridge.platform === 'android';
  // 只拆原始媒体字节。上传分片、加密帧和断点位图仍按各自原来的边界处理。
  const maxRead = 128 * 1024;
  const beforeRead = android ? createYielder(16) : null;
  return {
    name: `media:${bridge.platform}`,
    async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      if (!isMediaKey(file.key)) throw new Error(`不是相册来源的 key：${file.key}`);
      const assetId = file.key.slice(MEDIA_KEY_PREFIX.length);
      const read = async (start: number, length: number): Promise<Uint8Array> => {
        const got = await bridge.readAsset(assetId, start, length);
        if (got.length !== length) {
          throw new Error(`从相册读取字节数不符：${file.name} 期望 ${length}（偏移 ${start}），实得 ${got.length}`);
        }
        return got;
      };
      if (beforeRead) await beforeRead.maybeYield();
      if (!android || range.length <= maxRead) return read(range.start, range.length);
      const result = new Uint8Array(range.length);
      const betweenReads = createYielder(16);
      for (let at = 0; at < range.length; at += maxRead) {
        if (at) await betweenReads.maybeYield();
        const piece = await read(range.start + at, Math.min(maxRead, range.length - at));
        result.set(piece, at);
      }
      return result;
    },
    async stat(file: SourceFile): Promise<SourceStat | null> {
      if (!isMediaKey(file.key)) return null;
      // 让入队提示和点击事件先得到处理，再同步访问 Android 文件系统。
      if (beforeRead) await beforeRead.maybeYield();
      const assetId = file.key.slice(MEDIA_KEY_PREFIX.length);
      const size = await bridge.assetSize(assetId);
      // 资源被删掉时系统返回 0。报 null 让内核走「源已消失」的分支，
      // 而不是拿着 0 字节去传一个空文件
      if (!size) return null;
      return { size, mtime: file.mtime };
    },
  };
}
