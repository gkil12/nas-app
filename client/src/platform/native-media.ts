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

/** `content://media/external/images/media` 鈥斺€?MediaStore 鐨勫浘鐗囬泦鍚堬紝API 1 鑷充粖娌″彉杩?*/
export const MEDIA_IMAGES_URI = 'content://media/external/images/media';

/**
 * 瑙ｆ瀽銆屽浘鐗囬泦鍚堛€嶇殑 uri銆? *
 * 姝ｅ父璺緞鏄?`MediaStore.Images.Media.EXTERNAL_CONTENT_URI`锛屼絾瀹冩槸涓€鏉?*涓夌骇
 * 灞炴€ч摼**锛岃€屼笖涓棿涓ゆ鏄?*宓屽绫?*锛圛mages / Video 閮芥槸 MediaStore 鐨勫唴閮ㄧ被锛夈€? * plus.android 鍚勮繍琛屾椂瀵广€屽祵濂楃被鑳戒笉鑳藉綋灞炴€у彇銆嶅苟涓嶄竴鑷达紝鍙栦笉鍒板氨鏄?undefined銆? *
 * 鍙栦笉鍒版椂涓嶈鐚溿€佷篃涓嶈璁?undefined 娴佽繘 `resolver.query()` 鈥斺€?閭ｄ細鎶涗竴涓? * 鐪嬩笉鎳傜殑鍘熺敓寮傚父锛屾垨鑰呮洿绯燂細杩斿洖涓€涓┖ Cursor銆傜棁鐘舵槸**鐩稿唽鍒楄〃姘歌繙鏄┖鐨?*锛? * 鑰岀晫闈笂鍙細璇淬€屾病鎵惧埌鐓х墖銆嶏紝鐢ㄦ埛浼氬幓鎬€鐤戣嚜宸辩殑鐩稿唽閲屾槸涓嶆槸鐪熺殑娌′笢瑗裤€? *
 * 鎵€浠ラ€€鍒板瓧闈㈤噺 URI銆傝繖涓€间粠 API 1 璧峰氨娌″彉杩囷紝鍏滃簳娌℃湁浠讳綍椋庨櫓銆? */
export function resolveExternalMediaUri(
  nested: unknown,
  literal: string,
  parse: (uri: string) => unknown,
): unknown {
  if (nested !== undefined && nested !== null) return nested;
  return parse(literal);
}

/**
 * 涓€涓祫婧愬彲鑳借惤鍦ㄥ摢鍑犲紶 MediaStore 琛ㄩ噷銆? *
 * 鍚屼竴涓?`_id` 鍦ㄦ暣涓?MediaStore 閲屾槸鍏ㄥ眬涓€鑷寸殑锛屼絾**鎵撳紑娴佸繀椤荤敤璧勬簮
 * 鎵€灞為偅寮犺〃鐨?content uri**锛氭嬁 images 鐨?uri 鍘诲紑涓€涓棰戜細澶辫触銆? * 鑰?`file`锛堢粺涓€瑙嗗浘锛夎〃骞堕潪鎵€鏈夎澶囬兘娉ㄥ唽锛屾墍浠ヨ鎸夐『搴忚瘯銆? *
 * 绾嚱鏁帮紝鍗曟祴鐩存帴閽変綇椤哄簭 鈥斺€?灏戝啓涓€鏉★紝閭ｇ被璧勬簮灏辨暣鎵逛紶涓嶄簡銆? */
/**
 * `_id 鈫?缁濆璺緞`銆傚垪鐩綍鏃堕『鎵嬭涓嬶紝璇诲瓧鑺?/ 鍑虹缉鐣ュ浘 / 閲忓ぇ灏忔椂鐩存帴鐢ㄣ€? *
 * 涓轰粈涔堣杩欏紶琛細鐪熸満涓?`openInputStream`/`openFileDescriptor` 瀵? * `content://media/external/...` 涓€寰嬭繑鍥?null锛堜笉鎶涘紓甯革級锛岃€屽悓涓€寮犲浘鐨? * `_data` 璺緞鍙互姝ｅ父鎵撳紑銆傛墍浠ャ€屾寜 id 璧?ContentResolver銆嶈繖鏉¤矾鍦ㄨ繖鍙? * MIUI 涓婃牴鏈笉閫氾紝蹇呴』鏈変竴鏉℃寜璺緞璧扮殑璺厹浣忋€? */
const pathById = new Map<string, string>();

/** 璋冭瘯鐢細鏌愭潯璧勪骇璁颁笅鏉ョ殑缁濆璺緞锛堣嚜妫€椤佃瀹冿級 */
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
 * 涓€琛?Cursor 鈫?RawMediaEntry銆? * 瀵煎嚭鎴愮嫭绔嬪嚱鏁版槸涓轰簡鑳藉湪娴嬭瘯閲岀洿鎺ュ杺涓€涓€屽亣 cursor銆嶁€斺€? * 杩欎竴灞傛渶瀹规槗閿欑殑鏄?Android 鐨?*鏃堕棿鍗曚綅**鍜?*鍒楀悕**锛? * date_added / date_modified 鏄?*绉?*锛宍datetaken` 鏄?*姣**锛堜笖鐪熷悕娌℃湁涓嬪垝绾匡紝
 * 鍐欐垚 `date_taken` 浼氳 MediaProvider 鎶?`Invalid column date_taken`锛夈€? * 娣风敤浼氳鏁翠釜鐩稿唽鐨勬椂闂磋酱鍋忓埌 1970 骞达紝鑰屽畠涓嶄細鎶ヤ换浣曢敊銆? */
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

  // 浼樺厛鎷嶆憚鏃堕棿锛涙病鏈夊氨閫€鍒?date_added锛堢 鈫?姣锛
          const mtime = modifiedSec ? modifiedSec * 1000 : addedSec ? addedSec * 1000 : 0;
  const takenAt = takenRaw && takenRaw > 0 ? takenRaw : mtime;

  const relPath = getString('relative_path') ?? '';
  const bucket = getString('bucket_display_name');

  return {
    id,
    dataPath,
    name: getString('_display_name'),
    // 鍒楀悕鏄?`_size` 鑰屼笉鏄?`size`銆傚啓閿欑殑璇?getLong 鍙細鎷垮埌 undefined 鈫?0锛?    // 鐣岄潰涓娿€屽ぇ灏忋€嶉偅涓€鏍忔案杩滄槸 0锛岃€屼笂浼犳湰韬蛋鐨勬槸 assetSize()锛岀湅涓嶅嚭寮傚父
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
 * 杩欏彴鏈哄櫒鐨?MediaStore 璁や笉璁?sortOrder 閲岀殑 `LIMIT/OFFSET`銆? *
 * 缁撹鏉ヨ嚜鐪熸満锛欰ndroid 骞虫澘锛圓ndroid 13锛変笂鎶? * `date_added DESC LIMIT 120 OFFSET 0` 褰?sortOrder 浼犺繘鍘伙紝provider 鐩存帴鎶? * `IllegalArgumentException`锛堝懡浠よ澶嶇幇锛歚content query --sort '... LIMIT 120'`
 * 鎶?`Error while accessing provider:media`锛屽幓鎺?LIMIT 灏辨甯革級銆傛洿楹荤儲鐨勬槸
 * 鎶涘嚭鐨勫紓甯稿湪閮ㄥ垎瀹夸富涓婅鍚炴垚 `null` 娓告爣锛屼簬鏄?queryAndroidRows 杩斿洖绌烘暟缁?鈥斺€? * 鐣岄潰涓婂氨鏄€岀浉鍐屾暟鍑烘潵浜嗐€佹潯鐩竴鏉￠兘娌℃湁銆嶏紝璺熴€岀浉鍐岄噷鐪熺殑浠€涔堥兘娌℃湁銆? * 闀垮緱涓€妯′竴鏍凤紝杩欒疆鎺掓煡灏卞崱鍦ㄨ繖涓潤榛樹笂銆? *
 * 鎵€浠ュ厛鎺竴娆★紙鍙彇 1 琛岋紝涓€娆¤繘绋嬩竴杈堝瓙锛夛紝鎺笉鍒板氨璧般€屽叏鍙栧洖鏉ュ啀鍒囩墖銆嶃€? * `LIMIT 1` 閮借涓嶅埌涓€琛岀殑璁惧锛屽鍗婃湰鏉ュ氨鏄┖搴擄紝璧版參璺篃涓嶄細鏇存參銆? */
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
 * 棣栫墖璇诲埌鍏?0 鈥斺€?銆岄暱搴﹀銆佸唴瀹圭┖銆嶈繖涓潤榛樻晠闅滅殑绛惧悕銆? *
 * 鍙湪 offset 涓?0 鏃跺垽锛氭枃浠朵腑闂存湰鏉ュ氨鍙兘鍑虹幇杩炵画鐨?0锛堣棰戠殑绌虹櫧甯с€? * 鍥剧墖鐨勫～鍏呭尯锛夛紝鎷垮畠褰撳垽鎹細璇激锛涜€岀湡瀹炲獟浣撴枃浠跺紑澶翠竴涓瓧鑺傞兘涓嶅甫
 * 0x00 鏄笉鍙兘鐨勩€傜湡鏈轰笂鍑鸿繃鐨勯偅娆★紝姝ｆ槸棣栫墖 130271 涓瓧鑺傚叏 0 鍗翠竴璺? * 閫氳繃浜嗛暱搴︺€佸搱甯屻€佸垎鐗囥€佸悎骞跺洓閬撴牎楠岋紝鏈€鍚庡湪 NAS 涓婅惤浜嗕釜鎵撲笉寮€鐨勬枃浠躲€? */
export function isZeroFillAtStart(bytes: Uint8Array, offset: number): boolean {
  return offset === 0 && looksLikeZeroFill(bytes);
}

/** `new FileInputStream(FileDescriptor)`銆俷ewObject 鏀朵笉鏀剁被鍚嶅瓧绗︿覆鍚勫涓讳笉涓€鑷达紝涓ゆ潯閮借瘯 */
function newFileInputStream(pa: PlusAndroid, fd: unknown): unknown {
  try {
    return pa.newObject('java.io.FileInputStream', fd);
  } catch {
    return pa.newObject(pa.importClass('java.io.FileInputStream'), fd);
  }
}

/** `new FileInputStream(String path)`銆俷ewObject 鏀朵笉鏀剁被鍚嶅瓧绗︿覆鍚勫涓讳笉涓€鑷达紝涓ゆ潯閮借瘯 */
function newFileInputStreamByPath(pa: PlusAndroid, path: string): unknown {
  try {
    const byName = pa.newObject('java.io.FileInputStream', path);
    if (byName) return byName;
  } catch {
    /* 鎹笅涓€绉嶅啓娉?*/
  }
  try {
    return pa.newObject(pa.importClass('java.io.FileInputStream'), path);
  } catch {
    return null;
  }
}

/**
 * 鎸夌粷瀵硅矾寰勮涓€娈靛瓧鑺傦細`FileInputStream(path)` 鈫?`getChannel()` 鈫?`readChannelRange`銆? *
 * 杩欐潯璺?*瀹屽叏缁曞紑 ContentResolver**銆傝 `pathById` 鐨勬敞閲婏細鐪熸満涓婃寜 content uri
 * 鎵撳紑涓€寰嬪緱鍒?null锛岃€岀粷瀵硅矾寰勮兘姝ｅ父鎵撳紑銆? */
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

/** `new java.io.File(path).length()`銆傝涓嶅嚭杩斿洖 0锛堣皟鐢ㄦ柟鎹閫€鍒颁笅涓€鏉¤矾锛?*/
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
 * 鏁村紶鍘熷浘褰撶缉鐣ュ浘鐨勪綋绉笂闄愩€? *
 * 鐪熸満瀹炴祴锛?026-12-12锛?75 寮狅級锛氬悎璁?123MB銆佸钩鍧?266KB銆佷腑浣?184KB銆佹渶澶?6.0MB锛? * 鍙湁 10 寮犺秴杩?1MB銆傛墍浠ャ€屽師鍥剧洿鎺ョ粰 WebView 鏄剧ず銆嶅湪涓€灞忎箣鍐呮槸鍑犲崄 MB 鐨勯噺绾э紝
 * 瀹屽叏鎵涘緱浣忥紱鐪熸瑕佹尅鐨勫彧鏄偅鍑犲紶澶у浘銆? */
const WHOLE_FILE_THUMB_LIMIT = 1536 * 1024;

/** 鎸夋墿灞曞悕鐚?MIME锛歐ebView 闈犲畠閫夎В鐮佸櫒锛岀寽閿欏彧浼氶€€鎴愬崰浣嶅浘 */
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
 * 鎶婂師鍥炬暣鍧楄鍑烘潵浜ょ粰椤甸潰褰撶缉鐣ュ浘鐢紙椤甸潰鐢?WebView 鑷繁鐨勮В鐮佸櫒鐢伙級銆? *
 * 涓轰粈涔堜笉璧?`BitmapFactory`锛氱湡鏈轰笂 `BitmapFactory.decodeFile(璺緞)` 涓? * `Uri.parse(...)` 閮借繑鍥?null锛堝悓涓€涓枃浠?`java.io.File.length()` 鍗存槸姝ｅ父鐨? * 140920锛夛紝璇存槑杩欎釜杩愯鏃堕噷**闈欐€佹柟娉曡皟鐢?*鏅亶鍙栦笉鍒扮粨鏋滐紝鑰屽疄渚嬫柟娉曘€? * 鏋勯€犲櫒閮芥槸濂界殑銆傛棦鐒?`FileInputStream`+`getChannel` 鐨勬寜璺緞璇诲瓧鑺傚凡缁忛獙璇佸彲鐢紝
 * 灏卞共鑴嗕笉纰颁綅鍥惧伐鍘傦細璇诲瓧鑺?鈫?data URL 鈫?浜ょ粰 WebView 缂┿€? *
 * 鍙鏁村潡銆佷竴鏃﹁鍒扮殑闀垮害涓?`length()` 涓嶄竴鑷村氨鏀惧純 鈥斺€?鎴柇鐨?JPEG 浼氭覆鏌撴垚
 * 鍗婂紶绯婂浘锛屾瘮鍗犱綅鍥炬洿璁╀汉鍥版儜銆? */
async function wholeFileAsThumb(pa: PlusAndroid, path: string): Promise<ThumbnailBytes | null> {
  const len = fileLengthOf(pa, path);
  if (!len || len > WHOLE_FILE_THUMB_LIMIT) return null;
  const bytes = await readViaFilePath(pa, path, 0, len);
  if (!bytes || bytes.length !== len) return null;
  return { bytes, mime: mimeOfPath(path) };
}

export interface ImagePage { rows: RawMediaEntry[]; total: number; next: number }
/** 鍙緵棣栨缁樺埗锛屽畬鏁撮〉璇诲彇鎴愬姛鍚庢墠鎻愪氦娓告爣銆?2 椤规伆濂藉吋瀹逛笁鍒楀拰鍥涘垪銆?*/
type ImagePreview = (rows: readonly RawMediaEntry[], total: number) => void;
const PREVIEW_ROWS = 12;

/** 鐩存帴缈荤郴缁熷浘鐗囧簱銆傚彧鎶婂綋鍓嶉〉鎼繃妗ワ紝淇濈暀娌℃湁 bucket_id 鐨勫浘鐗囥€?*/
export async function androidImagePage(
  pa: PlusAndroid, resolver: unknown, imagesUri: unknown, offset: number, limit: number,
  cancelled: () => boolean = () => false,
  onPreview?: ImagePreview,
): Promise<ImagePage> {
  let cols = ANDROID_COLUMNS_PAGE;
  const query = () => pa.invoke(resolver, 'query', imagesUri, [...cols], null, null, 'date_added DESC, _id DESC');
  let cursor: unknown;
  try { cursor = query(); } catch { /* 閮ㄥ垎璁惧鎷掔粷鎶曞奖 _data */ }
  if (!cursor) {
    cols = cols.filter(c => c !== '_data');
    cursor = query();
  }
  if (!cursor) throw new Error('鏃犳硶璇诲彇绯荤粺鍥剧墖搴擄紝璇锋鏌ョ収鐗囪闂潈闄愬悗閲嶈瘯');
  try {
    const total = Number(pa.invoke(cursor, 'getCount'));
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('鏃犳硶鑾峰彇鍥剧墖鏁伴噺');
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
    if (!a) throw new Error('Android 杩愯鏃朵笉鍙敤');
    return a;
  };

  const images = 'android.permission.READ_MEDIA_IMAGES';
  const selected = 'android.permission.READ_MEDIA_VISUAL_USER_SELECTED';
  const legacy = 'android.permission.READ_EXTERNAL_STORAGE';
  let sdk = 0;
  function permissions(): string[] {
    try {
      sdk ||= Number((plusA().importClass('android.os.Build$VERSION') as { SDK_INT: number }).SDK_INT);
    } catch { /* 鏃у熀搴ф棤娉曡鍙?SDK 鏃朵氦缁欑郴缁熷垽鏂?*/ }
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
      } catch { /* 鏈煡鏉冮檺 */ }
    }
    return 'denied';
  }

  /** 鎳掑姞杞界殑绫诲紩鐢ㄣ€俰mportClass 涓嶄究瀹滐紝姣忓抚閮借皟浼氭槑鏄炬嫋鎱㈠垪琛ㄦ粴鍔?*/
  let refs: {
    main: unknown;
    resolver: unknown;
    imagesUri: unknown;
    uri: { parse(u: string): unknown };
  } | null = null;

  /** SQL 鍒嗛〉涓嶅彲鐢ㄦ椂鐨勬暣鎵硅缂撳瓨锛堟寜鐩稿唽锛夛紝瑙?listAssets 閲岀殑娉ㄩ噴 */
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

  /** 鎵撳紑涓€涓浉鍐岃祫婧愮殑杈撳叆娴侊紝澶辫触杩斿洖 null */
  function openAssetStream(assetId: string): unknown {
    const pa = plusA();
    const { resolver, uri: Uri } = ensureRefs();
    for (const raw of assetContentUris(assetId)) {
      try {
        const stream = pa.invoke(resolver, 'openInputStream', pa.invoke(Uri, 'parse', raw));
        if (stream) return stream;
      } catch {
        /* 杩欏紶琛ㄩ噷娌℃湁杩欎釜 id锛岃瘯涓嬩竴寮?*/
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
        continue; // 杩欏紶琛ㄩ噷娌℃湁杩欎釜 id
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
        /* 鎹釜 uri 缁х画 */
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

  /** 閫氳矾浜岋細openInputStream + InputStream锛堣€佸啓娉曪紝鍏滃簳锛?*/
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
        /* 鍏充笉鎺夊氨浜ょ粰 GC */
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

// 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?iOS 路 PHPhotoLibrary 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?
function createIosBridge(): NativeMediaBridge {
  const plusI = (): PlusIos => {
    const i = plus?.ios;
    if (!i) throw new Error('iOS 杩愯鏃朵笉鍙敤');
    return i;
  };

  /**
   * iOS 涓婃嬁鍒?PHAsset 鐨勫瓧鑺傦紝鍞竴鍙潬鐨勮矾寰勬槸 `PHAssetResourceManager`锛?   * 瀹冭姹備竴涓?completion block銆俻lus.ios 鐢?`implements` 澹版槑鍗忚銆?   * 鍐嶇敤 `plus.ios.invoke(obj, 'performSelector:withObject:')` 鍥炶皟锛?   * 杩欐浠ｇ爜鍙兘鍦ㄧ湡鏈轰笂楠岃瘉銆?   *
   * 鍥犳杩欓噷鐨勭瓥鐣ユ槸锛?*鍏堟妸璧勬簮瀵煎嚭鍒?App 娌欑洅閲岀殑涓存椂鏂囦欢锛屽啀璧版櫘閫氭枃浠惰鍙?*銆?   * 浠ｄ环鏄瘡涓枃浠跺涓€娆℃嫹璐濓紙涓婁紶瀹屽嵆鍒狅級锛屾敹鐩婃槸璇诲瓧鑺傝繖鏉￠摼璺?   * 鍥炲埌浜?plus.io 杩欐潯宸茬粡琚獙璇佽繃鐨勮矾寰勪笂銆?   */
  const tempPaths = new Map<string, string>();
  const handles = new Map<string, unknown>();

  return {
    platform: 'ios',
    capabilities: () => ({
      albums: true,
      assets: true,
      randomRead: false,
      directoryPicker: true,
      note: '通过 PhotoKit 枚举相册。读取字节需要先把资源导出到 App 沙盒（临时占用与文件等大的空间）。',
    }),

    async ensurePermission() {
      const pi = plusI();
      try {
        const lib = pi.importClass('PHPhotoLibrary') as { authorizationStatus(): number; requestAuthorization(a: (s: number) => void): void };
        // 3 = PHAuthorizationStatusAuthorized锛? = Limited锛坕OS 14+ 鏈夐檺鐩稿唽锛屼篃鑳界敤锛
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
      // 2 = PHAssetCollectionTypeAlbum锛堢敤鎴风浉鍐岋級锛? = PHAssetCollectionTypeSmartAlbum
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
      // PhotoKit 涓嶆敮鎸?SQL 寮忓垎椤碉紝鍙兘鏁翠綋鍙栧洖鍐嶅垏鐗囥€?      // 瀵逛釜浜虹浉鍐岋紙鍑犱竾鏉★級杩欎釜鏁扮粍鍦ㄥ唴瀛橀噷鏄彲浠ユ帴鍙楃殑锛?      // 鐪熸鐨勫唴瀛樺帇鍔涙潵鑷缉鐣ュ浘锛岃€岃繖閲屽彧鎷垮厓鏁版嵁銆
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
        // NSDate 鈫?JS 姣锛歵imeIntervalSince1970 * 1000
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
          // PHAsset 娌℃湁銆屾枃浠跺悕銆嶏紝鐪熸鐨勬枃浠跺悕鍦?PHAssetResource 涓婏紝
          // 瑕佸啀鍙栦竴娆°€傝繖閲岀暀绌猴紝鐢?mediascan 鍚堟垚涓€涓甫鏃堕棿鎴崇殑绋冲畾鍚嶅瓧銆?          name: undefined,
          size: 0, // 闇€瑕?PHAssetResource锛岃 assetSize
          mtime,
          takenAt,
          album: '鐩告満鑳跺嵎',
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
          'iOS 相册读取字节链路尚未打通：这个资源还没有导出到本机。' +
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
        if (byteLen !== length) throw new Error(`璇诲彇 ${path} 澶辫触锛氭湡鏈?${length}锛屽疄寰?${byteLen}`);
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
      // kCFURLFileSizeKey 瑕佹嬁鐪熷疄鏂囦欢鎵嶅噯锛屾墍浠ュ厛纭繚宸插鍑?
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
      // 鏈鍑烘椂鐢?PHAssetResource 鐨勫厓鏁版嵁浼扮畻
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
     * iOS 涓婃殏鏃朵笉鏀寔鎸夊悕瀛楀弽鏌ャ€?     *
     * 涓嶆槸鍋锋噿锛歅hotoKit 閲屾寜鏂囦欢鍚嶆煡瑕佽蛋 `PHAsset fetchAssetsWithOptions` +
     * 涓€涓敤**璋撹瘝瀛楃涓?*鏋勯€犵殑 NSPredicate锛岃€?`plus.ios` 杩欐潯妗ヤ笂
     * 銆屾瀯閫犲甫鍙傛暟鐨勮皳璇嶃€嶆病鏈夊彲闈犵殑鍐欐硶锛坄predicateWithFormat:` 鐨勫彉鍙?     * 琚炕璇戞垚浠€涔堝畬鍏ㄥ彇鍐充簬杩愯鏃讹級銆傝祵閿欑殑浠ｄ环鏄嬁鍥炰竴鎵?*涓嶇浉骞茬殑璧勬簮**
     * 骞跺綋鎴愮敤鎴烽€夌殑閭ｅ紶浼犱笂鍘?鈥斺€?姣斻€屼笉鍥炴煡銆嶄弗閲嶅緱澶氥€?     *
     * 鎵€浠ヨ繖閲屾槑纭繑鍥?null锛氳皟鐢ㄦ柟閫€鍥炵郴缁熺粰鐨勪复鏃跺壇鏈紝
     * 鍚嶅瓧鐓у師鍚嶃€佹墿灞曞悕鐓у師鏍煎紡锛屽彧鏄嬁涓嶅埌鎷嶆憚鏃ユ湡锛堟敼鐢ㄥ綋澶╋級銆?     */
    async findByName() {
      return null;
    },

    /**
     * iOS 缂╃暐鍥炬殏涓嶅疄鐜帮紝杩斿洖 null 鐢?UI 鐢ㄥ崰浣嶅浘鍏滃簳銆?     *
     * 涓嶆槸鍋锋噿锛歅HImageManager.requestImageForAsset 鏄?completion block 寮傛锛?     * 鑰?plus.ios 瀵广€屽甫鍙傛暟 + 鍥炶皟 block銆嶇殑璋冪敤娌℃湁鍙潬鍐欐硶锛堜笌 findByName
     * 閲?NSPredicate 鐨勫洶澧冨悓婧愶級銆傝祵閿欑殑浠ｄ环鏄嬁鍥為敊鍥惧綋缂╃暐鍥炬樉绀?鈥斺€?     * 姣斻€屾病鏈夌缉鐣ュ浘銆嶆洿绯熴€傜瓑 iOS 鐨勫瓧鑺傝鍙栭摼璺紙materialize锛夎ˉ榻愬悗鍐嶄竴璧峰仛銆?     */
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

/** 閫変竴涓彲鐢ㄧ殑妗ャ€傞兘涓嶆槸鍒欒繑鍥炰竴涓€屾槑纭鑷繁涓嶅彲鐢ㄣ€嶇殑妗?*/
export function selectMediaBridge(): NativeMediaBridge {
  if (isAndroid()) return createAndroidBridge();
  if (isIos()) return createIosBridge();
  return unsupportedBridge(
    '「扫描相册」需要系统级的相册访问：Android 走 MediaStore，iOS 走 PhotoKit。' +
      '网页版没有这个能力，只能用「选择并立即备份」。',
  );
}

// 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?鎵弿鍣紙鍙崟娴嬶級鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?
export interface ScanProgress {
  phase: 'albums' | 'assets' | 'finalize';
  /** 宸叉壂鎻忔潯鏁?*/
  scanned: number;
  /** 宸茬煡鎬绘暟銆傛湭鐭ユ椂涓?0 鈥斺€?UI 璇ユ樉绀轰笉纭畾杩涘害鏉¤€屼笉鏄?0% */
  total: number;
}

export interface ScanOptions {
  /** 鍙壂杩欎簺鐩稿唽銆傜┖琛ㄧず鍏ㄩ儴 */
  albumIds?: readonly string[];
  /** 鍗曚釜鐩稿唽鏈€澶氭壂澶氬皯鏉°€傞槻姝㈢敤鎴疯寮€涓€涓崄骞村墠鐨勭浉鍐屾妸鍐呭瓨鎵撴弧 */
  perAlbumLimit?: number;
  /** 鍒嗛〉澶у皬 */
  pageSize?: number;
  filter?: ScanFilter;
  onProgress?: (p: ScanProgress) => void;
  signal?: { aborted: boolean };
}

export interface ScanResult {
  entries: MediaEntry[];
  /** 杩炲悓 Live Photo 浼寸敓涓€璧凤紙鏈夌殑闈欏抚浼氬甫鍑轰竴涓?mov锛?*/
  withCompanions: MediaEntry[];
  bursts: BurstGroup[];
  albums: NativeAlbum[];
  skipped: number;
}

/**
 * 鎵弿鍣細妗ヤ箣涓婄殑鍏ㄩ儴涓氬姟瑙勫垯銆? *
 * 涓変釜鍒绘剰鐨勮涓猴細
 *  鈶?**鍒嗘壒 yield**銆傛瘡椤典箣闂磋鍑轰簨浠跺惊鐜紝鍚﹀垯鎵竴涓嚑涓囧紶鐨勭浉鍐屼細鎶?UI 鍐讳綇
 *     鍗佸嚑绉掞紝鐢ㄦ埛浠ヤ负 App 鍗℃浜嗐€? *  鈶?**鍙彇娑?*銆傜敤鎴风偣杩斿洖鏃剁珛鍒诲仠锛屽凡鎵殑閮ㄥ垎淇濈暀锛堜笅娆′粠璐︽湰鎺ョ潃璧帮級銆? *  鈶?**鎸夋媿鎽勬椂闂村€掑簭銆佸厛鎵渶杩戠殑**銆傜敤鎴锋渶鎯冲厛澶囦唤鐨勬案杩滄槸鏈€杩戠殑锛? *     鑰屾壂鎻忎腑閫旇鍙栨秷鏃讹紝鍏堟壂鐨勯儴鍒嗗氨鏄粬鏈€闇€瑕佺殑閮ㄥ垎銆? */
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
    // 寮犳暟澶氱殑鐩稿唽鎺掑墠闈細鐢ㄦ埛鏈€鍙兘鎯冲浠界殑鏄€岀浉鏈鸿兌鍗枫€嶈€屼笉鏄煇涓彧鏈変笁寮犵殑鐩稿唽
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
          // 用户要是把 20 万张缩略图都读进来再筛掉，内存已经爆掉。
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
        // 璁╁嚭浜嬩欢寰幆銆傚皯浜嗚繖涓€琛岋紝鍑犱竾鏉＄殑鐩稿唽浼氭妸 UI 鍐讳綇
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

/** 鎶婃壂鎻忕粨鏋滆浆鎴愬緟涓婁紶鐨?SourceFile 褰㈢姸鎵€闇€鐨勫瓧娈碉紙鍙彇闇€瑕佺殑锛岄伩鍏嶄緷璧?core锛?*/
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

/** MediaEntry 鈫?浼犺緭鍐呮牳瑕佺殑 SourceFile銆傜浉鍐屾壂鎻忎笌涓存椂鍓湰鍥炴煡涓ゆ潯璺叡鐢?*/
export function mediaSourceFileOf(e: MediaEntry): SourceFile {
  const c = toUploadCandidate(e);
  return { key: c.key, name: c.name, size: c.size, mtime: c.mtime, albumName: c.albumName, takenAt: c.takenAt };
}

/**
 * 鎷跨郴缁熶复鏃跺壇鏈殑鍚嶅瓧锛屽洖鐩稿唽绱㈠紩閲屾壘鍥炵湡韬€? *
 * 杩欐潯璺緞瀛樺湪鐨勫敮涓€鐞嗙敱锛欰pp 绔?`chooseImage` 缁欑殑鏄?*鍓湰**锛岃€屽壇鏈笂鐨? * 涓夋牱涓滆タ鍏ㄤ笉鍙俊 鈥斺€?鍚嶅瓧锛堝墠闈㈣鎵撲簡涓€涓鍒舵椂闂存埑锛夈€佸ぇ灏忥紙鍙兘鏄帇缂╄繃鐨勶級銆? * 鏃堕棿锛堝鍒堕偅涓€鍒伙級銆傜湡韬叏鍦ㄧ储寮曢噷锛歚_display_name` / `_size` / `datetaken` /
 * `mime_type`銆傛壘鍥炴潵涔嬪悗杩?`key` 閮芥崲鎴?`media:<id>`锛屼簬鏄瓧鑺備篃璧板師鐢熺洿璇汇€? * 涓嶅啀缁忛偅浠藉彲鑳借鍘嬬缉杩囩殑鍓湰銆? *
 * **鍥炴煡澶辫触蹇呴』鏄潤榛樼殑**锛氳繖鏉¤矾涓婁换浣曞紓甯搁兘涓嶈璁╃敤鎴蜂紶涓嶅嚭鍘讳笢瑗裤€? * 瀹佸彲閫€鍥炰复鏃跺壇鏈紙鍚嶅瓧闅剧湅銆佹棩鏈熶笉鍑嗭級锛屼篃涓嶈兘鍥犱负銆屾煡涓嶅埌銆嶈€屾姤閿欍€? */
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

// 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?鎺ヨ繘浼犺緭鍐呮牳 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?
/**
 * key 鍓嶇紑銆? *
 * 鐢ㄥ墠缂€鑰屼笉鏄埆鐨勬柟寮忓尯鍒嗘潵婧愶紝鏄洜涓?`SourceFile.key` 鏄?*瑕佽惤鐩樿繘璐︽湰**鐨? * 鍞竴鏍囪瘑锛氬畠蹇呴』鍦?App 閲嶅惎涔嬪悗渚濈劧鑳藉垽鏂嚭銆岃繖涓?key 璇ユ壘鍝釜鏉ユ簮瑕佸瓧鑺傘€嶃€? * 鍓嶇紑鏄渶渚垮疁銆佷篃鏈€鐪嬪緱鎳傜殑鍋氭硶銆? */
export const MEDIA_KEY_PREFIX = 'media:';

export function mediaKeyOf(assetId: string): string {
  return `${MEDIA_KEY_PREFIX}${assetId}`;
}

export function isMediaKey(key: string): boolean {
  return key.startsWith(MEDIA_KEY_PREFIX);
}

/**
 * 鎶婄浉鍐屾ˉ鎺ユ垚 SourceAdapter銆? *
 * 鎺ヤ笂涔嬪悗锛屼笂浼犲唴鏍革紙鍒嗙墖銆佹柇鐐圭画浼犮€佺浼犮€佸苟鍙戦噸璇曪級**涓€琛岄兘涓嶇敤鏀?* 鈥斺€? * 瀹冨彧璁?`readRange`/`stat`锛屼笉鍏冲績瀛楄妭鏄粠 blob銆佹矙鐩掓枃浠惰繕鏄?MediaStore 鏉ョ殑銆? * 杩欐鏄綋鍒濇妸鍐呮牳鍐欐垚渚濊禆娉ㄥ叆鐨勭洿鎺ュ洖鎶ャ€? */
export function createMediaSource(bridge: NativeMediaBridge): SourceAdapter {
  const android = bridge.platform === 'android';
  // 鍙媶鍘熷濯掍綋瀛楄妭銆備笂浼犲垎鐗囥€佸姞瀵嗗抚鍜屾柇鐐逛綅鍥句粛鎸夊悇鑷師鏉ョ殑杈圭晫澶勭悊銆
          const maxRead = 128 * 1024;
  const beforeRead = android ? createYielder(16) : null;
  return {
    name: `media:${bridge.platform}`,
    async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      if (!isMediaKey(file.key)) throw new Error(`涓嶆槸鐩稿唽鏉ユ簮鐨?key锛?{file.key}`);
      const assetId = file.key.slice(MEDIA_KEY_PREFIX.length);
      const read = async (start: number, length: number): Promise<Uint8Array> => {
        const got = await bridge.readAsset(assetId, start, length);
        if (got.length !== length) {
          throw new Error(`浠庣浉鍐岃鍙栧瓧鑺傛暟涓嶇锛?{file.name} 鏈熸湜 ${length}锛堝亸绉?${start}锛夛紝瀹炲緱 ${got.length}`);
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
      // 璁╁叆闃熸彁绀哄拰鐐瑰嚮浜嬩欢鍏堝緱鍒板鐞嗭紝鍐嶅悓姝ヨ闂?Android 鏂囦欢绯荤粺銆?      if (beforeRead) await beforeRead.maybeYield();
      const assetId = file.key.slice(MEDIA_KEY_PREFIX.length);
      const size = await bridge.assetSize(assetId);
      // 璧勬簮琚垹鎺夋椂绯荤粺杩斿洖 0銆傛姤 null 璁╁唴鏍歌蛋銆屾簮宸叉秷澶便€嶇殑鍒嗘敮锛?      // 鑰屼笉鏄嬁鐫€ 0 瀛楄妭鍘讳紶涓€涓┖鏂囦欢
      if (!size) return null;
      return { size, mtime: file.mtime };
    },
  };
}

