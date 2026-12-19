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
 * 鍘熺敓鐩稿唽鏋氫妇锛堣竟鐣岃〃绗?1 椤癸級銆? *
 * ## 涓轰粈涔堟槸杩欎釜缁撴瀯
 *
 * `plus.android` / `plus.ios` 鑳藉弽灏勮皟鐢ㄧ郴缁?API锛屾墍浠ャ€岄亶鍘嗙浉鍐屻€?*涓嶉渶瑕?*
 * 鑷繁鍐欏師鐢熸彃浠?鈥斺€?浣嗗弽灏勪唬鐮佸彧鑳藉湪鐪熸満涓婅窇锛屽姙鍏閲屼竴琛岄兘楠岃瘉涓嶄簡銆? *
 * 浜庢槸杩欓噷鎶娿€岃兘楠岃瘉鐨勩€嶅拰銆屼笉鑳介獙璇佺殑銆嶅交搴曞垎寮€锛? *
 *   鈹屸攢鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹? *   鈹?MediaScanner  鍒嗛〉路杩囨护路鎺掑簭路閰嶅  鈹? 鈫?绾€昏緫锛孨ode 閲屽叏娴嬭繃
 *   鈹溾攢鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹? *   鈹?NativeMediaBridge  鎺ュ彛          鈹? 鈫?浼犺繘浼犲嚭閮芥槸鏅€氭暟鎹? *   鈹溾攢鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹? *   鈹?Android/iOS 鍙嶅皠瀹炵幇             鈹? 鈫?鍙兘鍦ㄧ湡鏈轰笂楠? *   鈹斺攢鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹? *
 * 妗ヤ箣涓婄殑涓€鍒囬兘鑳界敤鍋囨ˉ鍗曟祴锛堣 test/run.ts 閲岀殑 FakeMediaBridge锛夈€? * 鐪熸満涓婂嚭闂锛岄棶棰樹竴瀹氬湪妗ラ噷 鈥斺€?鎺掓煡鑼冨洿浠庛€屾暣涓浉鍐屽浠芥ā鍧椼€? * 缂╁埌銆屼袱涓枃浠堕噷閭ｅ嚑涓?java/objc 璋冪敤銆嶃€? *
 * ## 璇诲彇鑰屼笉鏄鍒? *
 * 妗ュ彧璐熻矗銆屾灇涓俱€嶅拰銆屾寜鍋忕Щ璇诲瓧鑺傘€嶃€?*涓嶆妸鐩稿唽鎷疯繘涓存椂鐩綍鍐嶄笂浼?* 鈥斺€? * 閭ｄ細鍦ㄦ墜鏈轰笂鍑┖澶氬崰涓€浠戒笌鐩稿唽绛夊ぇ鐨勭┖闂达紝鑰岀敤鎴疯杩欎釜 App 鐨勫姩鏈? * 鎭版伆鏄墜鏈虹┖闂翠笉澶熴€? */

/** 鐩稿唽锛堢郴缁熺浉鍐屾槸"妗?锛孉ndroid 鐢?BUCKET_ID锛宨OS 鐢?PHAssetCollection锛?*/
export interface NativeAlbum {
  id: string;
  name: string;
  count: number;
  /** iOS 鐨勬櫤鑳界浉鍐岋紙濡?鏈€杩戦」鐩?锛変笉鏄湡瀹為泦鍚堬紝钀界偣瑙勫垯閲岃鍖哄埆瀵瑰緟 */
  isSmart?: boolean;
}

export interface BridgeCapabilities {
  /** 鑳藉垪涓剧浉鍐?*/
  albums: boolean;
  /** 鑳芥寜鐩稿唽鍒嗛〉鍒椾妇璧勬簮 */
  assets: boolean;
  /** 鑳芥寜鍋忕Щ璇诲瓧鑺傦紙涓嶈兘璇诲氨鍙兘鏋氫妇锛屽鍑烘椂寰楀彟鎯冲姙娉曪級 */
  randomRead: boolean;
  /** 鑳介€氳繃绯荤粺閫夋嫨鍣ㄨ鐢ㄦ埛鎺堟潈鏌愪釜鐩綍 */
  directoryPicker: boolean;
  /** 闈㈠悜鐢ㄦ埛鐨勮鏄庛€傝兘鍔涚己澶辨椂蹇呴』璇存竻妤氬師鍥狅紝涓嶈兘鍙槸"澶辫触" */
  note: string;
}

/**
 * 骞冲彴妗ャ€傚疄鐜拌€呭彧闇€瑕佷繚璇併€屼紶杩涘幓 id銆佷紶鍑烘潵鏅€氭暟鎹€嶏紝
 * 涓嶆壙鎷呬换浣曚笟鍔¤鍒?鈥斺€?杩囨护銆佹帓搴忋€侀厤瀵归兘鍦?MediaScanner 閲屻€? */
export interface NativeMediaBridge {
  readonly platform: 'android' | 'ios' | 'unsupported';
  capabilities(): BridgeCapabilities;
  /** 棣栨璋冪敤鏃舵墠鐢宠鏉冮檺骞跺垵濮嬪寲锛岄伩鍏?App 涓€鍚姩灏卞脊鏉冮檺妗?*/
  ensurePermission(): Promise<boolean>;
  imageAccess?(): 'full' | 'limited' | 'denied';
  listAlbums(): Promise<NativeAlbum[]>;
  /** 浠呯敤浜庢湰鏈烘墜鍔ㄩ€夋嫨锛屼笉鑳藉姞鍏?listAlbums锛屽惁鍒欎細褰卞搷鑷姩鎵弿銆?*/
  listImagePage?(offset: number, limit: number, cancelled?: () => boolean, onPreview?: ImagePreview): Promise<ImagePage>;
  /** 鍒嗛〉鍒椾妇銆傜郴缁熶竴娆＄粰鍑犱竾鏉′細鎶?WebView 鎾戞锛屽繀椤诲垎椤?*/
  listAssets(albumId: string, offset: number, limit: number): Promise<RawMediaEntry[]>;
  /** 鎸夊亸绉昏瀛楄妭銆傝繑鍥炵殑鏁扮粍闀垮害蹇呴』绛変簬 length */
  readAsset(assetId: string, offset: number, length: number): Promise<Uint8Array>;
  /** 璧勬簮澶у皬銆傜敤 dateTaken 绛夊厓鏁版嵁鎷夸笉鍒版椂鍗曠嫭闂?*/
  assetSize(assetId: string): Promise<number>;
  /**
   * 鍙栦竴寮犵缉鐣ュ浘锛堝凡缂栫爜鐨勫瓧鑺傦紝濡?JPEG锛夈€傛嬁涓嶅埌杩斿洖 null锛孶I 鐢ㄥ崰浣嶅浘鍏滃簳銆?   *
   * 鏀惧湪妗ラ噷鑰屼笉鏄€岃鍘熷浘鍐嶅湪 JS 閲岃В鐮併€嶏細鍘熷浘鍙兘鏄嚑鍗?MB 鐨?HEIC锛?   * 鑰岀郴缁熷凡缁忕畻濂戒簡 512px 缂╃暐鍥?鈥斺€?璇诲畠姣旇鍘熷浘鐪佷袱涓暟閲忕骇銆?   */
  getThumbnail(assetId: string, maxPx: number, isVideo: boolean): Promise<ThumbnailBytes | null>;
  getThumbnailUrl?(assetId: string, maxPx: number, revision: string): Promise<string>;
  /**
   * 鎸夋枃浠跺悕锛堝彲鍔犲ぇ灏忕害鏉燂級鍙嶆煡涓€鏉¤祫婧愩€?   *
   * 瀛樺湪鐨勭悊鐢憋細App 绔?`chooseImage` 鍙粰涓€涓复鏃跺壇鏈紝**涓嶅甫鎵嬫満涓婄殑鍘熷鏂囦欢鍚嶃€?   * 涔熶笉甯︽媿鎽勬棩鏈?*锛坄mtime` 鏄鍒堕偅涓€鍒伙級銆傝婊¤冻銆屽悕瀛椾笌鎵嬫満涓€鑷?+ 甯︿笂鎷嶆憚鏃ユ湡銆嶏紝
   * 鍞竴鐨勮矾灏辨槸鎷夸复鏃跺壇鏈殑鍚嶅瓧鍥炵郴缁熺储寮曢噷闂竴娆°€?   *
   * 鏌ヤ笉鍒般€佹垨鑰呰涓嶅噯锛屼竴寰嬭繑鍥?`null` 鈥斺€?杩欐槸銆屾湁鏈€濂姐€嶇殑鑳藉姏锛屼笉鏄繀椤荤殑锛?   * 璋冪敤鏂瑰繀椤昏兘閫€鍥炰复鏃跺壇鏈€?   */
  findByName(name: string, size?: number): Promise<RawMediaEntry | null>;
  /** 閲婃斁 native 寮曠敤锛圓ndroid 鐨?Cursor銆乮OS 鐨?Objective-C 瀵硅薄锛?*/
  release(): void;
}

// 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?鑳藉姏鎺㈡祴 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?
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

// 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?Android 路 MediaStore 鈥斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€斺€?
/**
 * MediaStore 鐨勫垪銆侫ndroid 10 璧峰垎鍖哄瓨鍌紝`DATA`锛堢湡瀹炶矾寰勶級瀵圭涓夋柟搴旂敤涓嶅彲鐢紝
 * 鎵€浠ヤ笉鑳借蛋銆屾嬁鍒拌矾寰勫啀褰撴櫘閫氭枃浠惰銆嶉偅鏉¤矾 鈥斺€?蹇呴』鐢?ContentResolver銆? * 杩欎篃鏄负浠€涔堣繖涓ˉ瑕佽嚜宸卞疄鐜?`readAsset`锛岃€屼笉鑳藉鐢?plus.io銆? *
 * **鍒楀悕鍐欓敊涓嶆槸銆屽皯涓€涓瓧娈点€嶏紝鏄暣涓煡璇㈣绯荤粺鎷掔粷銆?*
 * 杩欓噷鍘熸潵鍐欑殑鏄?`size`锛岃€?MediaStore 鐨勫垪鍚嶆槸 `_size`锛堝悓涓€涓枃浠堕噷
 * `queryAssetSize` 鐢ㄧ殑灏辨槸 `_size`锛夆€斺€?`resolver.query()` 甯︿竴涓笉瀛樺湪鐨? * 鎶曞奖鍒椾細鎶?`IllegalArgumentException`锛屼簬鏄€屾壂鎻忕浉鍐屻€嶈繖鏉¤矾鏁存潯璺戜笉璧锋潵锛? * 鐣岄潰琛ㄧ幇鍗村彧鏄€岀偣浜嗕竴涓嬫病鍙嶅簲銆嶃€? *
 * 鍙﹀ `relative_path` / `group_id` / `duration` 鏄?API 29+ 鎵嶆湁鐨勫垪锛? * 鑰佺郴缁熶笂鍚屾牱浼氳鏁存潯鏌ヨ澶辫触 鈥斺€?鎵€浠ヤ笅闈㈢暀浜嗕竴浠姐€屼竴瀹氬瓨鍦ㄣ€嶇殑鏍稿績鍒楋紝
 * 鍏ㄩ噺鍒楀け璐ユ椂鐢ㄥ畠閲嶈瘯锛堝畞鍙皯鍑犱釜瀛楁锛屼篃涓嶈兘璁╂暣鏉¤矾鎵撲笉寮€锛夈€? */
const ANDROID_COLUMNS = [
  '_id',
  '_display_name', // 鐪熷悕鏄?`_display_name`锛屽啓鎴?display_name 浼氳 provider 鎷掓帀
  '_size',
  '_data', // 缁濆璺緞銆傝 RawMediaEntry.dataPath 鐨勬敞閲?  'date_added', // 绉?  'date_modified', // 绉?  'datetaken', // 姣锛屽彲鑳戒负 null銆傛敞鎰忔病鏈変笅鍒掔嚎锛氬啓 date_taken 鐩存帴琚?provider 鎷?  'mime_type',
  'width',
  'height',
  'duration',
  'bucket_id',
  'bucket_display_name',
  'relative_path',
  'group_id', // 杩炴媿缁勶紝API 29+
];

/**
 * 鍒楄〃椤碉紙鍙敾鏍煎瓙锛夌敤鐨勬姇褰便€? *
 * 鐪熸満涓娿€岀偣鏈満瑕佸崱涓や笁绉掋€嶇殑涓€鍗婅处鍗曞湪杩欓噷锛歚queryAndroidRows` 姣忚涓€鍒楀氨鏄? * 涓€娆?JS鈫扟ava 杩囨ˉ锛?5 鍒?脳 120 琛?= 1800 娆″悓姝ヨ皟鐢紝鍏ㄥ帇鍦?JS 绾跨▼涓娿€? * 鏍煎瓙涓婅鐨勫彧鏄€屽摢涓€寮犮€佸澶с€佷粈涔堢被鍨嬨€佷粈涔堟椂鍊欐媿鐨勩€佹枃浠跺湪鍝€嶁€斺€? * width/height/duration/group_id/relative_path/date_modified 杩?6 鍒椾笉鍙栵紝
 * 姣忚鐪?6 娆¤繃妗ワ紙瑙?listAssets 鐨?pageProjection锛夈€? */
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

/** 浠?API 1 璧峰氨瀛樺湪鐨勫垪銆備换浣曚竴鏉℃煡璇㈠け璐ラ兘閫€鍒拌繖涓€缁勯噸璇?*/
const ANDROID_COLUMNS_CORE = [
  '_id',
  '_display_name', // 鐪熷悕鏄?`_display_name`锛屽啓鎴?display_name 浼氳 provider 鎷掓帀
  '_size',
  '_data',
  'date_added',
  'date_modified',
  'datetaken',
  'mime_type',
  'bucket_id',
  'bucket_display_name',
];

/** 浠?Cursor 瀹夊叏鍦板彇涓€涓瓧绗︿覆銆傚垪涓嶅瓨鍦?/ 鍊间负 null 閮借繑鍥?undefined锛屼笉鎶?*/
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

  // 浼樺厛鎷嶆憚鏃堕棿锛涙病鏈夊氨閫€鍒?date_added锛堢 鈫?姣锛?  const mtime = modifiedSec ? modifiedSec * 1000 : addedSec ? addedSec * 1000 : 0;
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
    album: bucket || relPath.replace(/^\/|\/$/g, '') || '鐩告満鑳跺嵎',
    mimeType: mime || undefined,
    isVideo: mime.startsWith('video/'),
    durationMs: getLong('duration') ?? undefined,
    width: getLong('width') ?? undefined,
    height: getLong('height') ?? undefined,
    burstId: getLong('group_id') ? String(getLong('group_id')) : undefined,
  };
}

/**
 * 鏌ヤ竴鎵硅銆?*鍒楅泦鍚堝け璐ヤ細鑷姩閫€鍒版牳蹇冨垪閲嶈瘯涓€娆°€?*
 *
 * 涓轰粈涔堝€煎緱鍗曠嫭鍐欙細`resolver.query()` 鍙鎶曞奖閲屾湁涓€涓笉瀛樺湪鐨勫垪灏辨暣鏉℃姏閿欙紝
 * 鑰屾垜浠兂瑕佺殑瀛楁閲屾湁涓€鍗婃槸 API 29+ 鎵嶆湁鐨勩€備笉閲嶈瘯鐨勮瘽锛岀棁鐘舵槸
 * 銆岃€佷竴鐐瑰効鐨勭郴缁熶笂锛屾壂鎻忕浉鍐岃繖鏉¤矾鏁翠釜鎵撲笉寮€銆嶁€斺€?鑰岃繖鏉¤矾鏄敮涓€鑳芥嬁鍒? * 鎵嬫満鍘熷鏂囦欢鍚嶄笌鎷嶆憚鏃堕棿鐨勫湴鏂广€? */
function queryAndroidRows(
  plusA: PlusAndroid,
  resolver: unknown,
  uri: unknown,
  selection: string | null,
  args: (string | number)[] | null,
  sort: string | null,
  preferred?: readonly string[],
): RawMediaEntry[] {
  // 杩斿洖 null 琛ㄧず銆岃繖缁勫垪琚?provider 鎷掍簡銆嶏紝鍜屻€屾煡寰楀埌浣嗙‘瀹炴槸绌虹殑銆嶅尯鍒嗗紑銆?  // plus.android 涓嶄細鎶?provider 鎶涚殑 IllegalArgumentException 鍙樻垚 JS 寮傚父锛?  // 瀹冩妸鏁存潯鏌ヨ**鍚炴垚涓€涓?null cursor** 鈥斺€?鎵€浠ャ€宑ursor 涓虹┖銆嶅湪杩欓噷蹇呴』褰撴垚
  // 澶辫触淇″彿鍘绘崲涓€缁勫垪锛屽惁鍒欑棁鐘跺氨鏄浉鍐岄噷鏄庢槑鏈?105 寮犮€佺晫闈㈣ 0 椤广€?  const attempt = (cols: readonly string[]): RawMediaEntry[] | null => {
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

  // 鍏堣瘯璋冪敤鏂圭粰鐨勭獎鎶曞奖锛堝垪琛ㄩ〉锛夛紝鍐嶈瘯鍏ㄥ垪锛屾渶鍚庨€€鍒拌€佺郴缁熶篃璁ょ殑鏍稿績鍒椼€?  // 椤哄簭鏈夎绌讹細绐勬姇褰辫鎷掓椂涓嶈兘鐩存帴鏀惧純 鈥斺€?閭ｇ瓑浜庛€屽垪琛ㄩ〉鍦ㄦ煇浜涙満鍣ㄤ笂绌虹櫧銆嶃€?  const candidates: readonly (readonly string[])[] = preferred
    ? [preferred, ANDROID_COLUMNS, ANDROID_COLUMNS_CORE]
    : [ANDROID_COLUMNS, ANDROID_COLUMNS_CORE];
  for (const cols of candidates) {
    try {
      const rows = attempt(cols);
      if (rows) return rows;
    } catch {
      // 鑰佺郴缁熶笂 duration / relative_path / group_id 杩欎簺鍒椾笉瀛樺湪锛岀洿鎺ユ姏锛屾崲涓嬩竴缁?    }
  }
  return [];
}

/**
 * 鎶娿€屽凡缁忓彇鍥炴潵鐨勬暣鎵硅銆嶆寜 offset/limit 鍒囩墖 鈥斺€?缁欎笉鏀寔 SQL 鍒嗛〉鐨勬満鍣ㄥ厹搴曘€? *
 * 鍗曠嫭鎶藉嚭鏉ユ槸涓轰簡鑳界洿鎺ユ祴锛氬垏鐗囪竟鐣屽啓閿欙紙灏戜竴鏉°€侀噸澶嶄竴鏉★級涓嶄細鎶ラ敊锛? * 鍙細璁╃敤鎴峰湪缈婚〉鏃惰帿鍚嶅皯涓€寮犵収鐗囷紝姣斿穿婧冩洿闅惧彂鐜般€? */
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
      if (!Number(pa.invoke(cursor, 'moveToPosition', next))) throw new Error('鍥剧墖搴撳凡鍙樺寲锛岃鍒锋柊鍚庨噸璇?);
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
   * 璇讳竴涓?asset 鐨勫瓧鑺傘€?   *
   * 鐢?ContentResolver 鑰屼笉鏄壘鐪熷疄璺緞锛欰ndroid 10+ 涓婄涓夋柟搴旂敤鎷夸笉鍒?   * `DATA` 鍒楅噷鐨勮矾寰勶紝鑰岀浉鍐岄噷缁濆ぇ澶氭暟璧勬簮閮藉湪閭ｉ噷銆?   *
   * **姣忔璇诲彇鐙珛寮€娴?*锛屼笉鎸?assetId 澶嶇敤銆?   *
   * 鍘熸潵杩欓噷澶嶇敤涓€鏉℃祦骞剁敤 `entry.pos` 璁拌处锛屼负鐨勬槸鐪佹帀閲嶅鐨?skip銆?   * 浣嗛槦鍒楀**鍚屼竴涓枃浠?*鏄?3 璺苟鍙戣涓嶅悓鍒嗙墖锛坈hunkConcurrency = 3锛夛紝
   * `entry.pos` 浼氳涓変釜鍗忕▼浜ゆ浛鏀瑰啓锛欰 璺冲埌 4 MB 涔嬪悗锛孊 浠ヤ负鑷繁涔熷湪
   * 4 MB 澶勶紝浜庢槸 B 鎷垮埌鐨勬槸閿欎綅鐨勬暟鎹€傚畠涓嶄細绔嬪埢鎶ラ敊 鈥斺€?闀垮害鏄鐨勩€?   * 姣忎竴鐗囩湅璧锋潵閮芥甯革紝鍙湁鏈€缁堝悎骞剁殑鍝堝笇瀵逛笉涓娿€傝繖绉?bug 浠庣幇璞″嚑涔?   * 鍙嶆帹涓嶅洖鍘熷洜锛屼笉鍊煎緱涓虹渷涓€娆?skip 鍘诲啋銆?   *
   * ## 涓ゆ潯閫氳矾锛岄『搴忎笉鑳藉弽
   *
   * 鐪熸満涓婂嚭杩囦竴娆?*鏈€鍗遍櫓鐨勯偅绉嶆晠闅?*锛氫笂浼犳樉绀烘垚鍔燂紝NAS 涓婄殑鏂囦欢澶у皬姝ｇ‘銆?   * 鍐呭鍗存槸 130271 涓?0x00锛岀敤浠讳綍鐪嬪浘杞欢閮芥墦涓嶅紑銆傚畾浣嶇粨鏋滄槸銆孞S 渚ч€犳暟缁勩€?   * 浜ょ粰 Java 寰€閲屽～銆嶈繖涓舰鐘跺湪 plus.android 涓婁笉鎴愮珛锛堣瑙?native-file-read.ts
   * 閲?readChannelRange 鐨勬敞閲婏級鈥斺€?鏁版嵁琚啓杩涗簡涓€浠戒紶鍙傛椂澶嶅埗鍑烘潵鐨勫壇鏈紝
   * `read()` 鐨勮繑鍥炲€煎嵈鏄湡鐨勶紝浜庢槸鎵€鏈夐暱搴﹁嚜妫€鍏ㄩ儴鏀捐銆?   *
   * 鎵€浠ョ幇鍦ㄧ殑椤哄簭鏄細鍏?`openFileDescriptor` + `getChannel()`锛圝ava 鑷繁鍒嗛厤鍐呭瓨锛夛紝
   * 鎷夸笉鍒版墠閫€鍒?InputStream锛堣€佸啓娉曪紝涓埆瀹夸富涓婁粛鍙兘鏄敮涓€鑳借蛋鐨勪竴鏉★級銆?   * 姣忔潯閮藉仛闀垮害鏍￠獙锛屼笖**棣栫墖杩樿杩囦竴閬嶃€屾槸涓嶆槸鍏?0銆?*鈥斺€旈暱搴﹀銆佸唴瀹圭┖
   * 鏄敮涓€鑳介獥杩囨墍鏈変笅娓告牎楠岀殑澶辫触锛屽繀椤诲湪婧愬ご鎷︽帀銆?   */
  async function readAsset(assetId: string, offset: number, length: number): Promise<Uint8Array> {
    const pa = plusA();

    // 閫氳矾闆讹細鎸?`_data` 缁濆璺緞鐩磋銆傜湡鏈轰笂杩欐槸鍞竴鐪熸璧伴€氳繃鐨勪竴鏉★紝
    // 鍥犱负 ContentResolver 瀵?content uri 涓€寰嬭繑鍥?null锛堜笉鎶涘紓甯革紝鏈€闃寸殑涓€绉嶅け璐ワ級
    const knownPath = pathById.get(assetId);
    if (knownPath) {
      const viaFile = await readViaFilePath(pa, knownPath, offset, length);
      if (viaFile) return viaFile;
    }

    const viaChannel = await readAssetViaChannel(pa, assetId, offset, length);
    if (viaChannel) return viaChannel;

    const viaStream = await readAssetViaStream(pa, assetId, offset, length);
    if (viaStream) return viaStream;

    // 璧板埌杩欓噷鎰忓懗鐫€涓ゆ潯鍘熺敓閫氳矾閮戒氦涓嶅嚭鍙俊鐨勫瓧鑺傘€傝涓€鏉¤繘璇婃柇椤?鈥斺€?    // 浠诲姟璇︽儏椤典細鏄剧ず杩欐潯閿欒锛屼絾鐢ㄦ埛寰堝彲鑳藉彧鎴簡銆屾垜鐨?鈫?璇婃柇銆嶉偅涓€灞忋€?    const message = `鏃犳硶浠庣浉鍐岃鍙?${assetId}锛堝亸绉?${offset}锛?{length} 瀛楄妭锛夛細閫氶亾涓庢祦涓ゆ潯鍘熺敓閫氳矾閮芥病鑳芥嬁鍒板彲鐢ㄥ瓧鑺俙;
    recordDiagError('鐩稿唽璇诲彇', new Error(message));
    throw new Error(message);
  }

  /** 閫氳矾涓€锛歰penFileDescriptor 鈫?FileInputStream 鈫?FileChannel锛圝ava 渚у垎閰嶏紝棣栭€夛級 */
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
      note: '閫氳繃 MediaStore 璇诲彇鐩稿唽銆侫ndroid 10 鍙婁互涓婃棤闇€銆屾墍鏈夋枃浠惰闂潈闄愩€嶃€?,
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
        /* 璇锋眰澶辫触鎸夋湭鎺堟潈澶勭悊锛岀敱璋冪敤鏂规彁绀虹敤鎴峰幓璁剧疆閲屽紑 */
      }
      // 鏃у熀搴ф病鏈夋潈闄愬洖璋冿紝鐢ㄦ埛鍙墜鍔ㄥ埛鏂般€?      return false;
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
          const name = cursorString(cursor, pa, idxName) ?? '鏈懡鍚嶇浉鍐?;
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
      // 鍒嗛〉涓嬫帹鍒?SQL锛歀IMIT/OFFSET 鍐欏湪 sortOrder 閲岋紝閬垮厤鎶婂嚑涓囪鎷夎繘 JS銆?      // 浣?*涓嶆槸姣忓彴鏈哄櫒閮借**鈥斺€旇 sqlPagingSupported 鐨勬敞閲娿€?      if (sqlPagingSupported(pa, resolver, imagesUri)) {
        const sort = `date_added DESC LIMIT ${want} OFFSET ${skip}`;
        return queryAndroidRows(pa, resolver, imagesUri, selection, args, sort, ANDROID_COLUMNS_PAGE);
      }
      // 鍏滃簳璺緞鎸夌浉鍐岀紦瀛樻暣鎵硅锛氫笉鍒嗛〉鐨勮瘽锛屼竴涓?2 涓囧紶鐨勭浉鍐屾瘡缈讳竴椤甸兘瑕?      // 閲嶈 2 涓囪锛堟壂鎻忔椂 pageSize=500 鈫?40 娆″叏琛ㄨ锛夛紝鎱㈠埌鐢ㄦ埛浠ヤ负鍗℃銆?      // 缂撳瓨鍙湪 offset 鍥炲埌 0锛堥噸鏂版壂鎻忥級鎴栨崲鐩稿唽鏃跺け鏁堛€?      if (!fallbackRows || fallbackRows.albumId !== albumId || skip === 0 || skip >= fallbackRows.rows.length) {
        fallbackRows = {
          albumId,
          rows: queryAndroidRows(pa, resolver, imagesUri, selection, args, 'date_added DESC', ANDROID_COLUMNS_PAGE),
        };
      }
      return slicePage(fallbackRows.rows, skip, want);
    },

    /**
     * 鐢ㄦ枃浠跺悕鍙嶆煡涓€鏉¤祫婧?鈥斺€?銆岀郴缁熷彧缁欎簡涓存椂鍓湰銆嶆椂鐨勬壘鍥炶矾寰勩€?     *
     * 鍏堟寜 `_display_name + _size` 鏌ワ紙涓や釜涓€璧风敤锛屾墠涓嶄細鍦ㄤ竴鍫嗗悓鍚?     * `IMG_0001.jpg` 閲岃閿欏紶锛夛紱鏌ヤ笉鍒板啀鏀惧鍒板彧鎸夊悕瀛楋紝涓?*鍙鍞竴鍛戒腑**锛?     * 鍑虹幇涓ゆ潯鍚屽悕鏃跺畞鍙斁寮冨洖鏌ワ紝涔熶笉鑳借祵涓€寮?鈥斺€?璧岄敊鐨勫悗鏋滄槸鎶婄敤鎴风殑
     * A 鐓х墖褰撴垚 B 浼犱笂鍘伙紝鑰屼笖鐪嬩笉鍑烘潵銆?     *
     * 杩欓噷鐨勩€屽彧鍙?4 鏉°€嶅湪 JS 閲屽垏锛屼笉鍐嶅線 sortOrder 閲屽 `LIMIT 4`锛?     * 鏈満锛堝皬绫?M2105K81AC / Android 13锛夌殑 MediaProvider 鐩存帴鎷掓帀甯?LIMIT
     * 鐨?sortOrder锛屾暣鏉℃煡璇㈡姏閿欙紝鍥炴煡姘歌繙杩斿洖 0 鏉°€?     */
    async findByName(name, size) {
      const pa = plusA();
      const { resolver, imagesUri } = ensureRefs();
      const exact = size && size > 0;
      const selection = exact ? '_display_name = ? AND _size = ?' : '_display_name = ?';
      const args = exact ? [name, size] : [name];
      const rows = queryAndroidRows(pa, resolver, imagesUri, selection, args, 'date_added DESC').slice(0, 4);
      if (rows.length === 1) return rows[0];
      if (rows.length > 1 && exact) return rows[0]; // 鍚嶅瓧涓庡ぇ灏忛兘瀵逛笂浜嗭紝鍙栨渶鏂扮殑涓€鏉?      return null;
    },

    async assetSize(assetId) {
      const pa = plusA();
      const { resolver, uri: Uri } = ensureRefs();

      // 鍏堥棶鏂囦欢绯荤粺锛歚_data` 璺緞 + File.length() 鏄渶鐩存帴銆佷篃鏈€涓嶅彲鑳借
      // provider 鍙傛暟鍖归厤闂鍧戞帀鐨勪竴鏉★紙鐪熸満涓?MediaStore 鏌ヨ杩欐潯璺嬁涓嶅埌闀垮害锛?      const knownPath = pathById.get(assetId);
      if (knownPath) {
        const byFile = fileLengthOf(pa, knownPath);
        if (byFile > 0) return byFile;
      }
      // 鎸ㄥ紶琛ㄦ煡鐪熷疄澶у皬銆?      //
      // 杩欓噷鍘熸潵鍙煡 images 琛ㄣ€傝棰戙€侀煶棰戜簬鏄嬁鍒?0锛岃€?createMediaSource.stat
      // 鎶?0 褰撴垚銆屾簮宸叉秷澶便€嶏紙閭ｄ釜鍒ゆ柇鏈韩娌￠敊锛氳祫婧愮湡琚垹鏃剁郴缁熺‘瀹炶繑鍥?0锛夛紝
      // 缁撴灉灏辨槸鐩稿唽閲屾槑鏄庤繕鍦ㄧ殑瑙嗛锛屼笂浼犳椂琚姤鎴愩€屾簮鏂囦欢宸蹭笉瀛樺湪銆嶃€?      //
      // 鏌ヨ褰㈠紡鍒绘剰涓庛€屽垪鐩稿唽銆嶉偅鏉?*鍚屼竴鏉￠€氳矾**锛坰election 甯?`?` + 闈炵┖ args
      // + 闈炵┖ sortOrder锛夛細閭ｆ潯鍦ㄧ湡鏈轰笂宸茬粡璇佹槑鑳借窇閫氾紝鑰屽師鏉ヨ繖濂楀崟鐙啓鐨?      // `query(uri, ['_size'], null, null, null)` 鎭掕繑鍥?0 鈥斺€?涓変釜 null 鍙傛暟浼氳
      // plus.android 鍖归厤涓嶅埌閲嶈浇銆佸紓甯歌鍚炴垚绌?cursor锛岀棁鐘舵槸姣忓紶鐓х墖閮借鍒ゆ垚
      // 銆屾簮鏂囦欢宸蹭笉瀛樺湪銆嶃€?      for (const raw of assetContentUris(assetId)) {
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
        '鐩稿唽澶у皬',
        new Error(`MediaStore 閲屾壘涓嶅埌 ${assetId} 鐨勫ぇ灏忥紙images/video/file/audio 鍥涘紶琛ㄩ兘鏌ヨ繃浜嗭級`),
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
      note: '閫氳繃 PhotoKit 鏋氫妇鐩稿唽銆傝瀛楄妭闇€瑕佸厛鎶婅祫婧愬鍑哄埌 App 娌欑洅锛堜复鏃跺崰鐢ㄤ笌鏂囦欢绛夊ぇ鐨勭┖闂达級銆?,
    }),

    async ensurePermission() {
      const pi = plusI();
      try {
        const lib = pi.importClass('PHPhotoLibrary') as { authorizationStatus(): number; requestAuthorization(a: (s: number) => void): void };
        // 3 = PHAuthorizationStatusAuthorized锛? = Limited锛坕OS 14+ 鏈夐檺鐩稿唽锛屼篃鑳界敤锛?        const st = Number(lib.authorizationStatus());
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
        const title = String(pi.invoke(c, 'localizedTitle') ?? '鏈懡鍚嶇浉鍐?);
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
      // PhotoKit 涓嶆敮鎸?SQL 寮忓垎椤碉紝鍙兘鏁翠綋鍙栧洖鍐嶅垏鐗囥€?      // 瀵逛釜浜虹浉鍐岋紙鍑犱竾鏉★級杩欎釜鏁扮粍鍦ㄥ唴瀛橀噷鏄彲浠ユ帴鍙楃殑锛?      // 鐪熸鐨勫唴瀛樺帇鍔涙潵鑷缉鐣ュ浘锛岃€岃繖閲屽彧鎷垮厓鏁版嵁銆?      const collection = handles.get(albumId);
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
          'iOS 鐩稿唽璇诲瓧鑺傞摼璺皻鏈墦閫氾細杩欎釜璧勬簮杩樻病鏈夊鍑哄埌鏈満銆? +
            '褰撳墠鐗堟湰 iOS 涓嶆敮鎸佺洿鎺ュ浠芥暣涓浉鍐岋紝璇锋敼鐢ㄣ€岄€夋嫨骞剁珛鍗冲浠姐€嶃€?,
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
      // kCFURLFileSizeKey 瑕佹嬁鐪熷疄鏂囦欢鎵嶅噯锛屾墍浠ュ厛纭繚宸插鍑?      const path = tempPaths.get(assetId);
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
    '銆屾壂鎻忕浉鍐屻€嶉渶瑕佺郴缁熺骇鐨勭浉鍐岃闂細Android 璧?MediaStore锛宨OS 璧?PhotoKit銆? +
      '缃戦〉鐗堟病鏈夎繖涓兘鍔涳紝鍙兘鐢ㄣ€岄€夋嫨骞剁珛鍗冲浠姐€嶃€?,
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
          // 杩囨护瑕佸湪**鏋氫妇闃舵**鍋氾紝涓嶈兘绛夋帓瀹屽簭鍐嶆护 鈥斺€?          // 鐢ㄦ埛瑕佹槸鎶?20 涓囧紶缂╃暐鍥鹃兘璇昏繘鏉ュ啀绛涙帀锛屽唴瀛樺凡缁忕垎浜?          const decision = shouldSkip(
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
  // 鍙媶鍘熷濯掍綋瀛楄妭銆備笂浼犲垎鐗囥€佸姞瀵嗗抚鍜屾柇鐐逛綅鍥句粛鎸夊悇鑷師鏉ョ殑杈圭晫澶勭悊銆?  const maxRead = 128 * 1024;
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

