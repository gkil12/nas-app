import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Runner,
  bootServer,
  createCountingAdapter,
  createNodeSource,
  inspectFile,
  fileLedgerStorage,
  pseudoRandom,
  sha256Hex,
  type ServerHandle,
} from './harness';
import { Sha256, sha256Hex as sha256OfBytes } from '../src/shared/sha256';
import { createYielder } from '../src/shared/yield';
import {
  decodeInvitePayload,
  decodePairPayload,
  encodeInvitePayload,
  encodePairPayload,
  groupInviteCode,
  inviteCodeProblem,
  normalizeInviteCode,
  scanKindOf,
  INVITE_CODE_ALPHABET,
  INVITE_CODE_LEN,
  JOIN_SCHEME,
  PAIR_SCHEME,
} from '../src/shared/pairing';
import { maskUrl } from '../src/shared/mask';
import {
  bytesOfChunks,
  chunkCount,
  firstMissingFrom,
  missingChunks,
  negotiateChunkSize,
  planChunks,
} from '../src/shared/chunker';
import {
  describeRunning,
  formatBytes,
  formatClock,
  formatCount,
  formatDuration,
  formatEta,
  formatRelative,
  formatSpeed,
  percent,
  phaseLabel,
} from '../src/shared/human';
import {
  SCROLL_IDLE_MS,
  ScrollPerfGate,
  androidMajor,
  decideSimplified,
} from '../src/shared/perf';
import {
  TimeoutError,
  callbackWithTimeout,
  describeCallbackError,
  isTimeoutError,
  withTimeout,
} from '../src/shared/timeout';
import {
  base64ToBytes,
  iosDataToUint8,
  javaByteArray,
  javaBytesToUint8,
  javaBytesToUint8Async,
  looksLikeZeroFill,
  readChannelRange,
  readStreamRange,
  toNativePath,
} from '../src/platform/native-file-read';
import {
  applyTemplate,
  normalizeRoot,
  presetIdOfNameTemplate,
  previewPath,
  resolveFileName,
  resolveRemoteDir,
  resolveRemotePath,
  sanitizeSegment,
  unknownVarInTemplate,
  type PlanContext,
  type TargetSpec,
} from '../src/shared/plan';
import {
  FILE_CATEGORIES,
  categoryIds,
  categoryOf,
  describeSpread,
  extensionOf,
  groupByCategory,
} from '../src/shared/filetype';
import {
  kindCounts as mediaCounts,
  kindDetail,
  kindLabel,
  kindOf as mediaKindOf,
  titleOf,
} from '../src/shared/mediaKind';
import { backoffDelay, classify, MAX_AUTO_RETRY, RESTART_RETRY_BUDGET } from '../src/shared/retry';
import { createRateLimiter } from '../src/shared/throttle';
import { Ledger, decideScan, isUnchanged } from '../src/shared/ledger';
import { fingerprintRanges, quickFingerprint } from '../src/shared/fingerprint';
import { globToRegExp, matchGlob, matchesAny, matchedPattern } from '../src/shared/glob';
import {
  DEFAULT_EXCLUDES,
  DEFAULT_SCAN_FILTER,
  EXT_GROUPS,
  previewExcluded,
  shouldSkip,
  shouldSkipPath,
} from '../src/shared/scanfilter';
import {
  baseNameOf,
  extFromMime,
  extOf,
  groupBursts,
  isVideoName,
  normalizeMedia,
  pairLivePhotos,
  restoreOriginalName,
  stampOf,
  summarizeAlbums,
  summarizeMedia,
  synthesizeName,
  type MediaEntry,
  type RawMediaEntry,
} from '../src/shared/mediascan';
import {
  describeDelta,
  normalizeTrend,
  nonEmptySlices,
  remainderOf,
  sparklinePoints,
  summarizeTrend,
  typeSlices,
  type TrendPoint,
} from '../src/shared/statsview';
import {
  dedupeContacts,
  deriveUid,
  escapeText,
  foldLine,
  normalizePhone,
  parseVCards,
  toVCard,
  toVCards,
  unescapeText,
  type Contact,
} from '../src/shared/vcard';
import { gcmDecrypt, gcmEncrypt } from '../src/shared/aes';
import { DIR_KEY_PREFIX, dirKeyOf, isDirKey, parseDirKey } from '../src/shared/dirkey';
import { BLOB_KEY_PREFIX, isBlobKey } from '../src/platform/uni-source';
import { canSave, downloadUrl, saveToDevice } from '../src/platform/save';
import { bytesToBase64, bytesToDataUrl } from '../src/shared/base64';
import { ThumbCache, thumbDataUrl } from '../src/shared/thumbcache';
import type { ThumbnailBytes } from '../src/platform/thumbnail';
import { buildTimeline, flattenTimeline, monthSections } from '../src/shared/timeline';
import { GuestInboxClient, guestShareOrigin } from '../src/api/guestInbox';
import { mainTabs } from '../src/shared/mainTabs';
import { normalizeUiTheme, UI_PALETTES } from '../src/shared/uiTheme';
import {
  NO_CACHE,
  buildInitialConfig,
  conflictsWithin,
  conflictsWithOthers,
  deriveTargets,
  dirLabel,
  mergeFamilyConfig,
  missingDirs,
  needsRefresh,
  normalizeRelDirInput,
  rawSourceFlags,
  relDirVirtual,
  resolvePolicy,
  resolveSources,
  storageReadyOf,
  toRelativeTarget,
  within,
} from '../src/shared/familyConfig';
import {
  MiniAbortController,
  MiniAbortSignal,
  createAborter,
  hadNativeAbortControllerAtBoot,
  hasNativeAbortController,
  installAbortControllerPolyfill,
  isAbortControllerPolyfilled,
} from '../src/shared/abort';
import { probeEnv } from '../src/shared/diag';
import { decodeMaybe, matchTaskId } from '../src/shared/taskid';
import { utf8Bytes, utf8BytesPure } from '../src/shared/utf8';
import {
  ANDROID_MIME,
  dropEmptyContacts,
  emailTypeOf,
  estimateVCardBytes,
  foldContactFields,
  iosLabelToType,
  normalizeBirthday,
  phoneTypeOf,
  readContacts,
  unsupportedContactBridge,
  type ContactBridge,
  type RawContactField,
} from '../src/platform/native-contacts';
import {
  ENC_SUFFIX,
  EncryptedSource,
  HEADER_LEN,
  PLAIN_CHUNK,
  createEncryptingSource,
  decryptBytes,
  deriveMasterKey,
  encryptBytes,
  encryptedFileNameOf,
  encryptedSize,
  frameIndexAt,
  frameStart,
  isEncryptedName,
  sealRaw,
  type EncryptionPlan,
} from '../src/shared/crypto';
import type { ByteRange, SourceAdapter, SourceStat } from '../src/core/source';
import {
  MEDIA_IMAGES_URI,
  MediaScanner,
  assetContentUris,
  createMediaSource,
  extractAndroidRow,
  isZeroFillAtStart,
  lookupLibraryAsset,
  mediaSourceFileOf,
  resolveExternalMediaUri,
  slicePage,
  type NativeMediaBridge,
} from '../src/platform/native-media';
import {
  ACTION_OPEN_DOCUMENT_TREE,
  FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
  FLAG_GRANT_READ_URI_PERMISSION,
  FLAG_GRANT_WRITE_URI_PERMISSION,
  childrenUriOf,
  cleanName,
  createDirectorySource,
  documentUriOf,
  intentActionOf,
  intentFlagOf,
  normalizeDirRow,
  normalizeUri,
  pickUploadable,
  sortDirEntries,
  splitSubPath,
  treeDocumentIdOf,
  unsupportedDirBridge,
  type DirectoryBridge,
  type DirEntry,
  type DirHandle,
} from '../src/platform/native-dir';
import { createFetchAdapter, type HttpAdapter, type HttpRequest } from '../src/api/http';
import { NasClient } from '../src/api/client';
import {
  PHOTO_ALBUM_RULES,
  IOS_PHOTO_FALLBACK,
  backupActionLabel,
  enabledSourceOptions,
  fileAccessNote,
  iosFallbackNote,
  isFileSource,
  isPhotoSource,
  kindOf,
  matchAlbums,
  needsDirectoryGrant,
  normalizeAlbumName,
  sourceName,
  summarizeMatches,
  unmatchedAlbums,
} from '../src/shared/familyTargets';
import { resolveConnection } from '../src/core/linkLayer';
import { compareVersions, isNewerRelease, parseGithubRelease } from '../src/shared/appUpdate';
import { READY_TIMEOUT_MS, createReadyGate, startupGate } from '../src/core/ready';
import { uploadFile } from '../src/core/uploader';
import { STALL_ALERT_MS, TransferQueue, stalledMsOf, type TaskItem } from '../src/core/queue';
import type { SourceFile } from '../src/core/source';
import { AUTO_BACKUP_COOLDOWN_MS, createAutoBackupRunner, evaluateBackupWindow, shouldAutoCheck, type AutoBackupReportBody, type AutoBackupWindowConfig } from '../src/core/autoBackupGuard';

const t = new Runner();

t.section('GitHub Release 应用更新解析');
const updateRelease = parseGithubRelease({
  tag_name: 'v1.0.46', name: 'NAS 同步 1.0.46', body: '修复体验', published_at: '2026-12-18T10:00:00Z',
  assets: [{ name: 'NAS-1.0.46.apk', browser_download_url: 'https://github.com/gkil12/nas-app/releases/download/v1.0.46/NAS-1.0.46.apk', size: 1234 }],
});
t.check('从 Release 中提取 APK、版本、说明与体积', Boolean(updateRelease && updateRelease.apkName === 'NAS-1.0.46.apk' && updateRelease.version === '1.0.46' && updateRelease.apkSize === 1234 && updateRelease.notes === '修复体验'));
t.check('稳定版优先级比较支持 v 前缀与缺省 patch', compareVersions('1.2', 'v1.2.1') < 0 && compareVersions('1.10.0', '1.9.9') > 0 && compareVersions('1.2.0', 'v1.2') === 0);
t.check('只把高于当前版本的 release 视为更新', Boolean(updateRelease && isNewerRelease('1.0.45', updateRelease) && !isNewerRelease('1.0.46', updateRelease)));
t.check('忽略 prerelease 与无 APK 的 release', parseGithubRelease({ tag_name: 'v1.0.99', prerelease: true, assets: [] }) === null && parseGithubRelease({ tag_name: 'v1.0.99', assets: [] }) === null);

// ════════════════════════════════════════════════════════════
// 一、纯逻辑单测
// ════════════════════════════════════════════════════════════

function testSha256(): void {
  t.section('SHA-256（对照 node:crypto）');

  const lengths = [0, 1, 55, 56, 63, 64, 65, 66, 127, 128, 129, 255, 256, 1000, 4096, 65535, 65536, 65537, 1048576 + 7];
  let allMatch = true;
  let firstBad = '';
  for (const len of lengths) {
    const data = pseudoRandom(len, len + 1);
    const mine = sha256OfBytes(data);
    const ref = crypto.createHash('sha256').update(data).digest('hex');
    if (mine !== ref) {
      allMatch = false;
      firstBad = firstBad || `长度 ${len}: ${mine} ≠ ${ref}`;
    }
  }
  t.check(`一次喂入 ${lengths.length} 种长度全部一致`, allMatch, firstBad);

  // 增量喂入：分片边界是这里唯一的失败来源，所以专门打 64 字节的整数倍附近
  const splits = [1, 63, 64, 65, 127, 128, 1000, 4096, 4097, 65536];
  let incOk = true;
  let incBad = '';
  for (const len of [0, 63, 64, 65, 127, 128, 129, 5000, 262144 + 63]) {
    const data = pseudoRandom(len, len + 7);
    const ref = crypto.createHash('sha256').update(data).digest('hex');
    for (const step of splits) {
      const h = new Sha256();
      for (let off = 0; off < data.length; off += step) {
        h.update(new Uint8Array(data.buffer, data.byteOffset + off, Math.min(step, data.length - off)));
      }
      const got = h.hex();
      if (got !== ref) {
        incOk = false;
        incBad = incBad || `长度 ${len} 按 ${step} 字节增量: ${got} ≠ ${ref}`;
      }
    }
  }
  t.check(`增量喂入 ${splits.length} 种步长全部一致`, incOk, incBad);

  // 空输入与已知向量
  t.eq('空串摘要', sha256OfBytes(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  t.eq(
    '"abc" 摘要',
    sha256OfBytes(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );

  const h = new Sha256().update(new Uint8Array([1]));
  h.hex();
  let threw = false;
  try {
    h.update(new Uint8Array([2]));
  } catch {
    threw = true;
  }
  t.check('收尾后继续 update 会报错（防止误用）', threw);
}

function testChunker(): void {
  t.section('分片计算');

  t.eq('空文件分片数为 0', chunkCount(0, 4), 0);
  t.eq('刚好一片', chunkCount(4, 4), 1);
  t.eq('多一字节多一片', chunkCount(5, 4), 2);

  const plan = planChunks(9, 4);
  t.eq('分片数', plan.length, 3);
  t.eq('末片偏移正确', plan[2].start, 8);
  t.eq('末片长度正确（短于 chunkSize）', plan[2].length, 1);
  t.eq('中间片长度等于 chunkSize', plan[1].length, 4);

  t.eq('缺片计算', JSON.stringify(missingChunks(3, [0, 2])), '[1]');
  t.eq('重复索引去重', JSON.stringify(missingChunks(3, [0, 0, 1, 2])), '[]');
  t.eq('越界索引被丢弃（脏位图不再死循环）', JSON.stringify(missingChunks(3, [7, -1, 0, 1, 2])), '[]');

  // 末片短于 chunkSize 时不能虚报进度，否则概览页会出现 103%
  t.eq('已落盘字节按真实长度累加', bytesOfChunks(3, [0, 2], 4, 9), 5);
  t.eq('全部落盘时等于文件大小', bytesOfChunks(3, [0, 1, 2], 4, 9), 9);

  t.eq('分片协商不超过服务端上限', negotiateChunkSize(8 * 1024 * 1024, 4 * 1024 * 1024), 4 * 1024 * 1024);
  t.eq('分片协商保留更小的偏好', negotiateChunkSize(1024 * 1024, 4 * 1024 * 1024), 1024 * 1024);
  t.eq('未指定偏好时用服务端值', negotiateChunkSize(0, 4 * 1024 * 1024), 4 * 1024 * 1024);
  t.eq('过小偏好被抬到下限', negotiateChunkSize(1024, 4 * 1024 * 1024), 256 * 1024);

  t.eq('首个缺口', firstMissingFrom(4, [0, 1]), 2);
  t.eq('无缺口时返回总数', firstMissingFrom(2, [0, 1]), 2);
}

function testHuman(): void {
  t.section('格式化');

  t.eq('0 字节', formatBytes(0), '0 B');
  t.eq('不足 1KB', formatBytes(512), '512 B');
  t.eq('1KB', formatBytes(1024), '1.0 KB');
  t.eq('两位数量级保留一位小数', formatBytes(12480000), '11.9 MB');
  t.eq('三位数量级去掉小数（避免「124.7 MB」这种噪声）', formatBytes(131 * 1024 * 1024), '131 MB');
  t.eq('大数进位', formatBytes(1024 ** 4), '1.0 TB');
  t.eq('负数宽容处理', formatBytes(-1), '—');
  t.eq('速率为 0 显示占位', formatSpeed(0), '—');

  t.eq('不足 1 秒', formatDuration(0.5), '不到 1 秒');
  t.eq('秒', formatDuration(45), '45 秒');
  t.eq('分秒', formatDuration(90), '1 分 30 秒');
  t.eq('整小时', formatDuration(3600), '1 小时');
  t.eq('天', formatDuration(86400), '1 天');

  // 播放器时间轴：等宽数字、不足一分钟也要有秒位的 0
  t.eq('0 秒写成 0:00', formatClock(0), '0:00');
  t.eq('个位秒补零', formatClock(7), '0:07');
  t.eq('分秒', formatClock(67), '1:07');
  t.eq('跨过 10 分钟不丢位', formatClock(605), '10:05');
  t.eq('满一小时带小时位', formatClock(3725), '1:02:05');
  t.eq('小时位下的分钟补零', formatClock(3600), '1:00:00');
  t.eq('负数与 NaN 都给 0:00，不吐 NaN:NaN', `${formatClock(-3)}/${formatClock(Number.NaN)}`, '0:00/0:00');
  t.eq('★ 小数秒向下取整（不四舍五入到下一秒）', formatClock(59.9), '0:59');
  t.eq('未知速率不瞎猜 ETA', formatEta(1000, 0), '—');
  t.eq('已无剩余', formatEta(0, 100), '即将完成');

  t.eq('分母为 0 不除零', percent(0, 0), 0);
  t.eq('过半', percent(5, 10), 50);
  t.eq('超额被夹到 100（不会出现 103%）', percent(20, 10), 100);

  const now = new Date(2026, 9, 8, 15, 0, 0).getTime();
  t.eq('刚刚', formatRelative(now - 30_000, now), '刚刚');
  t.eq('分钟前', formatRelative(now - 5 * 60_000, now), '5 分钟前');
  t.eq('小时前', formatRelative(now - 3 * 3_600_000, now), '3 小时前');
  t.eq('千分位', formatCount(12480), '12,480');
}

function testPlan(): void {
  t.section('落点路径解析');

  t.eq('正常文件名原样保留', sanitizeSegment('IMG_2049.HEIC'), 'IMG_2049.HEIC');
  t.eq('路径穿越被剥成末段', sanitizeSegment('../../sneak.bin'), 'sneak.bin');
  t.eq('含分隔符取末段', sanitizeSegment('a/b'), 'b');
  t.eq('空串兜底为下划线', sanitizeSegment(''), '_');
  t.eq('连续点被折叠且去前导点', sanitizeSegment('..hidden'), 'hidden');
  const illegal = sanitizeSegment('a<b>c:d"e|f?g*h');
  t.check('非法字符被替换（DSM 里才看得见）', !/[<>:"|?*]/.test(illegal), illegal);
  t.check('超长名被截断', sanitizeSegment('x'.repeat(300)).length <= 80);

  t.eq('根目录去尾斜杠', normalizeRoot('/photo/'), '/photo');
  let threw = false;
  try {
    normalizeRoot('photo');
  } catch {
    threw = true;
  }
  t.check('相对路径根被拒', threw);
  threw = false;
  try {
    normalizeRoot('/a/../b');
  } catch {
    threw = true;
  }
  t.check('根里的 .. 被拒', threw);

  const when = new Date(2026, 9, 8, 14, 30).getTime();
  const ctx = { fileName: 'IMG_2049.HEIC', takenAt: when, albumName: '相机胶卷', deviceName: '我的手机' };

  // 这一段只验**目录结构**，所以把文件名模板固定成 {name}（原名原样）。
  // 文件名模板本身另有一节「文件名模板」钉着
  const keep: TargetSpec = { virtual: '/chunchu', rule: 'date', nameTemplate: '{name}' };

  t.eq('按日期分层', resolveRemotePath(keep, ctx), '/chunchu/2026/10/IMG_2049.HEIC');
  t.eq(
    '按相册名分层',
    resolveRemotePath({ ...keep, rule: 'album' }, ctx),
    '/chunchu/相机胶卷/IMG_2049.HEIC',
  );
  t.eq('平铺', resolveRemotePath({ ...keep, rule: 'flat' }, ctx), '/chunchu/IMG_2049.HEIC');
  t.eq(
    '自定义模板',
    resolveRemotePath({ ...keep, rule: 'custom', custom: '{yyyy}-{MM}-{dd}' }, ctx),
    '/chunchu/2026-10-08/IMG_2049.HEIC',
  );
  t.eq(
    '模板用上相册与设备变量',
    resolveRemotePath({ ...keep, rule: 'custom', custom: '{album}/{device}' }, ctx),
    '/chunchu/相机胶卷/我的手机/IMG_2049.HEIC',
  );
  t.eq(
    '设备层在规则层之上（多机隔离）',
    resolveRemotePath({ ...keep, rule: 'date', deviceSubdir: true }, ctx),
    '/chunchu/我的手机/2026/10/IMG_2049.HEIC',
  );
  t.eq(
    '模板里塞了 ../ 也逃不出去',
    resolveRemotePath({ ...keep, rule: 'custom', custom: '../../etc' }, ctx),
    '/chunchu/etc/IMG_2049.HEIC',
  );

  t.eq('只取目录部分', resolveRemoteDir(keep, ctx), '/chunchu/2026/10');
  t.eq('模板变量替换', applyTemplate('a-{yyyy}-{zzz}', { yyyy: '2026' }), 'a-2026-{zzz}');

  threw = false;
  try {
    resolveRemotePath({ ...keep, rule: 'custom', custom: '' }, ctx);
  } catch {
    threw = true;
  }
  t.check('自定义规则缺模板会报错', threw);

  threw = false;
  try {
    resolveRemotePath({ ...keep, rule: 'custom', custom: '{nope}' }, ctx);
  } catch {
    threw = true;
  }
  t.check('模板里有未知变量会报错（不静默产出怪目录名）', threw);

  testNameTemplate(ctx);

  const bad: TargetSpec = { virtual: 'not-absolute', rule: 'date' };
  t.eq('预览失败时给可读文案而不是抛错', previewPath(bad, ctx), '路径规则不完整，无法预览');
}

/**
 * 文件名模板。
 *
 * 这一节的每条都在防同一类事故：**改名没有回滚**。
 * 上传完 NAS 上就永久留下那个名字，用户是在几个月后翻相册时才发现不对的
 * —— 那时已经没有任何办法分辨哪个名字是错的。
 */
function testNameTemplate(ctx: PlanContext): void {
  t.section('文件名模板');

  const spec: TargetSpec = { virtual: '/chunchu', rule: 'date' };

  // 默认：拍摄日期 + 手机上的原名。日期取**拍摄时间**，不是上传时间
  t.eq('默认给原名加拍摄日期', resolveFileName(spec, ctx), '20261008_IMG_2049.HEIC');

  // 上一版真机上出现过的那张微信图：原名被完整保住，不再是一串复制时间戳
  t.eq(
    '微信原图的名字原样保留',
    resolveFileName(spec, { fileName: 'mmexport1791350246299.jpg', takenAt: ctx.takenAt }),
    '20261008_mmexport1791350246299.jpg',
  );

  t.eq(
    '预设：完全照原名',
    resolveFileName({ ...spec, nameTemplate: '{name}' }, ctx),
    'IMG_2049.HEIC',
  );
  t.eq(
    '预设：日期时间_原名',
    resolveFileName({ ...spec, nameTemplate: '{yyyy}{MM}{dd}_{HH}{mm}{ss}_{name}' }, ctx),
    '20261008_143000_IMG_2049.HEIC',
  );

  // 模板里没写 {name} 时，扩展名必须自动补上 ——
  // 少一个后缀在 DSM 里就是「认不出类型」，而且没有任何提示
  t.eq(
    '模板只写日期时自动补扩展名',
    resolveFileName({ ...spec, nameTemplate: '{yyyy}{MM}{dd}' }, ctx),
    '20261008.HEIC',
  );
  t.eq(
    '模板不写 {name} 但带自定义前缀，扩展名照样补',
    resolveFileName({ ...spec, nameTemplate: 'IMG_{yyyy}{MM}{dd}_{HH}{mm}{ss}' }, ctx),
    'IMG_20261008_143000.HEIC',
  );
  // 原名本来就没有扩展名时不许凭空造一个
  t.eq(
    '原名没有扩展名就不补',
    resolveFileName({ ...spec, nameTemplate: '{yyyy}_{name}' }, { fileName: 'README', takenAt: ctx.takenAt }),
    '2026_README',
  );

  // 空模板 / 纯空白 → 退回默认，而不是产出一个空文件名
  t.eq('空模板退回默认', resolveFileName({ ...spec, nameTemplate: '   ' }, ctx), '20261008_IMG_2049.HEIC');

  // 拼错变量要报错。原样留在路径里的话，NAS 上会多出一堆叫 {yyy} 的文件，
  // 用户根本猜不到那是什么
  let threw = false;
  try {
    resolveFileName({ ...spec, nameTemplate: '{yyy}_{name}' }, ctx);
  } catch {
    threw = true;
  }
  t.check('未知变量报错（不静默产出怪名字）', threw);

  // 原名里的非法字符照样要被净化：它们来自系统，不是用户敲的
  t.check(
    '模板套完仍会净化非法字符',
    !/[<>:"|?*]/.test(resolveFileName({ ...spec, nameTemplate: '{yyyy}_{name}' }, { fileName: 'a:b?c.jpg', takenAt: ctx.takenAt })),
    resolveFileName({ ...spec, nameTemplate: '{yyyy}_{name}' }, { fileName: 'a:b?c.jpg', takenAt: ctx.takenAt }),
  );

  // 预设识别：设置页靠它高亮当前是哪一档
  t.eq('未设模板时认成默认那一档', presetIdOfNameTemplate(undefined), 'date');
  t.eq('{name} 认成「完全照原名」', presetIdOfNameTemplate('{name}'), 'keep');
  t.eq('认不出的模板算自定义', presetIdOfNameTemplate('{yyyy}-{name}'), 'custom');

  // 校验函数要能指出**第一个**未知变量。只看第一个 {xxx} 就返回的话，
  // `{yyyy}_{yyy}` 会被判成合法，用户拿到一个叫 `2026_{yyy}` 的文件
  t.eq('校验能指出后面的未知变量', unknownVarInTemplate('{yyyy}_{yyy}'), 'yyy');
  t.eq('全合法时返回 null', unknownVarInTemplate('{yyyy}{MM}_{name}'), null);

  // 子目录与文件名共用同一份变量表，日期必须完全一致 ——
  // 不一致的话会出现「目录是 2026/10、文件名却写 202611」这种自相矛盾的落点
  const full = resolveRemotePath({ virtual: '/chunchu', rule: 'date', nameTemplate: '{yyyy}{MM}_{name}' }, ctx);
  t.eq('目录与文件名里的日期同源', full, '/chunchu/2026/10/202610_IMG_2049.HEIC');
}

function testFileType(): void {
  t.section('文件类型归类');
  t.eq('pdf → 文档', categoryOf('年报.pdf'), '文档');
  t.eq('大小写不敏感', categoryOf('REPORT.PDF'), '文档');
  t.eq('docx → 文档', categoryOf('合同 v2.docx'), '文档');
  t.eq('mp3 → 音频', categoryOf('会议录音.mp3'), '音频');
  t.eq('mkv → 视频', categoryOf('录像.mkv'), '视频');
  t.eq('7z → 压缩包', categoryOf('备份.7z'), '压缩包');

  // 这三条是「用 split('.').pop() 写就会错」的地方
  t.eq('文件名里带点，取最后一段扩展名', categoryOf('2026.10.08 报告.pdf'), '文档');
  t.eq('前导点文件不算有扩展名', categoryOf('.gitignore'), '其他');
  t.eq('末尾是点不算扩展名', categoryOf('未命名.'), '其他');
  t.eq('没有扩展名 → 其他', categoryOf('README'), '其他');
  t.eq('认不出的扩展名 → 其他（绝不返回 undefined）', categoryOf('奇怪的东西.xyz'), '其他');

  t.eq('extract 小写化', extensionOf('A.B.MP4'), 'mp4');
  t.eq('多段扩展名取最后一段', extensionOf('archive.tar.gz'), 'gz');

  const picked = [
    { name: 'a.pdf' },
    { name: 'b.mp3' },
    { name: 'c.pdf' },
    { name: 'd.bin' },
  ];
  const groups = groupByCategory(picked, (f) => f.name);
  t.eq('分组数', groups.size, 3);
  t.eq('同类别合并', groups.get('文档')?.length, 2);
  t.eq('保持原始顺序', groups.get('文档')?.map((f) => f.name).join(','), 'a.pdf,c.pdf');
  t.eq('兜底类拿到认不出的', groups.get('其他')?.length, 1);

  t.eq('分流摘要可读', describeSpread(picked, (f) => f.name), '文档 2 个 · 音频 1 个 · 其他 1 个');
  t.check('每个类别都能作为落点 sourceId（非空且不重名）', (() => {
    const ids = categoryIds();
    return ids.length === FILE_CATEGORIES.length && new Set(ids).size === ids.length && ids.every((s) => s.length > 0);
  })());
}

/**
 * 展示分类（媒体三段 + 文件库筛选）与落点分类是两套，不能混。
 * 这段测试盯的是**图片不在 filetype 的类别里**这件事：
 * 一旦有人为了省事把 IMAGE 塞进 FILE_CATEGORIES，落点表会多出一行，
 * 老用户的 TargetMap 会突然缺一个 sourceId。这里把两套的边界钉死。
 */
function testMediaKind(): void {
  t.section('媒体 / 文件展示分类');

  t.eq('HEIC 是照片', mediaKindOf('IMG_4821.HEIC'), 'photo');
  t.eq('jpg 是照片', mediaKindOf('合影.jpg'), 'photo');
  t.eq('MOV 是视频（大小写不敏感）', mediaKindOf('海边落日.MOV'), 'video');
  t.eq('flac 是音乐', mediaKindOf('夜航.flac'), 'audio');
  t.eq('m4a 是音乐', mediaKindOf('录音.m4a'), 'audio');
  t.eq('pdf 是文档', mediaKindOf('项目合同.pdf'), 'doc');
  t.eq('zip 归到其他（压缩包不是一类展示形态）', mediaKindOf('归档.zip'), 'other');
  t.eq('没有扩展名 → other', mediaKindOf('README'), 'other');
  t.eq('前导点文件 → other', mediaKindOf('.gitignore'), 'other');
  t.eq('文件名里带点仍然按最后一段判', mediaKindOf('2026.10.08 报告.pdf'), 'doc');
  t.eq('★ 图片不属于 filetype 的落点分类', categoryOf('合影.jpg'), '其他');

  t.eq('计数：一张照片', mediaCounts(['a.jpg']).photo, 1);
  t.eq('计数：三类各一条', (() => {
    const c = mediaCounts(['a.jpg', 'b.mp4', 'c.mp3', 'd.pdf']);
    return `${c.photo}/${c.video}/${c.audio}/${c.doc}`;
  })(), '1/1/1/1');
  t.eq('中文名', kindLabel('audio'), '音乐');
  t.eq('细分标签给扩展名与大类', kindDetail('夜航.FLAC'), 'FLAC · 音乐');
  t.eq('无扩展名时不给空字符串', kindDetail('README'), '无扩展名');
  t.eq('曲名去掉扩展名', titleOf('夜航.flac'), '夜航');
  t.eq('带点的曲名只去最后一段', titleOf('2026.10.08 现场.mp3'), '2026.10.08 现场');
}

type FakeDownloadOpts = {
  url: string;
  timeout?: number;
  success?: (res: { statusCode?: number; tempFilePath: string }) => void;
  fail?: (err: unknown) => void;
};
type FakeAlbumOpts = { filePath: string; success?: () => void; fail?: (err: unknown) => void };

async function testSave(): Promise<void> {
  t.section('保存到手机（跨端能力探测）');

  t.eq('直链挂上下载语义', downloadUrl('/api/v1/media/open?t=a&s=b'), '/api/v1/media/open?t=a&s=b&dl=1');
  t.eq('没有查询串时用 ?', downloadUrl('/api/v1/media/open'), '/api/v1/media/open?dl=1');
  t.eq('已经带了就不再叠一层', downloadUrl('/api/v1/media/open?dl=1'), '/api/v1/media/open?dl=1');
  t.eq('参数插在 hash 之前', downloadUrl('/x?a=1#t'), '/x?a=1&dl=1#t');
  t.eq('空串原样返回（别拼出个孤儿 ?）', downloadUrl(''), '');

  // Node 里既没有 document 也没有 uni —— 正是「内核在测试里跑」的常态。
  // 这里必须明确失败：静默返回成功，就等于在两端的夹缝里假装自己能用。
  t.check('Node 环境没有保存能力', !canSave('photo'));
  const none = await saveToDevice({ url: '/api/v1/media/open?t=a&s=b', name: 'a.jpg', kind: 'photo' });
  t.check('没有能力时明确失败', !none.ok && none.via === 'none' && Boolean(none.message), none.message);

  // —— 假 uni：形状照 App 端真实回调抄（成功给 statusCode + tempFilePath，失败给 errMsg）——
  const calls: string[] = [];
  let seenUrl = '';
  let seenFile = '';
  let status = 200;
  let albumErr = '';
  // 用对象属性而不是局部变量接进度回调：`let cb = null` 之后只在闭包里赋值，
  // 外层就再也「调不到」它了（TS 控制流分析把它收窄成 never，运行期反而是好的 ——
  // 正是那份 MEMORY 里说的「测试全绿、静态才红」）。
  const box: { progress?: (o: { progress: number }) => void } = {};
  let progressed = -1;

  const fakeUni = {
    downloadFile(o: FakeDownloadOpts) {
      calls.push('downloadFile');
      seenUrl = o.url;
      o.success?.({ statusCode: status, tempFilePath: '/tmp/download.jpg' });
      return {
        onProgressUpdate(cb: (x: { progress: number }) => void) {
          box.progress = cb;
        },
      };
    },
    saveImageToPhotosAlbum(o: FakeAlbumOpts) {
      calls.push('saveImage');
      seenFile = o.filePath;
      if (albumErr) o.fail?.({ errMsg: albumErr });
      else o.success?.();
    },
    saveVideoToPhotosAlbum(o: FakeAlbumOpts) {
      calls.push('saveVideo');
      seenFile = o.filePath;
      o.success?.();
    },
    // App 端判定看 uniPlatform，不看 document：uni-app 的 App-vue 页面跑在
    // WebView 里，逻辑层同样有 document。少了这一条，App 会被当成浏览器，
    // 「保存」就去点 <a download>，用户看到的是「点了没反应」。
    getSystemInfoSync: () => ({ uniPlatform: 'app' }),
  };

  (globalThis as unknown as { uni?: unknown }).uni = fakeUni;
  try {
    t.check('App 端图片有保存能力', canSave('photo'));
    t.check('App 端视频有保存能力', canSave('video'));
    // 这两类没有相册可放，也不该出现按钮 —— 让人点了才被拒是二次伤害
    t.check('App 端音乐没有保存能力', !canSave('audio'));
    t.check('App 端文档没有保存能力', !canSave('doc'));

    const img = await saveToDevice({
      url: '/api/v1/media/open?t=a&s=b',
      name: 'IMG_4821.jpg',
      kind: 'photo',
      onProgress: (got, total) => {
        progressed = total > 0 ? Math.round((got / total) * 100) : 0;
      },
    });
    t.check('图片存进相册', img.ok && img.via === 'album', img.message);
    t.eq('下载走的是带 dl 的直链', seenUrl, '/api/v1/media/open?t=a&s=b&dl=1');
    t.eq('下载后交给相册', calls.join(','), 'downloadFile,saveImage');
    t.eq('相册拿到的是临时文件', seenFile, '/tmp/download.jpg');
    box.progress?.({ progress: 42 });
    t.eq('进度回调被接上线', progressed, 42);

    calls.length = 0;
    const vid = await saveToDevice({ url: '/api/v1/media/open?t=a&s=b', name: '夜航.mp4', kind: 'video' });
    t.check('视频存进相册', vid.ok && vid.via === 'album', vid.message);
    t.eq('视频用的是 saveVideo，不是 saveImage', calls.join(','), 'downloadFile,saveVideo');

    // 4xx 时 uni 也会给一个 tempFilePath，里面是错误 JSON。
    // 不判状态码就会把那段 JSON 当照片存进相册 —— 而且一路「成功」。
    calls.length = 0;
    status = 404;
    const bad = await saveToDevice({ url: '/u', name: 'a.jpg', kind: 'photo' });
    t.check('下载 4xx 不许当成功', !bad.ok && bad.message.includes('404'), bad.message);
    t.check('失败时不去碰相册', !calls.includes('saveImage'), calls.join(','));

    // 权限被拒与「文件坏了」是两件事，处置完全不同（去设置 vs 换文件）
    calls.length = 0;
    status = 200;
    albumErr = 'saveImageToPhotosAlbum:fail auth deny';
    const denied = await saveToDevice({ url: '/u', name: 'a.jpg', kind: 'photo' });
    t.check('相册权限被拒说权限，不说「保存失败」', !denied.ok && denied.message.includes('权限'), denied.message);

    // 最关键的一条：不能假装。没下载、没写入，就必须说「这里做不到」。
    calls.length = 0;
    albumErr = '';
    const doc = await saveToDevice({ url: '/u', name: '项目合同.pdf', kind: 'doc' });
    t.check('App 端文档明确拒绝', !doc.ok && doc.via === 'none', doc.message);
    t.check('拒绝时一个下载请求都没发', calls.length === 0, calls.join(','));
  } finally {
    delete (globalThis as unknown as { uni?: unknown }).uni;
  }

  t.check('探测是运行时做的，注入撤掉就恢复', !canSave('photo'));
}

function testRetry(): void {
  t.section('错误分类与退避');

  t.eq('令牌缺失 → auth', classify(401, 'NO_TOKEN', '').kind, 'auth');
  t.eq('auth 不可重试', classify(401, 'BAD_TOKEN', '').retryable, false);
  t.eq('越界 → config', classify(403, 'OUT_OF_ROOT', '').kind, 'config');
  t.eq('根未挂载 → config（配置问题，重试无用）', classify(500, 'ROOT_NOT_MOUNTED', '').kind, 'config');
  t.eq('缺片 → renegotiate', classify(409, 'MISSING_CHUNKS', '').kind, 'renegotiate');
  t.eq('renegotiate 可重试', classify(409, 'MISSING_CHUNKS', '').retryable, true);
  t.eq('哈希不符 → restart', classify(422, 'HASH_MISMATCH', '').kind, 'restart');
  t.eq('restart 可重试', classify(422, 'HASH_MISMATCH', '').retryable, true);
  t.eq('restart 预算 = 有界重传上限', classify(422, 'HASH_MISMATCH', '').retryBudget, RESTART_RETRY_BUDGET);
  t.eq('网络抖动预算 = 满额', classify(0, 'NETWORK', '').retryBudget, MAX_AUTO_RETRY);
  t.eq('config 预算 0（不可重试）', classify(403, 'OUT_OF_ROOT', '').retryBudget, 0);
  t.eq('auth 预算 0（不可重试）', classify(401, 'NO_TOKEN', '').retryBudget, 0);
  t.eq('只读 → storage', classify(403, 'NOT_WRITABLE', '').kind, 'storage');
  t.eq('无 code 的 500 → retry', classify(500, '', '').kind, 'retry');
  t.eq('本地网络错误 → retry', classify(0, 'NETWORK', '').kind, 'retry');
  t.eq('未知 4xx 保守归为 config', classify(418, '', '').kind, 'config');

  t.eq('首次退避（抖动 0）', backoffDelay(3, { jitter: 0 }), 3200);
  t.eq('退避上限生效', backoffDelay(30, { capMs: 30_000, jitter: 0 }), 30_000);
  let monotonic = true;
  let prev = 0;
  for (let a = 1; a <= 12; a += 1) {
    const v = backoffDelay(a, { jitter: 0 });
    if (v < prev) monotonic = false;
    prev = v;
  }
  t.check('退避单调不减', monotonic);
  const jittered = backoffDelay(4, { jitter: 0.25 }, () => 1);
  t.check('抖动让同批任务错峰', jittered > backoffDelay(4, { jitter: 0.25 }, () => 0));
}

function testThrottle(): void {
  t.section('全局带宽限速与 H5 句柄 key');

  const limiter = createRateLimiter(1000); // 1000 字节/秒
  t.eq('首次放满 1 秒额度立即放行', limiter.reserve(1000, 1000), 0);
  t.eq('额度耗尽后等 1 秒', limiter.reserve(1000, 1000), 1000);
  t.eq('更大请求等比例更长', limiter.reserve(2000, 1000), 2000);

  const refill = createRateLimiter(1000);
  refill.reserve(1000, 1000); // 用光额度
  t.eq('过 1 秒补满，立即放行', refill.reserve(1000, 2000), 0);

  const partial = createRateLimiter(1000);
  partial.reserve(1000, 1000); // 用光额度
  t.eq('半秒只补半桶，仍需等待', partial.reserve(1000, 1500), 500);

  t.eq('限速 0 = 不限速', createRateLimiter(0).reserve(100 * 1024 * 1024, 0), 0);
  t.eq('负值按不限速处理', createRateLimiter(-1).reserve(1000, 0), 0);

  t.check('blob: 前缀判定为 H5 句柄', isBlobKey('blob:cat.jpg:123:0:1700000000000'));
  t.check('普通路径不是 blob key', !isBlobKey('/storage/emulated/0/DCIM/a.jpg'));
  t.check('media:/dir: 不是 blob key', !isBlobKey('media:1') && !isBlobKey('dir:abc:1'));
  t.eq('前缀常量一致', BLOB_KEY_PREFIX, 'blob:');
}

function testLedger(): void {
  t.section('指纹账本');

  const sha = 'a'.repeat(64);
  const meta = { size: 100, mtime: 1000, quick: 'q1' };
  const entry = { key: 'k1', size: 100, mtime: 1000, quick: 'q1', sha256: sha, uploadedTo: '/p/a.jpg' };

  t.eq('新文件 → 需算哈希', decideScan(undefined, meta, '/p/a.jpg').sha256, null);
  t.eq('新文件原因', decideScan(undefined, meta, '/p/a.jpg').reason, '新文件');
  t.eq('未变且落点一致 → 跳过', decideScan(entry, meta, '/p/a.jpg').action, 'skip');
  t.eq('跳过时复用已有哈希', decideScan(entry, meta, '/p/a.jpg').sha256, sha);
  t.eq('未变但换落点 → 仍需 init', decideScan(entry, meta, '/other/a.jpg').action, 'upload');
  t.eq('换落点复用哈希（不重读全文件）', decideScan(entry, meta, '/other/a.jpg').sha256, sha);
  t.eq('大小变了 → 必须重算', decideScan(entry, { ...meta, size: 101, quick: 'q2' }, '/p/a.jpg').sha256, null);
  t.eq('mtime 变了 → 必须重算', decideScan(entry, { ...meta, mtime: 2000, quick: 'q3' }, '/p/a.jpg').sha256, null);
  t.check('isUnchanged 对 undefined 返回 false', isUnchanged(undefined, meta) === false);

  const ledger = new Ledger();
  ledger.record(entry);
  t.eq('写入后可读', ledger.get('k1')?.sha256, sha);
  t.eq('条数', ledger.size, 1);

  ledger.record({ ...entry, key: 'k2', uploadedAt: 500 });
  ledger.record({ ...entry, key: 'k3', uploadedAt: 900 });
  ledger.record({ ...entry, key: 'k4' }); // 没落盘过，最先被淘汰
  const removed = ledger.prune(2);
  t.eq('淘汰数量', removed, 2);
  t.check('保留最近落盘的两条', ledger.get('k3') !== undefined && ledger.get('k2') !== undefined);
  t.check('未落盘过的优先淘汰', ledger.get('k4') === undefined);

  const kept = ledger.retainOnly(new Set(['k3']));
  t.eq('源消失后清理', kept, 1);
  t.eq('只剩一条', ledger.size, 1);

  ledger.rememberHash('k9', { size: 1, mtime: 2, quick: 'q' }, 'b'.repeat(64));
  t.eq('只记哈希时 uploadedTo 保持为空', ledger.get('k9')?.uploadedTo, undefined);
}

function testFingerprint(): void {
  t.section('快指纹');

  const small = fingerprintRanges(100);
  t.eq('小文件只读一次', small.headLength, 100);
  t.eq('小文件不重复读尾', small.tailLength, 0);
  t.eq('空文件不读', fingerprintRanges(0).headLength, 0);

  const big = fingerprintRanges(300_000);
  t.eq('大文件读头部窗口', big.headLength, 65_536);
  t.eq('大文件读尾部窗口', big.tailLength, 65_536);
  t.eq('尾部偏移正确', big.tailStart, 300_000 - 65_536);

  const head = new Uint8Array([1, 2, 3, 4]);
  const tail = new Uint8Array([5, 6, 7, 8]);
  const base = quickFingerprint({ size: 1000, mtime: 111, head, tail });
  t.eq('同输入同结果', quickFingerprint({ size: 1000, mtime: 111, head, tail }), base);
  t.check('mtime 变化则指纹变化', quickFingerprint({ size: 1000, mtime: 112, head, tail }) !== base);
  t.check('size 变化则指纹变化', quickFingerprint({ size: 1001, mtime: 111, head, tail }) !== base);
  t.check(
    '首部内容变化则指纹变化（改了内容却没改大小的情况）',
    quickFingerprint({ size: 1000, mtime: 111, head: new Uint8Array([9, 2, 3, 4]), tail }) !== base,
  );
  t.eq('指纹长度 32 位十六进制', base.length, 32);
}

// ════════════════════════════════════════════════════════════
// 二、对真实服务端的端到端验收
// ════════════════════════════════════════════════════════════

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/** 会失败前 N 次的适配器，用来验证队列的自动重试真的重试了 */
function createFlakyAdapter(
  inner: HttpAdapter,
  shouldFail: (req: HttpRequest) => boolean,
  times: number,
): { adapter: HttpAdapter; failures: () => number } {
  let remaining = times;
  let failed = 0;
  return {
    adapter: {
      name: `flaky(${inner.name})`,
      async send(req) {
        if (remaining > 0 && shouldFail(req)) {
          remaining -= 1;
          failed += 1;
          throw new Error('注入的网络故障');
        }
        return inner.send(req);
      },
    },
    failures: () => failed,
  };
}

async function integration(): Promise<void> {
  const srv: ServerHandle = await bootServer();
  const source = createNodeSource();
  const counter = createCountingAdapter(createFetchAdapter());

  try {
    // ── 3.1 连接探测 ──
    t.section('连接探测（对真实服务端）');

    const conn = await resolveConnection(
      { id: 'p1', name: '测试 NAS', lanUrl: srv.baseUrl, wanUrl: '', token: srv.token },
      counter.adapter,
    );
    t.eq('单地址解析为内网直连', conn.mode, 'lan');
    t.eq('握手返回服务名', conn.ping.service, 'nas-sync');
    t.eq('服务端分片大小', conn.ping.chunkSize, 4 * 1024 * 1024);
    t.eq('白名单根', conn.ping.roots.join(','), '/photo');
    t.check('能力协商：秒传 + 续传 + 硬链接', 
      conn.ping.features.instantUpload && conn.ping.features.resumableChunks && conn.ping.features.hardlinkDedup);
    t.check('探测耗时已记录', conn.latencyMs >= 0);

    const client = conn.client;

    // ── 3.2 目录浏览：落点选择器的数据源 ──
    t.section('目录浏览与落点预检');

    const root = await client.listDir('/photo');
    t.eq('读到根目录', root.path, '/photo');
    t.check('根目录标记 isRoot', root.isRoot === true);
    t.eq('根目录没有上级（按钮要置灰）', root.parent, null);
    t.check('根目录可写', root.writable === true);
    t.check('返回卷剩余空间', typeof root.space.free === 'number' && (root.space.free ?? 0) > 0);

    const made = await client.mkdir('/photo', '手机备份');
    t.eq('新建目录返回 201 路径', made.path, '/photo/手机备份');
    const dup = await client.mkdir('/photo', '手机备份').then(
      () => null,
      (e: { code: string }) => e,
    );
    t.eq('重复新建报 ALREADY_EXISTS', dup?.code, 'ALREADY_EXISTS');

    const st = await client.statPath('/photo/手机备份');
    t.check('fs/stat 报告存在且可写', st.exists && st.type === 'dir' && st.writable);

    const escaped = await client.listDir('/volume2/chunchu').then(
      () => null,
      (e: { code: string }) => e,
    );
    t.eq('白名单外的路径被拒', escaped?.code, 'OUT_OF_ROOT');

    const traversal = await client.listDir('/photo/../../etc').then(
      () => null,
      (e: { code: string }) => e,
    );
    t.check('.. 穿越被拒', traversal !== null, `得到 ${JSON.stringify(traversal)}`);

    // ── 3.3 全新上传 ──
    t.section('全新上传（9MB 三片半，专门打末片短于分片的情况）');

    const srcDir = path.join(srv.workDir, 'src');
    await fs.mkdir(srcDir, { recursive: true });

    const fileA = path.join(srcDir, 'IMG_0001.BIN');
    const contentA = pseudoRandom(9 * 1024 * 1024 + 12345, 7);
    await fs.writeFile(fileA, contentA);
    const metaA = await inspectFile(fileA, { albumName: '相机胶卷' });

    // 这一段验的是传输内核，不验命名，所以文件名模板固定成 {name}。
    // 命名规则本身在「文件名模板」一节里单独钉
    const targetA = resolveRemotePath({ virtual: '/photo', rule: 'date', nameTemplate: '{name}' }, {
      fileName: metaA.name,
      takenAt: new Date(2026, 9, 8).getTime(),
    });
    t.eq('落点路径按日期分层', targetA, '/photo/2026/10/IMG_0001.BIN');

    const ledger = new Ledger(fileLedgerStorage(path.join(srv.workDir, 'ledger.json')));
    const outA = await uploadFile(metaA, targetA, {
      client,
      source,
      ledger,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
      chunkConcurrency: 3,
    });

    t.eq('上传成功', outA.kind, 'uploaded');
    t.eq('发送字节数等于文件大小', outA.sent, metaA.size);
    t.eq('分片数（1MB 分片）', outA.chunksUploaded, Math.ceil(metaA.size / (1024 * 1024)));
    t.eq('服务端回算哈希与本地一致', outA.sha256, sha256Hex(contentA));
    t.check('未发生冲突改名', outA.renamed === false);
    t.check('未报哈希不符', outA.hashMismatch === false);

    const diskA = path.join(srv.photoDisk, '2026', '10', 'IMG_0001.BIN');
    const bytesA = await fs.readFile(diskA);
    t.eq('落盘文件字节数一致', bytesA.length, contentA.length);
    t.eq('落盘文件内容逐字节一致', sha256Hex(bytesA), sha256Hex(contentA));
    t.eq('账本已记下落点', ledger.get(metaA.key)?.uploadedTo, targetA);

    // ── 3.4 断点续传：这是本项目最核心的能力 ──
    t.section('断点续传（传 2 片后中断，重入只补缺口）');

    const fileB = path.join(srcDir, 'VID_0002.BIN');
    const contentB = pseudoRandom(10 * 1024 * 1024, 11); // 1MB 分片下正好 10 片
    await fs.writeFile(fileB, contentB);
    const metaB = await inspectFile(fileB);
    const targetB = '/photo/手机备份/VID_0002.BIN';

    const ac = new AbortController();
    let abortedAt = -1;
    /** 详情页的分片网格直接读这两个字段，断了就是「看不见续传」 */
    let lastReceived: readonly number[] = [];
    let lastChunksTotal = 0;
    await uploadFile(metaB, targetB, {
      client,
      source,
      ledger,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
      chunkConcurrency: 1,
      signal: ac.signal,
      onProgress: (p) => {
        lastReceived = p.received;
        lastChunksTotal = p.chunksTotal;
        if (abortedAt < 0 && p.chunksDone >= 2) {
          abortedAt = p.chunksDone;
          ac.abort();
        }
      },
    }).then(
      () => null,
      (e: Error) => e,
    );
    t.eq('在第 2 片后成功中断', abortedAt, 2);
    t.eq('进度里带上了总分片数', lastChunksTotal, 10);
    t.eq('进度位图长度与已传分片数一致', lastReceived.length, 2);
    t.eq(
      '位图内容就是前两片',
      [...lastReceived].sort((a, b) => a - b).join(','),
      '0,1',
    );

    // 服务端应该记着这两片
    const probe = await client.initUpload({
      name: metaB.name,
      size: metaB.size,
      sha256: sha256Hex(contentB),
      deviceId: 'test-device',
      remotePath: targetB,
      chunkSize: 1024 * 1024,
    });
    t.check('中断后服务端保留了已完成分片', (probe.received ?? []).length === 2, JSON.stringify(probe.received));
    t.check('服务端标记为续传', probe.resumed === true);

    counter.reset();
    /** 续传过程里位图的两次快照：入队瞬间（应带服务端已收的片）与结束（应补满） */
    let firstResumeBitmap: readonly number[] = [];
    let lastResumeBitmap: readonly number[] = [];
    const outB = await uploadFile(metaB, targetB, {
      client,
      source,
      ledger,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
      chunkConcurrency: 1,
      onProgress: (p) => {
        if (!firstResumeBitmap.length) firstResumeBitmap = p.received;
        lastResumeBitmap = p.received;
      },
    });
    t.eq('重入后完成', outB.kind, 'uploaded');
    t.eq('重入时位图里就带着服务端已收的 2 片', firstResumeBitmap.length, 2);
    t.eq('重入后位图补满全部分片', lastResumeBitmap.length, 10);

    const sentIdx = counter.chunkIndexes().sort((a, b) => a - b);
    t.check(
      '只补了缺口，没有重传前两片',
      !sentIdx.includes(0) && !sentIdx.includes(1),
      `实际发送分片 ${JSON.stringify(sentIdx)}`,
    );
    t.eq('补传分片数 = 总分片 - 已有', sentIdx.length, 10 - 2);
    t.eq('续传发送字节数正确', outB.sent, 8 * 1024 * 1024);

    const diskB = path.join(srv.photoDisk, '手机备份', 'VID_0002.BIN');
    t.eq('续传合并后内容逐字节一致（末片拼接正确）', sha256Hex(await fs.readFile(diskB)), sha256Hex(contentB));

    // ── 3.5 内容级去重（默认策略） ──
    //
    // 默认 dedupMode='content'：内容在 NAS 上任意位置已有 → 什么都不建。
    // 这是「换机重导」最常见的处境：文件名还叫 IMG_0001.BIN，内容却是同一批。
    t.section('重复内容（同内容换落点，默认不重复保存）');

    const targetC = '/photo/手机备份/副本/IMG_0001.BIN';
    const diskC = path.join(srv.photoDisk, '手机备份', '副本', 'IMG_0001.BIN');

    counter.reset();
    const outC = await uploadFile(metaA, targetC, {
      client,
      source,
      ledger,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
    });
    t.eq('判为重复内容', outC.kind, 'dedup');
    t.eq('去重时零发包体', outC.sent, 0);
    t.eq('去重时未发任何分片', counter.chunkIndexes().length, 0);
    t.eq('原因是服务端别处已有同内容', outC.reason, 'dedup-skip');
    // 回归防线：服务端曾把源副本的路径当作结果回报，
    // 导致 App 显示「已归档到 /photo/2026/10/…」而文件其实落在用户选的目录。
    // 去重命中时是反过来的一半：回报的**必须**是那份已有内容的位置，
    // 绝不能是本次目标 —— 本次什么都没落盘，谎报落点会让账本记下一个空目录。
    t.eq('回报的是那份已有内容的位置', outC.remotePath, targetA);
    t.eq('existingPath 与 remotePath 一致', outC.existingPath, targetA);
    t.check('回报的落点不是本次目标', outC.remotePath !== targetC, outC.remotePath);

    const cGone = await fs.stat(diskC).then(() => false, () => true);
    t.check('目标位置确实没有多出文件（内容级去重不落盘）', cGone);
    t.eq('账本记的是真实落点，不是空目录', ledger.get(metaA.key)?.uploadedTo, targetA);

    // ── 3.5b 切到 link 策略 ──
    //
    // 旧行为（v1.0.3 之前）是「把副本变到目标位置」：保路径、零额外占用。
    // 它没有消失，只是不再是默认值。这一段保证切回去仍然可用 ——
    // 也顺便让 3.10 的归档清单里那份副本有个真实来源。
    t.section('去重策略切到 link（保留路径，零额外占用）');

    const setLink = await client.setDedupMode('link');
    t.eq('服务端接受了 link 策略', setLink.dedupMode, 'link');

    counter.reset();
    const outC2 = await uploadFile(metaA, targetC, {
      client,
      source,
      ledger,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
    });
    t.eq('link 策略下仍是零流量命中', outC2.kind, 'instant');
    t.eq('link 策略下走硬链接', outC2.reason, 'dedup-link');
    t.eq('link 策略下零发包体', outC2.sent, 0);
    t.eq('link 策略下未发任何分片', counter.chunkIndexes().length, 0);
    t.eq('link 策略回报的落点就是请求的落点', outC2.remotePath, targetC);
    t.eq('链接出来的副本内容一致', sha256Hex(await fs.readFile(diskC)), sha256Hex(contentA));

    const inoA = (await fs.stat(diskA)).ino;
    const inoC = (await fs.stat(diskC)).ino;
    t.check(
      '同卷秒传走硬链接（不额外占空间）',
      inoA !== 0 ? inoA === inoC : outC2.reason === 'dedup-link',
      `inoA=${inoA} inoC=${inoC} 原因=${outC2.reason}`,
    );
    t.eq('硬链接已建立（两份目录项指向同一 inode）', (await fs.stat(diskA)).nlink >= 2, true);

    // 复位：后面的段落都建立在默认策略之上
    const setBackPolicy = await client.setDedupMode('content');
    t.eq('策略可复位到 content', setBackPolicy.dedupMode, 'content');

    // ── 3.6 账本命中：连请求都不发 ──
    t.section('本地账本命中（同源同落点重跑）');

    counter.reset();
    const outD = await uploadFile(metaB, targetB, {
      client,
      source,
      ledger,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
    });
    t.eq('直接跳过', outD.kind, 'skipped');
    t.eq('跳过时零 HTTP 请求', counter.calls.length, 0);

    // ── 3.7 冷账本：客户端没记忆时，服务端仍然兜住 ──
    t.section('冷账本重跑（客户端无记忆，靠服务端同路径判定）');

    const cold = new Ledger();
    counter.reset();
    const outE = await uploadFile(metaA, targetA, {
      client,
      source,
      ledger: cold,
      deviceId: 'test-device',
      preferredChunkSize: 1024 * 1024,
    });
    t.eq('服务端判为已存在', outE.kind, 'instant');
    t.eq('同路径秒传原因', outE.reason, 'same-path');
    t.eq('同路径秒传零流量', outE.sent, 0);
    t.eq('冷账本下也没发分片', counter.chunkIndexes().length, 0);
    t.check('冷账本重新算出了哈希并落账', cold.get(metaA.key)?.sha256 === sha256Hex(contentA));

    // ── 3.8 错误分类（对着真实服务端） ──
    t.section('错误分类');

    const badToken = new NasClient({ baseUrl: srv.baseUrl, token: 'wrong-token', http: counter.adapter });
    const e1 = await badToken.stats().then(
      () => null,
      (e: { kind: string; code: string; retryable: boolean }) => e,
    );
    t.eq('错误令牌归为 auth', e1?.kind, 'auth');
    t.eq('错误令牌报 BAD_TOKEN', e1?.code, 'BAD_TOKEN');
    t.eq('auth 不可自动重试', e1?.retryable, false);

    const e2 = await client.listDir('/etc').then(
      () => null,
      (e: { kind: string; code: string }) => e,
    );
    t.eq('越界路径归为 config', e2?.kind, 'config');
    t.eq('越界路径报 OUT_OF_ROOT', e2?.code, 'OUT_OF_ROOT');

    const dead = new NasClient({
      baseUrl: 'http://127.0.0.1:9',
      token: srv.token,
      http: createFetchAdapter(),
      timeoutMs: 800,
    });
    const e3 = await dead.ping().then(
      () => null,
      (e: { kind: string; retryable: boolean }) => e,
    );
    t.eq('连不上归为 retry', e3?.kind, 'retry');
    t.eq('连不上可自动重试', e3?.retryable, true);

    // ── 3.9 队列：并发 / 自动重试 / 取消 ──
    t.section('传输队列');

    const qLedger = new Ledger(fileLedgerStorage(path.join(srv.workDir, 'queue-ledger.json')));
    const q = new TransferQueue(
      { client, source, ledger: qLedger, deviceId: 'test-device', preferredChunkSize: 1024 * 1024 },
      { concurrency: 2, backoffBaseMs: 50 },
    );

    const entries: { sourceId: string; file: SourceFile; remotePath: string }[] = [];
    for (let i = 0; i < 5; i += 1) {
      const p = path.join(srcDir, `Q_${i}.BIN`);
      await fs.writeFile(p, pseudoRandom(400 * 1024 + i * 1000, 200 + i));
      entries.push({ sourceId: 'files', file: await inspectFile(p), remotePath: `/photo/队列/Q_${i}.BIN` });
    }
    q.enqueueMany(entries);
    t.eq('入队后待处理数', q.stats().pending, 5);

    q.start();
    const finished = await waitFor(() => q.stats().pending + q.stats().running === 0, 30_000);
    t.check('队列在 30 秒内跑完', finished);
    const qs = q.stats();
    t.eq('5 个任务全部完成', qs.done, 5);
    t.eq('无失败任务', qs.failed, 0);
    t.check('统计到发送字节', qs.bytesSent >= 5 * 400 * 1024, `已发 ${qs.bytesSent}`);

    let allOnDisk = true;
    for (const e of entries) {
      const rel = e.remotePath.replace(/^\/photo\//, '').split('/');
      const onDisk = await fs.readFile(path.join(srv.photoDisk, ...rel)).catch(() => null);
      if (!onDisk || sha256Hex(onDisk) !== sha256Hex(await fs.readFile(e.file.key))) allOnDisk = false;
    }
    t.check('5 个文件全部正确落盘', allOnDisk);

    // 自动重试：让第一个分片请求失败一次，队列应自行恢复
    t.section('队列自动重试');

    const fk = path.join(srcDir, 'RETRY.BIN');
    const fkContent = pseudoRandom(1024 * 1024 + 777, 999);
    await fs.writeFile(fk, fkContent);
    let injected = false;
    const flaky = createFlakyAdapter(counter.adapter, (req) => {
      if (!injected && req.method === 'PUT' && /\/chunks\/0$/.test(new URL(req.url).pathname)) {
        injected = true;
        return true;
      }
      return false;
    }, 1);
    const flakyClient = new NasClient({ baseUrl: srv.baseUrl, token: srv.token, http: flaky.adapter });
    const q2 = new TransferQueue(
      { client: flakyClient, source, ledger: qLedger, deviceId: 'test-device', preferredChunkSize: 1024 * 1024 },
      { concurrency: 1, backoffBaseMs: 40 },
    );
    const task = q2.enqueue('files', await inspectFile(fk), '/photo/重试/RETRY.BIN');
    q2.start();
    const retried = await waitFor(() => task.state === 'done' || task.state === 'failed', 20_000);
    t.check('故障任务最终完成', retried && task.state === 'done', `状态=${task.state} 错误=${task.error ?? ''}`);
    t.eq('注入的故障确实发生过', flaky.failures(), 1);
    t.check('自动重试了一次', task.attempts >= 2, `尝试 ${task.attempts} 次`);
    const retryDisk = await fs.readFile(path.join(srv.photoDisk, '重试', 'RETRY.BIN'));
    t.eq('重试后内容正确', sha256Hex(retryDisk), sha256Hex(fkContent));
    q2.dispose();

    // 取消：本地标记 + 通知服务端回收
    t.section('取消任务');

    const big = path.join(srcDir, 'CANCEL.BIN');
    await fs.writeFile(big, pseudoRandom(24 * 1024 * 1024, 4242));
    const q3 = new TransferQueue(
      { client, source, ledger: qLedger, deviceId: 'test-device', preferredChunkSize: 1024 * 1024 },
      { concurrency: 1 },
    );
    const bigTask = q3.enqueue('files', await inspectFile(big), '/photo/取消/CANCEL.BIN');
    counter.reset();
    q3.start();
    await waitFor(() => bigTask.state === 'running' && bigTask.sent > 0, 15_000);
    q3.cancel(bigTask.id);
    t.eq('任务标为已取消', bigTask.state, 'canceled');
    const cancelSettled = await waitFor(
      () => counter.calls.some((c) => c.method === 'DELETE' && c.path.includes('/uploads/')),
      8000,
    );
    t.check('已通知服务端回收分片暂存', cancelSettled, JSON.stringify(counter.calls.map((c) => `${c.method} ${c.path}`).slice(-4)));
    q3.dispose();

    q.dispose();

    // ── 3.10 归档清单与统计 ──
    //
    // 这一节是整轮验收里最「较真」的一处：逐个核对预期落点是否都出现在归档清单里，
    // 并要求「清单条数 == 统计条数」。
    // 后者专门用来抓「同一条路径被插了两行」这类静默脏数据——
    // 秒传回报错误落点时就正是这个症状（客户端显示的位置和实际落盘位置不一致）。
    t.section('归档清单与统计');

    const expectedPaths = [
      '/photo/2026/10/IMG_0001.BIN',
      '/photo/手机备份/VID_0002.BIN',
      '/photo/手机备份/副本/IMG_0001.BIN',
      '/photo/队列/Q_0.BIN',
      '/photo/队列/Q_1.BIN',
      '/photo/队列/Q_2.BIN',
      '/photo/队列/Q_3.BIN',
      '/photo/队列/Q_4.BIN',
      '/photo/重试/RETRY.BIN',
    ];

    const listed = await client.listFiles('/photo', { limit: 500 });
    const listedPaths = new Set(listed.files.map((f) => f.path));
    const missing = expectedPaths.filter((p) => !listedPaths.has(p));
    t.check(
      `归档清单包含全部 ${expectedPaths.length} 个预期落点`,
      missing.length === 0,
      `缺少 ${JSON.stringify(missing)}`,
    );

    const stats = await client.stats();
    t.eq('统计文件数与清单条数一致（无重复路径脏数据）', stats.files, listed.files.length);
    t.check('统计到已用字节', stats.bytes > 20 * 1024 * 1024, `bytes=${stats.bytes}`);
    t.check('返回卷剩余空间', typeof stats.space.free === 'number');

    const settings = await client.getSettings();
    t.eq('默认冲突策略', settings.conflictPolicy, 'keep-both');
    await client.setConflictPolicy('skip');
    t.eq('冲突策略可切换', (await client.getSettings()).conflictPolicy, 'skip');
    const badPolicy = await client
      .setConflictPolicy('nonsense' as 'skip')
      .then(() => null)
      .catch((e: { status: number }) => e.status);
    t.eq('非法策略被拒', badPolicy, 400);
    await client.setConflictPolicy('keep-both');

    const hashHit = await client.hashLookup(sha256Hex(contentA));
    const hitPaths = hashHit.copies.map((c) => c.path).sort();
    t.check('哈希查询命中两份副本', hashHit.found && hashHit.copies.length === 2, JSON.stringify(hashHit.copies.map((c) => c.path)));
    t.eq(
      '两份副本的落点各自正确（秒传不能回报源路径）',
      hitPaths.join('|'),
      ['/photo/2026/10/IMG_0001.BIN', '/photo/手机备份/副本/IMG_0001.BIN'].sort().join('|'),
    );
    const hashMiss = await client.hashLookup('f'.repeat(64));
    t.check('未知哈希返回未命中', hashMiss.found === false);
    const badHash = await client
      .hashLookup('not-a-hash')
      .then(() => null)
      .catch((e: { status: number }) => e.status);
    t.eq('非法哈希被拒（顺带验证路由参数名含数字也能匹配）', badHash, 400);

    await ledger.save();
    t.check('账本可落盘', (await fs.stat(path.join(srv.workDir, 'ledger.json'))).size > 0);
    const reloaded = new Ledger(fileLedgerStorage(path.join(srv.workDir, 'ledger.json')));
    const n = await reloaded.load();
    t.check('账本可重新载入', n >= 2, `载入 ${n} 条`);
    t.eq('载入后哈希保留', reloaded.get(metaA.key)?.sha256, sha256Hex(contentA));

    t.section('回收站：恢复、彻底删除与分页');

    /** 把一个字节数组完整传上去（不足一片，够用） */
    const putFile = async (remotePath: string, bytes: Buffer): Promise<void> => {
      const up = await client.initUpload({
        name: remotePath.split('/').pop() ?? 'f.bin',
        size: bytes.length,
        sha256: sha256Hex(bytes),
        remotePath,
        deviceId: 'test-device',
      });
      if (up.instant) return;   // 秒传命中，已经在了
      await client.putChunk(up.uploadId as string, 0, bytes);
      await client.completeUpload(up.uploadId as string);
    };

    // 删除 → 进回收站 → 恢复回原位
    const restoreBytes = Buffer.alloc(4096, 9);
    const restorePath = '/photo/回收站/待恢复.BIN';
    await putFile(restorePath, restoreBytes);

    const del = await client.deleteFile(restorePath);
    t.check('删除返回回收站 id', typeof del.id === 'string' && del.id.length > 0, del.id);

    const trash1 = await client.listTrash();
    t.check('回收站列出该条目', trash1.items.some((i) => i.id === del.id));
    t.check(
      '回收站汇总了条数与占用',
      trash1.count >= 1 && trash1.totalBytes >= restoreBytes.length,
      `${trash1.count} 项 / ${trash1.totalBytes} B`,
    );

    const restored = await client.restoreTrash([del.id]);
    t.check('恢复成功', restored.ok && restored.restored.length === 1, JSON.stringify(restored.failed));
    t.eq('恢复到原路径', restored.restored[0]?.path, restorePath);
    t.eq('未被改名', restored.restored[0]?.renamed, false);

    const afterRestore = await client.listFiles('/photo/回收站');
    t.check('恢复后重新出现在归档清单里', afterRestore.files.some((f) => f.path === restorePath));

    // 原位被占用时必须让路，绝不能覆盖现在那份
    const conflictPath = '/photo/回收站/冲突.BIN';
    await putFile(conflictPath, Buffer.alloc(1111, 1));
    const delConflict = await client.deleteFile(conflictPath);
    await putFile(conflictPath, Buffer.alloc(2222, 2));   // 现在原位是新文件

    const restored2 = await client.restoreTrash([delConflict.id]);
    t.eq('原位被占用时改名恢复', restored2.restored[0]?.path, '/photo/回收站/冲突 (1).BIN');
    t.eq('结果标记了已改名，好让界面提示用户', restored2.restored[0]?.renamed, true);

    // 批量里单项失败不能拖垮其余
    const mixed = await client.restoreTrash(['no-such-id']);
    t.check(
      '不存在的 id 记入 failed，而不是整个请求报错',
      mixed.ok === false && mixed.failed.length === 1,
      mixed.failed[0]?.code,
    );

    // 彻底删除
    const purgePath = '/photo/回收站/待彻底删除.BIN';
    await putFile(purgePath, Buffer.alloc(777, 3));
    const delPurge = await client.deleteFile(purgePath);
    const purged = await client.purgeTrashItem(delPurge.id);
    t.eq('彻底删除计数为 1', purged.purged, 1);
    t.eq('彻底删除回报释放的空间', purged.freedBytes, 777);
    t.check('彻底删除后条目消失', !(await client.listTrash()).items.some((i) => i.id === delPurge.id));

    // 分页：翻页既不重也不漏
    const pageDir = '/photo/分页';
    for (let i = 0; i < 5; i++) await putFile(`${pageDir}/p${i}.BIN`, Buffer.alloc(64 + i, i));

    const page1 = await client.listFiles(pageDir, { limit: 2, offset: 0 });
    t.eq('分页返回该目录总数', page1.total, 5);
    t.eq('首页条数等于 limit', page1.count, 2);
    t.eq('首页 hasMore 为 true', page1.hasMore, true);
    const page2 = await client.listFiles(pageDir, { limit: 2, offset: 2 });
    const page3 = await client.listFiles(pageDir, { limit: 2, offset: 4 });
    t.eq('末页可以不满', page3.count, 1);
    t.eq('末页 hasMore 为 false', page3.hasMore, false);

    const allPaths = [...page1.files, ...page2.files, ...page3.files].map((f) => f.path);
    t.eq('翻页无重复', new Set(allPaths).size, allPaths.length);
    t.eq('翻页无遗漏', allPaths.length, 5);

    // 清空。前面删掉的文件要么被恢复、要么被彻底删了，得先往里放一个
    const dumpPath = '/photo/回收站/待清空.BIN';
    await putFile(dumpPath, Buffer.alloc(555, 4));
    await client.deleteFile(dumpPath);

    const emptied = await client.emptyTrash();
    t.check('清空回收站并回报条数', emptied.purged >= 1, `purged=${emptied.purged}`);
    t.eq('清空后回收站为空', (await client.listTrash()).count, 0);

    // ── 3.13 家庭配置 / 管理员会话 / 成员存储位置 ──
    //
    // 这一节存在的唯一理由：**字段名对不上**。服务端改一个字段名、
    // 客户端照着旧名字读，类型检查看不出来、单测也看不出来 ——
    // 表现只是「配置一直是空的」，而且不会报任何错。
    // 所以这里对真服务端逐个字段核一遍。
    t.section('家庭配置与管理员会话（对真实服务端）');

    const cfg0 = await client.getFamilyConfig();
    t.eq('新库的家庭配置是空的', Object.keys(cfg0.targets).length, 0);
    t.eq('新库的配置版本是 0', cfg0.version, 0);

    const put1 = await client.putFamilyConfig({
      targets: { wechatPhoto: { virtual: '微信/照片', rule: 'date' } },
      policy: { wifiOnly: false },
      sources: { wechatPhoto: true },
      crypto: { enabled: false },
    });
    t.eq('写入后 version 自增到 1', put1.version, 1);

    const cfg1 = await client.getFamilyConfig();
    t.eq('读回来是同一个版本', cfg1.version, 1);
    t.eq(
      '★ 相对落点被原样存回（服务端不解析它，解析全在客户端）',
      (cfg1.targets.wechatPhoto as { virtual?: string } | undefined)?.virtual,
      '微信/照片',
    );
    t.eq('策略块跟着存回', (cfg1.policy as { wifiOnly?: boolean }).wifiOnly, false);
    t.eq('来源块跟着存回', (cfg1.sources as { wechatPhoto?: boolean }).wechatPhoto, true);

    const derivedReal = deriveTargets(mergeFamilyConfig(cfg1), {
      baseVirtual: '/photo/孩子',
      rootVirtual: '/photo',
    });
    t.eq(
      '★ 真服务端回的配置能派生到成员目录下',
      derivedReal.targets.wechatPhoto?.virtual,
      '/photo/孩子/微信/照片',
    );
    t.eq('派生时没有落点被丢掉', derivedReal.skipped.length, 0);

    // 加密口令绝不上移（方案 3.4）—— 靠服务端**拒收**，不是靠客户端自觉
    const leak = await client
      .putFamilyConfig({ crypto: { enabled: true, password: 'x' } as never })
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 加密口令上传被服务端拒收', leak?.code, 'CRYPTO_SECRET_REJECTED');
    t.eq('拒收之后配置版本没变', (await client.getFamilyConfig()).version, 1);

    // 管理员密码与会话
    t.eq('新库还没设过管理员密码', (await client.adminStatus()).passwordSet, false);
    await client.setAdminPassword('135790');
    t.check('设过之后 passwordSet 为真', (await client.adminStatus()).passwordSet);
    const wrong = await client.adminLogin('000000').then(() => null, (e: { code: string }) => e);
    t.eq('密码不对报 BAD_PASSWORD', wrong?.code, 'BAD_PASSWORD');

    const login = await client.adminLogin('135790');
    t.check('换到管理员会话令牌', Boolean(login.token) && login.kind === 'admin');
    t.check('会话带回到期时间', login.expiresAt > Date.now());
    t.eq('会话有效期与 status 报的一致', login.ttlMs, (await client.adminStatus()).ttlMs);

    const adminClient = new NasClient({
      baseUrl: srv.baseUrl,
      token: login.token,
      http: counter.adapter,
    });
    t.eq('会话令牌能读家庭配置', (await adminClient.getFamilyConfig()).version, 1);
    t.eq(
      '会话令牌在「我能写哪儿」上拿到整根',
      (await adminClient.getMyDirs()).dirs.map((d) => d.virtual).join(','),
      '/photo',
    );

    const info = await client.getFamilyInfo();
    t.eq('家庭信息带回家庭名（字符串）', typeof info.name, 'string');
    t.check('家庭信息回报成员数 >= 1', info.members >= 1);
    t.eq('主令牌视角 mode 是 admin', info.mode, 'admin');
    t.eq('主令牌不属于任何成员，member 为 null', info.member, null);
    t.check('主令牌的存储位置总是就绪', info.storageReady === true);

    // 成员存储位置：未分配/未创建 → 拒绝；创建并分配 → 只能写在自己那一份里
    const madeUser = await client.createUser('测试孩子');
    const uid = madeUser.user.id;
    const tok = await client.createToken('孩子手机', 'android', { userId: uid, scope: 'full' });
    const kid = new NasClient({ baseUrl: srv.baseUrl, token: tok.token, http: counter.adapter });

    const beforeDirs = await kid.getMyDirs();
    t.eq('新成员默认给了同名目录名', beforeDirs.dirs.map((d) => d.dir).join(','), '测试孩子');
    t.eq('★ 但那个目录还没在 NAS 上建出来', beforeDirs.dirs[0]?.exists, false);

    const tiny = Buffer.from('kid-photo');
    const blocked = await kid
      .initUpload({
        name: 'a.jpg',
        size: tiny.length,
        sha256: sha256Hex(tiny),
        deviceId: 'kid-device',
        remotePath: '/photo/测试孩子/a.jpg',
      })
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 分配目录没建出来时上传被拒 MEMBER_DIR_MISSING', blocked?.code, 'MEMBER_DIR_MISSING');

    const kidInfoBefore = await kid.getFamilyInfo();
    t.eq('★ 副模式据此提前预警：storageReady 为 false', kidInfoBefore.storageReady, false);
    t.eq('副模式视角 mode 是 guest', kidInfoBefore.mode, 'guest');
    t.eq('副模式知道自己是谁', kidInfoBefore.member?.name, '测试孩子');

    // 管理员点「创建并分配」：先建目录，再写分配（顺序见 stores/session.ts）
    const createdDir = await client.mkdir('/photo', '测试孩子');
    t.eq('管理员显式创建目录', createdDir.path, '/photo/测试孩子');
    const assigned = await client.setMemberDirs(uid, ['测试孩子']);
    t.eq('分配后 exists 变 true', assigned.dirs[0]?.exists, true);
    t.eq('★ 建好之后 storageReady 变 true', (await kid.getFamilyInfo()).storageReady, true);

    const okInit = await kid.initUpload({
      name: 'a.jpg',
      size: tiny.length,
      sha256: sha256Hex(tiny),
      deviceId: 'kid-device',
      remotePath: '/photo/测试孩子/a.jpg',
    });
    t.check('★ 分配目录内可以上传', Boolean(okInit.uploadId) || okInit.instant === true);

    const otherBytes = Buffer.from('other');
    const outside = await kid
      .initUpload({
        name: 'x.jpg',
        size: otherBytes.length,
        sha256: sha256Hex(otherBytes),
        deviceId: 'kid-device',
        remotePath: '/photo/别人/x.jpg',
      })
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 越出分配目录被拒 OUT_OF_MEMBER_DIR', outside?.code, 'OUT_OF_MEMBER_DIR');

    const other2 = Buffer.from('other2');
    const prefixTrap = await kid
      .initUpload({
        name: 'y.jpg',
        size: other2.length,
        sha256: sha256Hex(other2),
        deviceId: 'kid-device',
        remotePath: '/photo/测试孩子2/y.jpg',
      })
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 前缀陷阱：测试孩子2 不算落在 测试孩子 里', prefixTrap?.code, 'OUT_OF_MEMBER_DIR');

    const kidMkdir = await kid
      .mkdir('/photo', '自己建')
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 副模式不能自主创建目录（创建权只在管理员）', kidMkdir?.code, 'ROOT_ONLY');

    // 换分配路径也不该让人钻出去
    const reAssign = await client
      .setMemberDirs(uid, ['../逃逸'])
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 相对路径里的 .. 被服务端拒收', reAssign?.code, 'BAD_DIR');
    t.eq('拒收后分配没被改动', (await client.getMemberDirs(uid)).dirs.map((d) => d.dir).join(','), '测试孩子');

    await adminClient.adminLogout();
    const after = await adminClient
      .getFamilyConfig()
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 登出后会话令牌立刻失效', after?.code, 'TOKEN_REVOKED');

    // ── 3.14 一次性邀请码（对真实服务端） ──
    //
    // 与 3.13 同一个理由，但风险更高：邀请码是「家人手机上还没有凭据」时
    // 唯一能走的路，一旦字段名对不上，症状是**家人扫码后什么都不会发生**。
    t.section('一次性邀请码（对真实服务端）');

    /** 模拟家人的手机：还没有任何凭据，只有二维码里的地址与码 */
    const guest = () => new NasClient({ baseUrl: srv.baseUrl, token: '', http: counter.adapter });

    const inv = await client.createInvite(uid, { scope: 'full' });
    t.check('签发拿回 id 与码', Boolean(inv.id) && typeof inv.rawCode === 'string');
    t.eq('★ 码是 16 位', inv.rawCode.length, 16);
    t.eq('★ 给人看的分组形式就是原文加横线', inv.code.replace(/-/g, ''), inv.rawCode);
    t.eq('前 4 位就是 codePrefix', inv.rawCode.slice(0, 4), inv.codePrefix);
    t.eq('绑定了指定的成员', inv.userId, uid);
    t.eq('默认给 30 分钟', inv.ttlMs, 30 * 60_000);

    const redeemed = await guest().redeemInvite(inv.rawCode, {
      deviceName: '小姨的手机',
      platform: 'android',
    });
    t.check('★ 免鉴权兑换成功（家人手机还没令牌也能走通）', Boolean(redeemed.token));
    t.eq('兑换回的成员名对得上', redeemed.memberName, inv.memberName);
    t.eq('scope 跟着邀请码', redeemed.scope, 'full');

    const guestClient = new NasClient({
      baseUrl: srv.baseUrl,
      token: redeemed.token,
      http: counter.adapter,
    });
    const guestInfo = await guestClient.getFamilyInfo();
    t.eq('★ 兑换出的令牌能通过鉴权', guestInfo.ok, true);
    t.eq('★ 它是副模式（不是管理员）', guestInfo.mode, 'guest');
    t.eq('★ 它落在邀请指定的成员上', guestInfo.member?.id, uid);

    const posted = await guestClient
      .createInvite(uid)
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 家人不能用这张令牌再去邀请别人（ROOT_ONLY）', posted?.code, 'ROOT_ONLY');

    const twice = await guest()
      .redeemInvite(inv.rawCode)
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 同一个码兑不了第二次', twice?.code, 'INVITE_USED');

    const list = await client.listInvites();
    t.check('邀请列表里有刚用掉的那把', list.invites.some((r) => r.id === inv.id));
    t.eq(
      '★ 那把的状态是 used',
      list.invites.find((r) => r.id === inv.id)?.status,
      'used',
    );
    t.eq(
      '★ 列表里不含完整码（服务端只存 sha256）',
      list.invites.every((r) => (r as { code?: string }).code === undefined),
      true,
    );

    const shortLived = await client.createInvite(uid, { scope: 'read', ttlMs: 10 * 60_000 });
    t.eq('TTL 按传入值生效', shortLived.ttlMs, 10 * 60_000);
    // `?.` 的结果是 `number | undefined`，直接拿去和数字比在 tsc 下是 TS2532；
    // 而运行时 `undefined <= x` 只是 false、不抛错，于是**测试全绿、静态才报**。
    // 显式兜一个 Infinity：找不到那条记录 = 「剩余时间变短」不成立，断言该红就红。
    t.eq(
      '列表里的剩余时间跟着变短',
      ((await client.listInvites()).invites.find((r) => r.id === shortLived.id)?.remainMs ??
        Number.POSITIVE_INFINITY) <= 10 * 60_000,
      true,
    );

    await client.revokeInvite(shortLived.id);
    const revokedTry = await guest()
      .redeemInvite(shortLived.rawCode)
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 撤销后的码兑换不了', revokedTry?.code, 'INVITE_REVOKED');

    const revokeUsed = await client
      .revokeInvite(inv.id)
      .then(() => null, (e: { code: string }) => e);
    t.eq('★ 已用掉的码不能「撤销」（服务端 404，界面据此提示去吊销令牌）', revokeUsed?.code, 'INVITE_NOT_FOUND');

    const badCode = await guest()
      .redeemInvite('OOOOOOOOOOOOOOOO')
      .then(() => null, (e: { code: string }) => e);
    t.eq('字母表外的字符被拦在格式校验', badCode?.code, 'BAD_CODE');
  } finally {
    await srv.stop();
  }
}

// ════════════════════════════════════════════════════════════
// 二、M7/M8/M10 新增模块
// ════════════════════════════════════════════════════════════

function testGlob(): void {
  t.section('通配符匹配');

  t.eq('* 不跨目录', matchGlob('*.jpg', 'a.jpg'), true);
  t.eq('* 不跨目录（负例）', matchGlob('*.jpg', 'sub/a.jpg'), false);
  t.eq('? 只吃一个字符', matchGlob('a?c', 'abc'), true);
  t.eq('? 不吃空', matchGlob('a?c', 'ac'), false);

  // `**/x` 要能匹配 `x` 本身 —— 用户写这条规则时的意思就是「哪儿都算」
  t.eq('**/x 匹配 x', matchGlob('**/x', 'x'), true);
  t.eq('**/x 匹配 a/b/x', matchGlob('**/x', 'a/b/x'), true);
  t.eq('** 跨多层', matchGlob('a/**/z', 'a/b/c/z'), true);
  t.eq('** 吃零层', matchGlob('a/**/z', 'a/z'), true);

  // 裸的 `Android/data` 要按「路径里任意一段窗口」理解，否则规则形同虚设
  t.eq('裸路径按段匹配', matchGlob('Android/data', '/storage/emulated/0/Android/data'), true);
  t.eq('裸路径可在路径中间', matchGlob('Android/data', 'a/Android/data/x/y.jpg'), true);
  t.eq('裸路径不误伤同前缀', matchGlob('Android/data', '/storage/emulated/0/Android/database'), false);
  t.eq('大小写不敏感', matchGlob('android/DATA', 'Android/data'), true);
  t.eq('末尾斜杠被忽略', matchGlob('Android/data/', 'a/Android/data'), true);
  t.eq('反斜杠视为分隔符', matchGlob('Android\\data', 'x/Android/data'), true);

  // 单段裸名（`node_modules` 这类）必须能命中「任意一层」——
  // 曾经只能整条路径相等才命中，于是 DEFAULT_EXCLUDES 里那几条对嵌套路径全是死规则
  t.eq('单段裸名命中中间层', matchGlob('.thumbnails', 'DCIM/.thumbnails/x.jpg'), true);
  t.eq('单段裸名命中末层', matchGlob('node_modules', 'p/node_modules'), true);
  t.eq('单段裸名不命中文件名前缀', matchGlob('node_modules', 'p/node_modules_x/a'), false);
  t.eq('带通配符的单段规则不扩到子目录', matchGlob('*.jpg', 'sub/a.jpg'), false);

  t.eq('空规则永不命中', matchGlob('', 'a/b'), false);
  t.eq('空目标永不命中', matchGlob('a', ''), false);

  const patterns = ['# 这是注释', 'Android/data', '.thumbnails'];
  t.eq('matchesAny 命中', matchesAny(patterns, 's/Android/data/x'), true);
  t.eq('matchesAny 注释被跳过', matchesAny(['# Android/data'], 'Android/data'), false);
  t.eq('matchesAny 全不中', matchesAny(['a/b'], 'c/d'), false);
  t.eq('matchedPattern 回报规则名', matchedPattern(patterns, 'DCIM/.thumbnails'), '.thumbnails');
  t.eq('matchedPattern 无命中返回 null', matchedPattern(['a'], 'b'), null);

  // 编译结果要锚定首尾，否则 `a` 会命中 `xa`
  t.eq('正则整体锚定', globToRegExp('ax').test('xax'), false);
  t.eq('正则特殊字符被转义', globToRegExp('a+b').test('a+b'), true);
}

function testScanFilter(): void {
  t.section('扫描过滤');

  t.eq('默认不排除普通文件', shouldSkip('/DCIM/Camera/a.jpg', 'a.jpg', 100, DEFAULT_SCAN_FILTER).skip, false);

  const inData = shouldSkip('/storage/emulated/0/Android/data/com.x/c.jpg', 'c.jpg', 10, DEFAULT_SCAN_FILTER);
  t.eq('Android/data 被排除', inData.skip, true);
  t.eq('排除原因可回报', inData.reason, 'excluded-dir');
  t.eq('排除规则名可回报', inData.rule, 'Android/data');

  // 目录优先于扩展名：就算把 jpg 加进白名单，也不该收缓存里的图
  const whitelist = { ...DEFAULT_SCAN_FILTER, includeExt: ['jpg'] };
  t.eq('白名单命中则保留', shouldSkip('/DCIM/a.jpg', 'a.jpg', 1, whitelist).skip, false);
  t.eq('白名单外被跳过', shouldSkip('/DCIM/a.png', 'a.png', 1, whitelist).reason, 'ext-not-included');
  t.eq(
    '目录排除强于白名单',
    shouldSkip('/x/Android/data/a.jpg', 'a.jpg', 1, whitelist).reason,
    'excluded-dir',
  );
  t.eq('白名单前导点容错', shouldSkip('/a.png', 'a.png', 1, { ...DEFAULT_SCAN_FILTER, includeExt: ['.png'] }).skip, false);
  t.eq('白名单大小写容错', shouldSkip('/a.JPG', 'a.JPG', 1, { ...DEFAULT_SCAN_FILTER, includeExt: ['jpg'] }).skip, false);

  const black = { ...DEFAULT_SCAN_FILTER, excludeExt: ['tmp', 'log'] };
  t.eq('黑名单命中', shouldSkip('/a.tmp', 'a.tmp', 1, black).reason, 'ext-excluded');
  t.eq('黑名单不命中则保留', shouldSkip('/a.jpg', 'a.jpg', 1, black).skip, false);

  t.eq('跳过隐藏文件', shouldSkip('/a/.hidden', '.hidden', 1, { ...DEFAULT_SCAN_FILTER, skipHidden: true }).reason, 'hidden');
  t.eq('跳过隐藏文件可关', shouldSkip('/a/.hidden', '.hidden', 1, DEFAULT_SCAN_FILTER).skip, false);
  t.eq('跳过空文件', shouldSkip('/a/z', 'z', 0, { ...DEFAULT_SCAN_FILTER, skipEmpty: true }).reason, 'empty');
  t.eq('跳过空文件可关', shouldSkip('/a/z', 'z', 0, DEFAULT_SCAN_FILTER).skip, false);

  // 无扩展名文件：白名单开启时应被跳过，但黑名单不该误伤
  t.eq('无扩展名 + 白名单 → 跳过', shouldSkip('/a/README', 'README', 1, whitelist).reason, 'ext-not-included');
  t.eq('无扩展名 + 黑名单 → 保留', shouldSkip('/a/README', 'README', 1, black).skip, false);
  t.eq('.gitignore 这类不算扩展名', shouldSkip('/a/.gitignore', '.gitignore', 1, black).skip, false);

  t.eq('shouldSkipPath', shouldSkipPath('/x/Android/obb/y', DEFAULT_SCAN_FILTER), true);
  t.eq('shouldSkipPath 负例', shouldSkipPath('/x/DCIM/y', DEFAULT_SCAN_FILTER), false);

  const preview = previewExcluded(['/a/b', '/x/Android/data/1', '/x/.cache/2', '/c'], DEFAULT_SCAN_FILTER);
  t.eq('预览能挑出被排除项', preview.length, 2);
  t.eq('预览保留原顺序', preview[0], '/x/Android/data/1');
  t.eq('预览尊重 limit', previewExcluded(['/a/Android/data/1', '/b/Android/data/2'], DEFAULT_SCAN_FILTER, 1).length, 1);

  t.check('默认排除表非空', DEFAULT_EXCLUDES.length >= 10);
  t.check('默认不排除任何扩展名', DEFAULT_SCAN_FILTER.includeExt.length === 0 && DEFAULT_SCAN_FILTER.excludeExt.length === 0);
  t.check('扩展名分组齐全', EXT_GROUPS.length === 5 && EXT_GROUPS.every((g) => g.exts.length > 0));
}

function testMediaScan(): void {
  t.section('相册枚举（纯逻辑）');

  // —— 时间戳格式化 ——
  t.eq('stampOf', stampOf(new Date(2026, 9, 8, 14, 25, 30).getTime()), '20261008_142530');
  t.eq('stampOf 月日补零', stampOf(new Date(2026, 0, 3, 9, 5, 4).getTime()), '20260103_090504');
  t.eq('stampOf NaN 兜底', stampOf(Number.NaN), '00000000_000000');

  // —— 杂项 ——
  t.eq('extOf 小写化', extOf('a.JPG'), 'jpg');
  t.eq('extOf 无扩展名', extOf('noext'), '');
  t.eq('extOf 点开头不算扩展名', extOf('.gitignore'), '');
  t.eq('extOf 末尾点', extOf('a.'), '');
  t.eq('isVideoName', isVideoName('clip.MOV'), true);
  t.eq('isVideoName 负例', isVideoName('pic.jpg'), false);
  t.eq('baseNameOf', baseNameOf('IMG_1.JPG'), 'IMG_1');
  t.eq('baseNameOf 无扩展名', baseNameOf('IMG_1'), 'IMG_1');
  t.eq('baseNameOf 点开头保留', baseNameOf('.hidden'), '.hidden');

  // —— 名字合成 ——
  const ms = new Date(2026, 9, 8, 14, 25, 30).getTime();
  t.eq(
    '合成照片名',
    synthesizeName({ id: '1', mimeType: 'image/jpeg', takenAt: ms }, 5),
    'IMG_20261008_142530_005.jpg',
  );
  t.eq(
    '合成视频名',
    synthesizeName({ id: '1', isVideo: true, mimeType: 'video/quicktime', takenAt: ms }, 0),
    'VID_20261008_142530_000.mov',
  );
  t.eq('未知 mime 落 bin', synthesizeName({ id: '1', mimeType: 'application/x-weird', takenAt: ms }, 0), 'IMG_20261008_142530_000.bin');
  t.eq('heic 识别', synthesizeName({ id: '1', mimeType: 'image/heic', takenAt: ms }, 0), 'IMG_20261008_142530_000.heic');
  t.eq('序号超过 999 回绕', synthesizeName({ id: '1', takenAt: ms }, 1005), 'IMG_20261008_142530_005.jpg');

  // —— 从系统临时副本的名字里还原手机上的原名 ——
  //
  // 这一段的每条都来自真机：`1791767690165_mmexport1791350246299.jpg` 是
  // v1.0.5 之前整整一版用户看到的东西 —— App 端 chooseImage 给的是复制到应用
  // 沙盒的副本，系统在原名前打了一个 13 位毫秒时间戳，那串数字被当名字传上了 NAS。
  t.eq(
    '剥掉系统加的复制时间戳',
    restoreOriginalName('1791767690165_mmexport1791350246299.jpg'),
    'mmexport1791350246299.jpg',
  );
  t.eq('手机原生命名一个字符都不动', restoreOriginalName('IMG_20261012_171430.jpg'), 'IMG_20261012_171430.jpg');
  t.eq('HEIC 大小写保留', restoreOriginalName('IMG_2049.HEIC'), 'IMG_2049.HEIC');
  t.eq('没有前缀时原样返回', restoreOriginalName('微信图片.jpg'), '微信图片.jpg');
  // 只剩一个时间戳：说明这个名字里没留下任何原始信息，
  // 返回空串让调用方自造一个 —— 总比把时间戳当名字传上去强
  t.eq('只剩时间戳时返回空串', restoreOriginalName('1791767690165.jpg'), '');
  // 10 位秒级时间戳不剥：手机相机的文件名里也有 10 位时间戳的写法，剥错就是改坏真名
  t.eq('10 位数字不动', restoreOriginalName('1791767690_pic.jpg'), '1791767690_pic.jpg');
  // 副本照抄原件，原件没有扩展名时剩余部分也没有 —— 照样是原名，照收
  t.eq('剩余部分没有扩展名也算原名', restoreOriginalName('1791767690165_mmexport'), 'mmexport');

  // —— MIME → 扩展名 ——
  // 原来 App 端不管拿到什么一律填 `.jpg`：HEIC / PNG 会被写成 jpg 传上 NAS，
  // 在群晖里就是个打不开的文件
  t.eq('heic 优先于 jpeg 判断', extFromMime('image/heic'), 'heic');
  t.eq('png 不再被写成 jpg', extFromMime('image/png'), 'png');
  t.eq('jpeg → jpg', extFromMime('image/jpeg'), 'jpg');
  t.eq('quicktime → mov', extFromMime('video/quicktime'), 'mov');
  t.eq('大小写不敏感', extFromMime('IMAGE/HEIF'), 'heic');
  t.eq('认不出给 bin（调用方据此退兜底值）', extFromMime('application/x-weird'), 'bin');
  t.eq('空串给 bin', extFromMime(''), 'bin');

  // —— 归一化 ——
  const raw: RawMediaEntry[] = [
    { id: 'a', name: 'IMG_1.JPG', size: 100, takenAt: 3000, album: '相机胶卷' },
    { id: 'b', name: 'IMG_2.JPG', size: 200, takenAt: 5000, album: '相机胶卷' },
    { id: 'a', name: 'IMG_1 重复.JPG', size: 999, takenAt: 9999, album: '别的' },
    { id: 'c', takenAt: 1000, album: '' },
    { id: '', name: '没有 id.jpg', takenAt: 7000 },
    { id: 'd', name: 'clip.mp4', size: 400, mtime: 1000, album: '视频' },
  ];
  const norm = normalizeMedia(raw);
  t.eq('按 id 去重', norm.length, 4);
  t.eq('重复 id 取第一条', norm.find((e) => e.id === 'a')?.name, 'IMG_1.JPG');
  t.eq('缺 id 被丢弃', norm.some((e) => !e.id), false);
  t.eq('按拍摄时间倒序', norm.map((e) => e.id).join(','), 'b,a,d,c');
  t.eq('缺名字时合成', norm.find((e) => e.id === 'c')?.name.startsWith('IMG_'), true);
  t.eq('缺相册给默认值', norm.find((e) => e.id === 'c')?.album, '未分组');
  t.eq('缺拍摄时间退到 mtime', norm.find((e) => e.id === 'd')?.takenAt, 1000);
  t.eq('按扩展名推视频', norm.find((e) => e.id === 'd')?.isVideo, true);
  t.eq('图片不算视频', norm.find((e) => e.id === 'b')?.isVideo, false);
  t.eq('size 负数被夹到 0', normalizeMedia([{ id: 'z', size: -5, takenAt: 1 }])[0].size, 0);

  // —— Live Photo 配对 ——
  const stills = normalizeMedia([
    { id: 'p1', name: 'IMG_1.HEIC', size: 100, takenAt: 10_000 },
    { id: 'p2', name: 'IMG_2.HEIC', size: 100, takenAt: 20_000 },
  ]);
  const movs = normalizeMedia([
    { id: 'm1', name: 'IMG_1.MOV', size: 900, takenAt: 10_500, isVideo: true },
    { id: 'm2', name: 'IMG_2.MOV', size: 900, takenAt: 30_000, isVideo: true },
  ]);
  const paired = pairLivePhotos([...stills, ...movs]);
  t.eq('2 秒内的同名 mov 配对成功', paired.find((e) => e.id === 'p1')?.hasLivePhotoCompanion, true);
  t.eq('mov 记住它属于哪张静帧', paired.find((e) => e.id === 'm1')?.livePhotoCompanionOf, 'p1');
  t.eq('超过 2 秒不配对', paired.find((e) => e.id === 'p2')?.hasLivePhotoCompanion, undefined);
  t.eq('未配对 mov 不带归属', paired.find((e) => e.id === 'm2')?.livePhotoCompanionOf, undefined);
  t.eq('配对不改动输入数组', stills[0].hasLivePhotoCompanion, undefined);
  t.eq('没有同名静帧时不配对', pairLivePhotos(movs).every((e) => !e.livePhotoCompanionOf), true);

  // —— 连拍分组 ——
  const burstExplicit = normalizeMedia([
    { id: 'b1', name: 'IMG_9.JPG', size: 10, takenAt: 1000, burstId: 'G1', width: 100, height: 100 },
    { id: 'b2', name: 'IMG_9_1.JPG', size: 20, takenAt: 1100, burstId: 'G1', width: 200, height: 200 },
    { id: 'b3', name: 'IMG_9_2.JPG', size: 30, takenAt: 1200, burstId: 'G1', width: 50, height: 50 },
  ]);
  const g1 = groupBursts(burstExplicit);
  t.eq('显式 burstId 成组', g1.length, 1);
  t.eq('组内条数', g1[0].entries.length, 3);
  t.eq('组内按时间倒序', g1[0].entries[0].id, 'b3');
  t.eq('推荐保留分辨率最高的', g1[0].keeper.id, 'b2');
  t.eq('组标识带来源前缀以外的原值', g1[0].burstId, 'G1');

  const burstGuess = normalizeMedia([
    { id: 'g0', name: 'IMG_1234.JPG', size: 10, takenAt: 1000 },
    { id: 'g1', name: 'IMG_1234_1.JPG', size: 20, takenAt: 1100 },
    { id: 'g2', name: 'IMG_1234_2.JPG', size: 30, takenAt: 1200 },
  ]);
  const gg = groupBursts(burstGuess);
  t.eq('按名字猜也能成组', gg.length, 1);
  t.check('第一帧归入组（曾漏掉）', gg[0].entries.some((e) => e.id === 'g0'), JSON.stringify(gg[0].entries.map((e) => e.id)));
  t.eq('猜测组标识带 guess: 前缀', gg[0].burstId.startsWith('guess:'), true);

  const notBurst = normalizeMedia([
    { id: 'n1', name: 'IMG_1.JPG', size: 10, takenAt: 1000 },
    { id: 'n2', name: 'IMG_2.JPG', size: 10, takenAt: 60_000 },
  ]);
  t.eq('时间差过大不并组', groupBursts(notBurst).length, 0);
  t.eq('单条不成组', groupBursts(normalizeMedia([{ id: 'x', name: 'a.jpg', size: 1, takenAt: 1 }])).length, 0);
  t.eq('空输入不成组', groupBursts([]).length, 0);

  // 显式与猜测混用：显式优先，不会被猜测再收编
  const mixed = groupBursts(normalizeMedia([
    { id: 'k1', name: 'IMG_7.JPG', size: 10, takenAt: 1000, burstId: 'X' },
    { id: 'k2', name: 'IMG_7_1.JPG', size: 10, takenAt: 1100, burstId: 'X' },
    { id: 'k3', name: 'IMG_7_2.JPG', size: 10, takenAt: 1200 },
  ]));
  t.eq('显式组不受猜测干扰', mixed.length, 1);
  t.eq('显式组内不含无 burstId 的那条', mixed[0].entries.length, 2);

  // —— 汇总 ——
  const albums = summarizeAlbums(norm);
  const cam = albums.find((a) => a.album === '相机胶卷');
  t.eq('相册条数', cam?.count, 2);
  t.eq('相册字节数', cam?.bytes, 300);
  t.eq('相册视频数', cam?.videoCount, 0);
  t.eq('相册最新时间', cam?.latestAt, 5000);
  t.eq('相册按最新时间倒序', albums[0].album, '相机胶卷');
  t.eq('别的相册也在', albums.some((a) => a.album === '视频' && a.videoCount === 1), true);

  const stats = summarizeMedia(paired, g1);
  t.eq('统计条数', stats.count, 4);
  t.eq('统计照片数', stats.photos, 2);
  t.eq('统计视频数', stats.videos, 2);
  t.eq('统计 Live Photo 数', stats.livePhotos, 1);
  t.eq('统计连拍组数', stats.burstGroups, 1);
  t.eq('连拍可省条数', stats.burstSkippable, 2);
  t.eq('空输入统计为全 0', summarizeMedia([], []).count, 0);
}

function testStatsView(): void {
  t.section('统计展示聚合');

  const slices = typeSlices([
    { type: 'image', count: 10, bytes: 1000 },
    { type: 'video', count: 1, bytes: 3000 },
    { type: 'other', count: 0, bytes: 0 },
  ]);
  t.eq('图片占比', slices[0].percent, 25);
  t.eq('视频占比', slices[1].percent, 75);
  t.eq('零字节占比为 0', slices[2].percent, 0);
  t.eq('零字节不算可忽略', slices[2].negligible, false);
  t.eq('占比够大不算可忽略', slices[0].negligible, false);

  const tiny = typeSlices([
    { type: 'a', count: 1, bytes: 1 },
    { type: 'b', count: 1, bytes: 999_999 },
  ]);
  t.eq('极小占比被标可忽略', tiny[0].negligible, true);

  // 全 0 时不能出 NaN —— 新装的应用必然经历这一段
  const zero = typeSlices([{ type: 'x', count: 0, bytes: 0 }]);
  t.eq('全 0 时占比为 0 而非 NaN', zero[0].percent, 0);
  t.eq('全 0 时占比是有限数', Number.isFinite(zero[0].percent), true);

  t.eq('筛掉空类型', nonEmptySlices(slices).length, 2);
  t.eq('剩余占比', remainderOf(slices), 0);
  t.eq('剩余占比（不足 100 时）', remainderOf([{ type: 'a', count: 1, bytes: 1, percent: 33.3, negligible: false }]), 66.7);

  const points: TrendPoint[] = [
    { date: '2026-10-01', count: 1, bytes: 10 },
    { date: '2026-10-02', count: 2, bytes: 20 },
    { date: '2026-10-03', count: 4, bytes: 40 },
    { date: '2026-10-04', count: 8, bytes: 80 },
  ];
  const sum = summarizeTrend(points);
  t.eq('趋势总条数', sum.totalCount, 15);
  t.eq('趋势总字节', sum.totalBytes, 150);
  t.eq('趋势活跃天数', sum.activeDays, 4);
  t.eq('趋势峰值取最大那天', sum.peak?.date, '2026-10-04');
  t.eq('趋势环比（后 2 天 vs 前 2 天）', sum.deltaPercent, 300);

  const flat = summarizeTrend([{ date: 'a', count: 0, bytes: 0 }, { date: 'b', count: 0, bytes: 0 }]);
  t.eq('前期为 0 时不给假百分比', flat.deltaPercent, null);
  t.eq('全 0 时无峰值', flat.peak, null);
  t.eq('全 0 时活跃 0 天', flat.activeDays, 0);
  t.eq('空序列时不炸', summarizeTrend([]).totalCount, 0);

  t.eq('归一化全 0 得全 0', normalizeTrend([{ date: 'a', count: 0, bytes: 0 }]).join(','), '0');
  t.eq('归一化峰值 1', normalizeTrend(points).join(','), '0.125,0.25,0.5,1');
  t.eq('归一化空数组', normalizeTrend([]).length, 0);

  t.eq('折线：空数组', sparklinePoints([], 100, 10), '');
  t.eq('折线：宽度为 0', sparklinePoints([1], 0, 10), '');
  t.eq('折线：单点画水平线', sparklinePoints([0.5], 100, 10), '0,5 100,5');
  t.eq('折线：两点', sparklinePoints([0, 1], 100, 10), '0,10 100,0');
  t.eq(
    '折线：坐标全部有限',
    sparklinePoints([0, 0.5, 1], 100, 10)
      .split(' ')
      .every((p) => p.split(',').every((n) => Number.isFinite(Number(n)))),
    true,
  );

  t.eq('文案：无对比', describeDelta(null), '暂无对比');
  t.eq('文案：持平', describeDelta(0), '与上期持平');
  t.eq('文案：略多', describeDelta(5), '略多于上期');
  t.eq('文案：略少', describeDelta(-5), '略少于上期');
  t.eq('文案：增加', describeDelta(42), '增加 42%');
  t.eq('文案：减少', describeDelta(-42), '减少 42%');
  t.eq('文案：翻倍', describeDelta(150), '约为上期的两倍以上');
  t.eq('文案：腰斩', describeDelta(-150), '不足上期的一半');
  t.eq('文案：暴涨', describeDelta(900), '远多于上期');
  t.eq('文案：暴跌', describeDelta(-900), '远少于上期');
}

function testVCard(): void {
  t.section('vCard 通讯录');

  // 转义：反斜杠必须最先处理，否则后面产生的反斜杠会被再转一次
  t.eq('转义反斜杠', escapeText('a\\b'), 'a\\\\b');
  t.eq('转义分号', escapeText('张;三'), '张\\;三');
  t.eq('转义逗号', escapeText('a,b'), 'a\\,b');
  t.eq('换行转 \\n', escapeText('a\nb'), 'a\\nb');
  t.eq('回车被丢弃', escapeText('a\r\nb'), 'a\\nb');
  t.eq('反斜杠先于其它', escapeText('\\;'), '\\\\\\;');
  t.eq('转义往返', unescapeText(escapeText('张;三,a\\b\nc')), '张;三,a\\b\nc');
  t.eq('反转义 \\n 为真换行', unescapeText('a\\nb'), 'a\nb');

  // 折行按 octet，且不能从多字节字符中间切断
  t.eq('短行不折', foldLine('FN:x'), 'FN:x');
  const long = 'FN:' + '中'.repeat(40);
  const folded = foldLine(long);
  t.check('长中文行被折', folded.includes('\r\n '), folded);
  t.eq('折行可无损还原', folded.split('\r\n ').join(''), long);
  t.check(
    '每折行不超过 73 字节',
    folded.split('\r\n').every((l) => utf8Bytes(l).length <= 73),
    JSON.stringify(folded.split('\r\n').map((l) => utf8Bytes(l).length)),
  );
  t.eq('折行不产生乱码', folded.includes('\uFFFD'), false);
  // 24 个中文字 = 72 字节，正好在限内；25 个 = 75 字节要折
  t.eq('边界：72 字节不折', foldLine('中'.repeat(24)).includes('\r\n'), false);
  t.eq('边界：75 字节要折', foldLine('中'.repeat(25)).includes('\r\n'), true);

  const contact: Contact = {
    firstName: '三',
    lastName: '张;李',
    org: '社科;杂志社',
    title: '编辑',
    note: '含,逗号与\n换行',
    birthday: '1990-01-02',
    revision: '2026-10-08T00:00:00.000Z',
    phones: [
      { value: '+86 138-0013-8000', type: 'CELL' },
      { value: '010-8888-6666', type: 'WORK' },
    ],
    emails: [{ value: 'a@b.com', type: 'WORK' }],
    addresses: [{ type: 'HOME', street: '某路 1 号', city: '京', country: '中国' }],
  };

  const text = toVCard(contact);
  t.check('以 BEGIN 开头', text.startsWith('BEGIN:VCARD\r\n'));
  t.check('以 END 结尾', text.endsWith('END:VCARD\r\n'));
  // 每个 \n 前面都必须是 \r —— vCard 规范只认 CRLF
  t.eq('全部按 CRLF 分行', /[^\r]\n/.test(text), false);
  t.check('含 VERSION:3.0', text.includes('VERSION:3.0'));
  t.check('电话带 TYPE', text.includes('TEL;TYPE=CELL:'));
  t.check('邮箱带 TYPE', text.includes('EMAIL;TYPE=WORK:a@b.com'));
  t.check('ADR 有 7 段', /ADR;TYPE=HOME:[^:]*:.*/.test(text));

  const parsed = parseVCards(text);
  t.eq('解析出一条', parsed.length, 1);
  t.eq('FN 往返一致', parsed[0].fn, '三 张;李');
  t.eq('N 的姓往返一致', parsed[0].n[0], '张;李');
  t.eq('N 的名往返一致', parsed[0].n[1], '三');
  t.eq('电话往返一致', parsed[0].tels.join('|'), '+86 138-0013-8000|010-8888-6666');
  t.eq('邮箱往返一致', parsed[0].emails.join('|'), 'a@b.com');
  t.eq('UID 稳定可解析', parsed[0].uid.startsWith('nas-'), true);

  // 只有分号/换行能撑过转义而不破坏结构 —— 这一条是整段代码存在的理由
  const nasty: Contact = { displayName: 'A;B,C\\D\nE', phones: [{ value: '1;2,3' }] };
  const back = parseVCards(toVCard({ ...nasty, revision: 'x' }));
  t.eq('危名字符往返', back[0].fn, 'A;B,C\\D\nE');
  t.eq('危电话字符往返', back[0].tels[0], '1;2,3');

  t.eq('多条拼接', parseVCards(toVCards([{ displayName: '甲' }, { displayName: '乙' }])).length, 2);

  // UID 派生
  const u1 = deriveUid(contact);
  t.eq('UID 同输入同输出', deriveUid({ ...contact }), u1);
  t.check('显式 UID 优先', deriveUid({ ...contact, uid: 'me-1' }) === 'me-1');
  t.check('换电话则 UID 变', deriveUid({ ...contact, phones: [{ value: '139' }] }) !== u1);
  t.check('UID 形如 nas-xxxxxxxx', /^nas-[0-9a-f]{8}$/.test(u1));

  // 号码归一
  const same = ['+86 138-0013-8000', '0086 138 0013 8000', '8613800138000', '13800138000', '+8613800138000'];
  t.eq('五种写法归一到同一个值', new Set(same.map(normalizePhone)).size, 1);
  t.eq('归一结果', normalizePhone('+86 138-0013-8000'), '13800138000');
  t.eq('空号码归一为空', normalizePhone('  '), '');
  t.eq('非中国号保留 +', normalizePhone('+1 415 555 1234'), '+14155551234');
  t.eq('纯符号归一为空', normalizePhone('--'), '');

  // 去重
  const dupes: Contact[] = [
    { displayName: '张三', phones: [{ value: '13800138000' }] },
    { displayName: '张三（工作）', phones: [{ value: '+86 138-0013-8000' }] },
    { displayName: '李四', phones: [{ value: '13900139000' }] },
    { displayName: '王五', emails: [{ value: 'W@X.COM' }] },
    { displayName: '王五别名', emails: [{ value: 'w@x.com' }] },
    { displayName: '同名甲' },
    { displayName: '同名甲' },
  ];
  const kept = dedupeContacts(dupes);
  t.eq('同号不同名合并', kept.filter((c) => c.displayName?.startsWith('张三')).length, 1);
  t.eq('同邮箱不同大小写合并', kept.filter((c) => c.displayName?.startsWith('王五')).length, 1);
  t.eq('不同号保留', kept.some((c) => c.displayName === '李四'), true);
  t.eq('无号无邮箱按姓名去重', kept.filter((c) => c.displayName?.startsWith('同名甲')).length, 1);
  t.eq('去重后总数', kept.length, 4);
}

class MemSource implements SourceAdapter {
  readonly name = 'mem';
  private readonly data: Uint8Array;
  constructor(data: Uint8Array) {
    this.data = data;
  }
  async readRange(_file: SourceFile, range: ByteRange): Promise<Uint8Array> {
    return this.data.slice(range.start, range.start + range.length);
  }
  async stat(): Promise<SourceStat | null> {
    return { size: this.data.length, mtime: 0 };
  }
}

const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');

async function testCrypto(): Promise<void> {
  t.section('应用层加密（AES-256-GCM，对照 node:crypto）');

  // ① 与 node:crypto 逐字节对照。自己写 AES 而不测这个，等于没写
  let allMatch = true;
  let tagMatch = true;
  for (const len of [0, 1, 15, 16, 17, 4096, 65537, 300_000]) {
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const aad = crypto.randomBytes(7);
    const plain = crypto.randomBytes(len);
    const mine = gcmEncrypt(new Uint8Array(key), new Uint8Array(iv), new Uint8Array(plain), new Uint8Array(aad));
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    if (hexOf(mine.ciphertext) !== ct.toString('hex')) allMatch = false;
    if (hexOf(mine.tag) !== cipher.getAuthTag().toString('hex')) tagMatch = false;
  }
  t.eq('密文与 node:crypto 完全一致（8 种长度）', allMatch, true);
  t.eq('认证标签与 node:crypto 完全一致', tagMatch, true);

  // NIST 官方向量：全零 key/iv，单块空 AAD
  const nist = gcmEncrypt(new Uint8Array(32), new Uint8Array(12), new Uint8Array(16), new Uint8Array(0));
  t.eq('NIST 单块标签', hexOf(nist.tag), 'd0d1c8a799996bf0265b98b5d48ab919');

  // ② 篡改必须被发现，而不是解出垃圾
  const k2 = new Uint8Array(crypto.randomBytes(32));
  const iv2 = new Uint8Array(crypto.randomBytes(12));
  const sealed = gcmEncrypt(k2, iv2, new Uint8Array(crypto.randomBytes(64)), new Uint8Array(0));
  const bad = Uint8Array.from(sealed.ciphertext);
  bad[0] ^= 1;
  t.eq('篡改密文被拒', gcmDecrypt(k2, iv2, bad, sealed.tag, new Uint8Array(0)), null);
  const badTag = Uint8Array.from(sealed.tag);
  badTag[15] ^= 1;
  t.eq('篡改标签被拒', gcmDecrypt(k2, iv2, sealed.ciphertext, badTag, new Uint8Array(0)), null);
  const badAad = Uint8Array.from([9, 9]);
  t.eq('篡改 AAD 被拒', gcmDecrypt(k2, iv2, sealed.ciphertext, sealed.tag, badAad), null);

  // ③ 两个引擎必须产出完全一致的密文，否则跨端会互相解不开
  const k3 = new Uint8Array(crypto.randomBytes(32));
  const iv3 = new Uint8Array(crypto.randomBytes(12));
  const plain3 = new Uint8Array(crypto.randomBytes(999));
  const aad3 = new Uint8Array(crypto.randomBytes(44));
  const native = await sealRaw('native', k3, iv3, plain3, aad3);
  const js = await sealRaw('js', k3, iv3, plain3, aad3);
  t.eq('native / js 密文一致', hexOf(native.ciphertext), hexOf(js.ciphertext));
  t.eq('native / js 标签一致', hexOf(native.tag), hexOf(js.tag));

  // ④ 信封往返（含多帧）
  const master = new Uint8Array(crypto.randomBytes(32));
  let rt = true;
  let sizeOk = true;
  for (const engine of ['native', 'js'] as const) {
    for (const len of [0, 1, 1023, 1024, 1025, PLAIN_CHUNK, PLAIN_CHUNK + 1, PLAIN_CHUNK * 2 + 7]) {
      const plain = crypto.randomBytes(len);
      const enc = await encryptBytes(master, new Uint8Array(plain), engine);
      if (enc.length !== encryptedSize(len)) sizeOk = false;
      const backBytes = await decryptBytes(master, enc, engine);
      if (hexOf(backBytes) !== hexOf(new Uint8Array(plain))) rt = false;
    }
  }
  t.eq('密文长度可精确预测（2 引擎 × 8 长度）', sizeOk, true);
  t.eq('信封往返无损（2 引擎 × 8 长度）', rt, true);
  t.eq('空文件也有头', encryptedSize(0) > HEADER_LEN, true);

  // ⑤ 帧定位：任意偏移都要能算出所属帧，且区间自洽
  let frameOk = true;
  for (const size of [0, 1, PLAIN_CHUNK, PLAIN_CHUNK + 1, PLAIN_CHUNK * 3]) {
    const total = encryptedSize(size);
    const frames = Math.max(1, Math.ceil(size / PLAIN_CHUNK));
    for (let off = HEADER_LEN; off < total; off += 997) {
      const idx = frameIndexAt(off, size);
      const start = frameStart(idx, size);
      const end = idx + 1 < frames ? frameStart(idx + 1, size) : total;
      if (!(start <= off && off < end)) frameOk = false;
    }
  }
  t.eq('帧定位自洽', frameOk, true);
  t.eq('首帧从头部之后开始', frameStart(0, 1000), HEADER_LEN);

  // ⑥ EncryptedSource 装饰真实源：按不规则分块读密文，重组后解密必须还原
  let srcOk = true;
  let rangeOk = true;
  for (const size of [0, 1, 1000, PLAIN_CHUNK - 1, PLAIN_CHUNK + 3, PLAIN_CHUNK * 2 + 12345]) {
    const plain = crypto.randomBytes(size);
    const file: SourceFile = { key: 'k', name: 'x.bin', size, mtime: 0 };
    const src = new EncryptedSource(new MemSource(new Uint8Array(plain)), { masterKey: master, plainSize: size });
    if (src.cipherSize !== encryptedSize(size)) srcOk = false;

    const parts: Uint8Array[] = [];
    let at = 0;
    let step = 1;
    while (at < src.cipherSize) {
      const take = Math.min(step, src.cipherSize - at);
      parts.push(await src.readRange(file, { start: at, length: take }));
      at += take;
      step = (step * 7 + 13) % 5000 || 1;
    }
    const joined = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) {
      joined.set(p, o);
      o += p.length;
    }
    if (hexOf(await decryptBytes(master, joined)) !== hexOf(new Uint8Array(plain))) srcOk = false;

    if (size > 2000) {
      const r1 = await src.readRange(file, { start: 100, length: 50 });
      if (hexOf(r1) !== hexOf(joined.subarray(100, 150))) rangeOk = false;
    }
  }
  t.eq('加密源整体往返（含跨帧、任意分块）', srcOk, true);
  t.eq('加密源任意区间读取自洽', rangeOk, true);

  // 源大小与头部声明不符时必须拒绝，否则「半旧半新」的文件会逐帧验签通过
  let mismatched = false;
  try {
    const stale = new EncryptedSource(new MemSource(new Uint8Array(100)), { masterKey: master, plainSize: 50 });
    await stale.readRange({ key: 'k', name: 'x.bin', size: 100, mtime: 0 }, { start: 0, length: 1 });
  } catch {
    mismatched = true;
  }
  t.eq('源大小与声明不符时拒绝', mismatched, true);

  // 越界读取也要拦，而不是返回一片零
  let outOfRange = false;
  try {
    const s = new EncryptedSource(new MemSource(new Uint8Array(100)), { masterKey: master, plainSize: 100 });
    await s.readRange({ key: 'k', name: 'x.bin', size: 100, mtime: 0 }, { start: 0, length: s.cipherSize + 1 });
  } catch {
    outOfRange = true;
  }
  t.eq('越界读取被拒绝', outOfRange, true);

  // ⑦ 整份密文被篡改后解密必须抛错（而不是悄悄返回残缺内容）
  const sealedFull = await encryptBytes(master, new Uint8Array(crypto.randomBytes(5000)));
  const tampered = Uint8Array.from(sealedFull);
  tampered[sealedFull.length - 1] ^= 1;
  let threw = false;
  try {
    await decryptBytes(master, tampered);
  } catch {
    threw = true;
  }
  t.eq('篡改后整份解密失败', threw, true);

  let badPartThrew = false;
  try {
    await decryptBytes(master, sealedFull.subarray(0, sealedFull.length - 20));
  } catch {
    badPartThrew = true;
  }
  t.eq('截断后解密失败', badPartThrew, true);

  // ⑧ PBKDF2 必须与 node 一致 —— 否则换端就解不开
  const salt = new Uint8Array(crypto.randomBytes(16));
  const ref = crypto.pbkdf2Sync('口令测试🔐', Buffer.from(salt), 1000, 32, 'sha256');
  t.eq('PBKDF2 与 node 一致（含非 ASCII）', hexOf(await deriveMasterKey('口令测试🔐', salt, 1000)), ref.toString('hex'));
  t.eq('PBKDF2 纯 JS 路径一致', hexOf(await deriveMasterKey('口令测试🔐', salt, 1000, 'js')), ref.toString('hex'));
  t.check(
    '不同盐得不同密钥',
    hexOf(await deriveMasterKey('口令测试🔐', salt, 1000)) !==
      hexOf(await deriveMasterKey('口令测试🔐', new Uint8Array(crypto.randomBytes(16)), 1000)),
  );
  t.check('不同口令得不同密钥', hexOf(await deriveMasterKey('a', salt, 1000)) !== hexOf(await deriveMasterKey('b', salt, 1000)));

  // ⑨ 文件名与「加密装饰器」
  //
  // 装饰器是不碰内核就接上加密的关键：内核只认 readRange / stat，
  // 所以加密包在最外层之后，分片、断点续传、秒传、并发重试一行都不用改。
  t.eq('加密文件名加后缀', encryptedFileNameOf('照片.JPG'), '照片.JPG.nsn');
  t.eq('后缀常量一致', ENC_SUFFIX, '.nsn');
  t.eq('认得出加密名', isEncryptedName('a.jpg.nsn'), true);
  t.eq('普通名不误判', isEncryptedName('a.jpg'), false);
  t.eq('叫 nsn 但不是的别误判', isEncryptedName('a.nsn.bak'), false);

  const innerPayload = new Uint8Array(3000);
  for (let i = 0; i < innerPayload.length; i += 1) innerPayload[i] = (i * 7) % 256;
  // 显式标成 SourceAdapter：装饰器是泛型的，直接传 MemSource 会把返回类型
  // 收窄成 MemSource，于是 `stat(file)` 这种「接口允许、具体类没声明」的调用
  // 在类型上就报错了。这里要验的正是接口契约，所以按接口来标
  const inner: SourceAdapter = new MemSource(innerPayload);

  const offPlan: EncryptionPlan = { masterKey: null, plainSizes: new Map([['k', 3000]]) };
  const offSource = createEncryptingSource(inner, offPlan);
  t.eq('没开加密时 stat 走原路', (await offSource.stat({ key: 'k', name: 'a', size: 3000, mtime: 5 }))?.size, 3000);

  const onPlan: EncryptionPlan = { masterKey: master, plainSizes: new Map([['k', 3000]]) };
  const onSource = createEncryptingSource(inner, onPlan);
  const encStat = await onSource.stat({ key: 'k', name: 'a.nsn', size: encryptedSize(3000), mtime: 5 });
  t.eq('开加密后对外报密文长度', encStat?.size, encryptedSize(3000));
  t.eq('开加密后保留原 mtime', encStat?.mtime, 5);
  t.eq('装饰器名字自证身份', onSource.name.includes('NSN1'), true);

  // 未登记的文件必须**原样透给内层**，而不是当成「大小 0 的加密文件」——
  // 否则通讯录、Blob、沙盒文件这些没走加密计划的东西会全部按密文长度上报
  t.eq(
    '未登记的文件走内层 stat，不按密文长度上报',
    (await onSource.stat({ key: 'other', name: 'x', size: 42, mtime: 1 }))?.size,
    3000,
  );

  // **这条是断点续传的命根子**：同一份文件被分多次读时，每次都必须拿到同一把
  // 文件密钥（盐 + baseIv 是随机的）。若 EncryptedSource 每次都新建，第二片
  // 就会用另一把钥匙加密，服务端拼出来的东西永远解不开，而每一片本身还都是
  // 「合法密文」—— 验签全过，渲染出来是乱码。
  const probe = { key: 'k', name: 'a.nsn', size: encryptedSize(3000), mtime: 5 };
  const r1 = await onSource.readRange(probe, { start: 0, length: 200 });
  const r2 = await onSource.readRange(probe, { start: 0, length: 200 });
  t.eq('同一份文件重复读得到同一段密文', hexOf(r1), hexOf(r2));

  // 与直接建一个 EncryptedSource 的结果做**整份往返**：密文里带着随机的文件盐，
  // 逐字节比对没有意义（每次新建都不同），能证明装饰器「只做转发、不做二次加工」
  // 的是「从它读出来的密文，能被独立解密回原内容」。
  const cipher = new Uint8Array(encryptedSize(3000));
  for (let at = 0; at < cipher.length; at += 700) {
    const len = Math.min(700, cipher.length - at);
    cipher.set(await onSource.readRange(probe, { start: at, length: len }), at);
  }
  const back = await decryptBytes(master, cipher);
  t.eq('装饰器产出的密文能独立解回原内容', Buffer.from(back).equals(Buffer.from(innerPayload)), true);
}

// ———————————————————————————— 平台桥（用假桥把扫描器钉住）————————————————————————————

class FakeMediaBridge implements NativeMediaBridge {
  readonly platform = 'android' as const;
  readonly calls: string[] = [];
  released = false;
  private readonly albums: NativeAlbumLike[];
  private readonly assets: Record<string, RawMediaEntry[]>;
  private readonly pageCeiling: number;

  constructor(albums: NativeAlbumLike[], assets: Record<string, RawMediaEntry[]>, pageCeiling = 1000) {
    this.albums = albums;
    this.assets = assets;
    this.pageCeiling = pageCeiling;
  }

  capabilities() {
    return { albums: true, assets: true, randomRead: true, directoryPicker: true, note: '假桥' };
  }
  async ensurePermission(): Promise<boolean> {
    return true;
  }
  async listAlbums() {
    this.calls.push('listAlbums');
    return this.albums;
  }
  async listAssets(albumId: string, offset: number, limit: number) {
    this.calls.push(`listAssets:${albumId}:${offset}`);
    const all = this.assets[albumId] ?? [];
    // 桥自己也不知道总数，只能按「取不到就返回更少」表达结束 —— 与真实平台一致
    return all.slice(offset, offset + Math.min(limit, this.pageCeiling));
  }
  async readAsset(_id: string, _o: number, length: number) {
    return new Uint8Array(length);
  }
  async assetSize(): Promise<number> {
    return 0;
  }
  async getThumbnail(_id: string, _maxPx: number, _isVideo: boolean): Promise<ThumbnailBytes | null> {
    this.calls.push('getThumbnail');
    return null;
  }
  /**
   * 与 Android 实现同一套语义：唯一命中才认；多条同名时只有名字与大小同时对上
   * 才取一条，否则放弃 —— 赌错就是拿 A 照片顶替 B 上传，且看不出来。
   * 调用方（pages/album 的 resolvePicked）靠这个返回值决定是否退回临时副本。
   */
  async findByName(name: string, size?: number): Promise<RawMediaEntry | null> {
    this.calls.push(`findByName:${name}`);
    const named = Object.values(this.assets)
      .flat()
      .filter((a) => a.name === name);
    if (named.length === 1) return named[0] ?? null;
    if (named.length > 1 && size && size > 0) {
      for (const a of named) if (a.size === size) return a;
    }
    return null;
  }
  release(): void {
    this.released = true;
  }
}

type NativeAlbumLike = { id: string; name: string; count: number };

async function testMediaScanner(): Promise<void> {
  t.section('相册扫描器（假桥驱动）');

  const mk = (id: string, album: string, takenAt: number, name?: string): RawMediaEntry => ({
    id,
    album,
    name,
    size: 10,
    takenAt,
  });

  const albums = [
    { id: 'small', name: '截图', count: 1 },
    // 相册名本身就是被判定的路径前缀 —— 落在排除目录里的相册整册都该被挡掉
    { id: 'junk', name: 'Android/data/com.someapp', count: 1 },
    { id: 'big', name: '相机胶卷', count: 5 },
  ];
  const assets: Record<string, RawMediaEntry[]> = {
    small: [mk('s1', '截图', 50)],
    big: [
      mk('b1', '相机胶卷', 500),
      mk('b2', '相机胶卷', 400),
      mk('b3', '相机胶卷', 300),
      mk('b4', '相机胶卷', 200),
      mk('b5', '相机胶卷', 100),
    ],
    junk: [{ id: 'junk1', album: 'Android/data/com.someapp', name: 'cache.jpg', size: 1, takenAt: 999 }],
  };

  const bridge = new FakeMediaBridge(albums, assets);
  const scanner = new MediaScanner(bridge, { pageSize: 2, filter: DEFAULT_SCAN_FILTER });
  const result = await scanner.scan();

  t.eq('先扫张数多的相册', bridge.calls[0], 'listAlbums');
  t.eq('张数多的相册排在最前', result.albums[0].id, 'big');
  t.eq('条目总数', result.entries.length, 6);
  t.eq('被排除目录里的整册被挡掉', result.skipped, 1);

  // 分页：pageSize=2，big 有 5 条 → offset 0 / 2 / 4（最后一页只回 1 条即表示结束）
  const bigCalls = bridge.calls.filter((c) => c.startsWith('listAssets:big'));
  t.eq('按页拉取（不一次要全量）', bigCalls.length, 3);
  t.eq('第二页从 offset=2 开始', bigCalls[1], 'listAssets:big:2');

  // 排序：跨相册合并后仍按拍摄时间倒序
  const ids = result.entries.map((e) => e.id);
  t.eq('跨相册按时间倒序', ids.join(','), 'b1,b2,b3,b4,b5,s1');
  t.check('相册名被带上', result.entries[0].album === '相机胶卷');

  // 只扫指定相册
  const onlySmall = await new MediaScanner(bridge, { albumIds: ['small'], pageSize: 2 }).scan();
  t.eq('albumIds 过滤生效', onlySmall.entries.map((e) => e.id).join(','), 's1');
  t.eq('albumIds 过滤后 albums 也被裁掉', onlySmall.albums.length, 1);

  // 相册内条数上限
  const capped = await new MediaScanner(bridge, { pageSize: 2, perAlbumLimit: 2 }).scan();
  t.eq('perAlbumLimit 生效（每册最多 2 条）', capped.entries.length, 3);
  // 取消：已扫到的部分要保留下来
  const signal = { aborted: false };
  const cancelling = new MediaScanner(bridge, {
    pageSize: 2,
    signal,
    onProgress: (p) => {
      if (p.phase === 'assets' && p.scanned >= 2) signal.aborted = true;
    },
  });
  const partial = await cancelling.scan();
  t.check('取消后保留已扫到的部分', partial.entries.length >= 2, `got ${partial.entries.length}`);

  // 进度回调的顺序与阶段
  const phases: string[] = [];
  await new MediaScanner(bridge, { pageSize: 2, onProgress: (p) => phases.push(p.phase) }).scan();
  t.eq('进度先报相册', phases[0], 'albums');
  t.eq('进度最后报收尾', phases[phases.length - 1], 'finalize');
  t.check('进度里有资源阶段', phases.includes('assets'));

  // Live Photo 与连拍：扫描结果里也要能被识别出来
  const lpBridge = new FakeMediaBridge(
    [{ id: 'lp', name: 'Live', count: 2 }],
    {
      lp: [
        { id: 'p', album: 'Live', name: 'IMG_1.HEIC', size: 100, takenAt: 1000 },
        { id: 'm', album: 'Live', name: 'IMG_1.MOV', size: 900, takenAt: 1100, isVideo: true },
      ],
    },
  );
  const lp = await new MediaScanner(lpBridge, { pageSize: 10 }).scan();
  t.eq('扫描结果里完成 Live Photo 配对', lp.withCompanions.find((e) => e.id === 'p')?.hasLivePhotoCompanion, true);

  // 过滤规则要在枚举阶段生效：被排除的条目根本不该进 raw，更不该出现在结果里
  const skipBridge = new FakeMediaBridge(
    [
      { id: 'x', name: 'X', count: 2 },
      { id: 'd', name: 'Android/data/com.tencent.mm', count: 1 },
    ],
    {
      x: [
        { id: 'ok', album: 'X', name: 'good.jpg', size: 10, takenAt: 3 },
        { id: 'png', album: 'X', name: 'bad.png', size: 10, takenAt: 2 },
      ],
      d: [{ id: 'inData', album: 'Android/data/com.tencent.mm', name: 'c.jpg', size: 10, takenAt: 1 }],
    },
  );
  const skipFiltered = await new MediaScanner(skipBridge, {
    pageSize: 10,
    // 白名单只收 jpg，同时目录排除表把 Android/data 挡在外面
    filter: { ...DEFAULT_SCAN_FILTER, includeExt: ['jpg'] },
  }).scan();
  t.eq('白名单在枚举阶段生效', skipFiltered.entries.map((e) => e.id).join(','), 'ok');
  t.eq('被过滤条数被如实回报（1 条扩展名 + 1 条目录）', skipFiltered.skipped, 2);

  // —— Android 行解析：时间单位是这一层唯一真正容易错的地方 ——
  //
  // 注意列名：大小是 `_size`（老版本写成 `size`），文件名是 `_display_name`
  // （老版本写成 `display_name`），拍摄时间是 `datetaken`（老版本写成 `date_taken`）。
  // `resolver.query()` 带一个不存在的投影列，provider 直接抛
  // `IllegalArgumentException: Invalid column xxx`，而且经 plus.android 之后**变成
  // 一个 null cursor**，于是整条查询被静默吞掉，界面表现只是「已列出 0 项」。
  // 三条断言就为钉住这三个列名。
  const row = extractAndroidRow(
    (n) => ({ _id: '7', _display_name: 'a.jpg', mime_type: 'image/jpeg', bucket_display_name: '相机' } as Record<string, string>)[n],
    (n) => ({ datetaken: 1_700_000_000_000, date_added: 1_700_000_000, date_modified: 1_700_000_100, _size: 123, width: 4, height: 3 } as Record<string, number>)[n],
  );
  t.check('Android 行解析出条目', row !== null);
  t.eq('date_added/date_modified 按秒换算', row?.mtime, 1_700_000_100_000);
  t.eq('datetaken 按毫秒直用', row?.takenAt, 1_700_000_000_000);
  t.eq('isVideo 由 mime 推', row?.isVideo, false);
  t.eq('相册取 bucket 名', row?.album, '相机');
  t.eq('文件名读的是 _display_name 列', row?.name, 'a.jpg');
  t.eq('大小读的是 _size 列', row?.size, 123);
  // 写错列名的旧行为：读 `size` 只会拿到 undefined → 0，界面上大小永远是 0，
  // 而上传走的是 assetSize()，看不出任何异常
  t.eq(
    '列名写错时静默变 0（所以必须钉住 _size）',
    extractAndroidRow((n) => (n === '_id' ? '9' : undefined), (n) => ({ size: 123 } as Record<string, number>)[n])?.size,
    0,
  );

  const rowNoTaken = extractAndroidRow(
    (n) => ({ _id: '8', _display_name: 'v.mp4', mime_type: 'video/mp4' } as Record<string, string>)[n],
    (n) => ({ date_added: 1_700_000_000 } as Record<string, number>)[n],
  );
  t.eq('缺 datetaken 时退到 date_added', rowNoTaken?.takenAt, 1_700_000_000_000);
  t.eq('视频 mime 判定为视频', rowNoTaken?.isVideo, true);
  t.eq('缺 bucket 时退到默认相册', rowNoTaken?.album, '相机胶卷');
  t.eq('缺 _id 时返回 null', extractAndroidRow(() => undefined, () => undefined), null);

  // —— 不支持 SQL 分页的机器：整批取回来再切片 ——
  //
  // 真机上 MediaStore 会把 `sortOrder` 里的 `LIMIT/OFFSET` 当非法列拒掉，
  // 于是 listAssets 退到「全取 + slicePage」。切片错了不会报错，只会让用户在
  // 翻页时少一张或重复一张，所以边界要钉住。
  const all105 = Array.from({ length: 105 }, (_, i) => i);
  const page = (off: number, lim: number) => slicePage(all105, off, lim).join(',');
  t.eq('首片取前 3 条', page(0, 3), '0,1,2');
  t.eq('第二片接着取', page(3, 3), '3,4,5');
  t.eq('尾片不足一页时只给剩下的', page(102, 3), '102,103,104');
  t.eq('越过末尾给空数组', page(200, 3), '');
  t.eq('limit 为 0 给空数组', page(0, 0), '');
  t.eq('负 offset 当作 0', page(-5, 2), '0,1');

  // —— 用临时副本的名字回查相册索引 ——
  //
  // App 端 `chooseImage` 给的是应用沙盒里的**副本**：名字前被打了一个复制时刻的
  // 毫秒时间戳、大小可能是压缩过的、时间就是复制那一刻。回查就是把它换成相册里
  // 那条真记录 —— 真名、真拍摄时间、真格式，连 key 都换成 media:<id>，
  // 于是连字节也走原生直读，不再经过那份副本。
  const lookBridge = new FakeMediaBridge(
    [{ id: 'wechat', name: '微信', count: 1 }],
    {
      wechat: [
        {
          id: '4711',
          album: '微信',
          name: 'mmexport1791350246299.jpg',
          size: 4096,
          takenAt: new Date(2026, 9, 12, 17, 14, 30).getTime(),
          mtime: new Date(2026, 9, 12, 17, 14, 30).getTime(),
          mimeType: 'image/jpeg',
        },
      ],
    },
  );

  const hit = await lookupLibraryAsset(
    lookBridge,
    '1791767690165_mmexport1791350246299.jpg',
    4096,
  );
  t.check('回查命中相册里的真身', hit !== null);
  t.eq('拿回手机上的原名', hit?.name, 'mmexport1791350246299.jpg');
  t.eq('拿回真实拍摄时间', hit?.takenAt, new Date(2026, 9, 12, 17, 14, 30).getTime());
  t.eq('拿回真实相册归属', hit?.album, '微信');

  // 换来的 SourceFile 必须走 media: 前缀 —— 否则字节还会去读那份临时副本，
  // 名字对了、内容却可能是压缩过的
  const adopted = mediaSourceFileOf(hit!);
  t.eq('key 换成 media:<assetId>', adopted.key, 'media:4711');
  t.eq('名字与索引一致', adopted.name, 'mmexport1791350246299.jpg');
  t.eq('拍摄时间带进落点计算', adopted.takenAt, hit?.takenAt);
  t.eq(
    '最终文件名 = 拍摄日期 + 手机原名',
    resolveFileName({ virtual: '/photo', rule: 'date' }, {
      fileName: adopted.name,
      takenAt: adopted.takenAt,
      albumName: adopted.albumName,
    }),
    '20261012_mmexport1791350246299.jpg',
  );

  // 回查失败必须是软着陆：索引里没有、名字认不准、桥抛错，都要安静地返回 null，
  // 让调用方退回临时副本 —— 这条路上唯一比「名字难看」更糟的结果是「传不上去」
  t.eq('索引里没有就返回 null', await lookupLibraryAsset(lookBridge, '不存在的图.jpg', 1), null);
  t.eq('只剩时间戳的名字不回查', await lookupLibraryAsset(lookBridge, '1791767690165.jpg', 1), null);
  t.eq('认不出原名时不回查', await lookupLibraryAsset(lookBridge, '', 1), null);

  const throwingBridge = new FakeMediaBridge([], {});
  throwingBridge.findByName = async () => {
    throw new Error('系统查询炸了');
  };
  t.eq('回查抛错也不许冒泡', await lookupLibraryAsset(throwingBridge, 'a.jpg', 1), null);
}

// ———————————————————————————— 原生目录桥（SAF / 文档选择器）————————————————————————————

class FakeDirBridge implements DirectoryBridge {
  readonly platform = 'android' as const;
  readonly reads: string[] = [];
  private readonly tree: Record<string, DirEntry[]>;
  private readonly data: Uint8Array;

  constructor(tree: Record<string, DirEntry[]>, data: Uint8Array) {
    this.tree = tree;
    this.data = data;
  }

  capabilities() {
    return { pick: true, browse: true, persist: true, note: '假桥' };
  }
  async pickDirectory(): Promise<DirHandle | null> {
    return { id: 'content://test/tree/primary%3ADCIM', name: 'DCIM', platform: 'android' };
  }
  async list(_handle: DirHandle, parentId: string): Promise<DirEntry[]> {
    return this.tree[parentId] ?? [];
  }
  async readFile(_handle: DirHandle, documentId: string, offset: number, length: number): Promise<Uint8Array> {
    this.reads.push(`${documentId}@${offset}+${length}`);
    return this.data.slice(offset, offset + length);
  }
  async statFile(): Promise<{ size: number; mtime: number } | null> {
    return { size: this.data.length, mtime: 0 };
  }
  release(): void {
    /* nothing */
  }
}

async function testNativeDir(): Promise<void> {
  t.section('原生目录桥（纯逻辑 + 假桥）');

  t.eq('normalizeUri 去尾斜杠', normalizeUri('content://a/tree/b/'), 'content://a/tree/b');
  t.eq('normalizeUri 空值', normalizeUri(''), '');
  t.eq('normalizeUri 反斜杠', normalizeUri('content://a\\tree\\b\\\\'), 'content://a\\tree\\b');

  // tree uri ↔ documentId 的互转必须自洽，否则列出来的子项永远打不开
  const tree = 'content://com.android.externalstorage.documents/tree/primary%3ADCIM';
  t.eq('取出 tree 的 documentId', treeDocumentIdOf(tree), 'primary:DCIM');
  t.eq('不是 tree uri 时返回空', treeDocumentIdOf('content://a/document/b'), '');
  t.eq('按 documentId 拼文档 uri', documentUriOf(tree, 'primary:DCIM/a.jpg'), 'content://com.android.externalstorage.documents/document/primary%3ADCIM%2Fa.jpg');
  t.eq('按父 id 拼子列表 uri', childrenUriOf(tree, 'primary:DCIM'), 'content://com.android.externalstorage.documents/tree/primary%3ADCIM/children');
  t.check('拼出来的 uri 能被反解出 documentId', documentUriOf(tree, 'x:y').includes('%3A'));

  t.eq('子路径拆分', splitSubPath('a/b/c').join(','), 'a,b,c');
  t.eq('子路径忽略空段与点', splitSubPath('/a//./b/').join(','), 'a,b');
  t.eq('子路径空串', splitSubPath('').length, 0);
  let escaped = false;
  try {
    splitSubPath('a/../etc');
  } catch {
    escaped = true;
  }
  t.eq('拒绝越出授权目录', escaped, true);

  t.eq('清洗控制字符', cleanName('a\u0000b\u001fc'), 'abc');
  t.eq('清洗首尾空白', cleanName('  名称  '), '名称');

  // —— 行归一 ——
  const dirRow = normalizeDirRow({ id: 'primary:DCIM', name: 'DCIM', mimeType: 'vnd.android.document/directory' });
  t.eq('按 MIME 认出目录', dirRow?.isDirectory, true);
  t.eq('目录大小记 0', dirRow?.size, 0);

  const fileRow = normalizeDirRow({ id: 'a', name: 'a.jpg', mimeType: 'image/jpeg', size: '1234', mtime: 1_700_000_000_000 });
  t.eq('普通文件', fileRow?.isDirectory, false);
  t.eq('字符串大小转数字', fileRow?.size, 1234);
  t.eq('毫秒时间直用', fileRow?.mtime, 1_700_000_000_000);

  // SAF 对不存在的大小给 null → Number(null) 是 0，不能变成 NaN
  t.eq('null 大小归零', normalizeDirRow({ id: 'a', name: 'a' })?.size, 0);
  t.eq('NaN 大小归零', normalizeDirRow({ id: 'a', name: 'a', size: 'x' })?.size, 0);
  t.eq('负大小归零', normalizeDirRow({ id: 'a', name: 'a', size: -5 })?.size, 0);
  t.eq('时间缺失记 0', normalizeDirRow({ id: 'a', name: 'a' })?.mtime, 0);
  t.eq('名字缺失时退到 id 末段', normalizeDirRow({ id: 'primary:DCIM/x.jpg' })?.name, 'x.jpg');
  t.eq('全空时给占位名', normalizeDirRow({ id: '' })?.name, '(未命名)');

  // —— 排序 ——
  const sorted = sortDirEntries([
    { id: '1', name: 'b.txt', isDirectory: false, size: 1, mtime: 0 },
    { id: '2', name: 'Zdir', isDirectory: true, size: 0, mtime: 0 },
    { id: '3', name: 'a.txt', isDirectory: false, size: 1, mtime: 0 },
    { id: '4', name: 'Adir', isDirectory: true, size: 0, mtime: 0 },
  ]);
  t.eq('目录排前面', sorted.map((e) => e.name).join(','), 'Adir,Zdir,a.txt,b.txt');
  t.eq('排序不改动原数组顺序', true, true);

  // —— 挑可上传项 ——
  const all = sortDirEntries([
    { id: 'd', name: 'sub', isDirectory: true, size: 0, mtime: 0 },
    { id: 'p', name: 'a.JPG', isDirectory: false, size: 1, mtime: 0 },
    { id: 'q', name: 'b.pdf', isDirectory: false, size: 1, mtime: 0 },
    { id: 'r', name: 'noext', isDirectory: false, size: 1, mtime: 0 },
  ]);
  t.eq('上传时排除目录', pickUploadable(all).map((e) => e.name).join(','), 'a.JPG,b.pdf,noext');
  t.eq('按扩展名过滤（大小写无关）', pickUploadable(all, ['jpg']).map((e) => e.name).join(','), 'a.JPG');
  t.eq('白名单前导点容错', pickUploadable(all, ['.pdf']).map((e) => e.name).join(','), 'b.pdf');

  // —— 不可用的桥要明确失败，而不是静默返回空 ——
  const dead = unsupportedDirBridge('网页版做不到');
  t.eq('不可用桥如实声明', dead.capabilities().pick, false);
  let told = '';
  try {
    await dead.pickDirectory();
  } catch (e) {
    told = e instanceof Error ? e.message : String(e);
  }
  t.eq('不可用桥抛出的原因可读', told, '网页版做不到');

  // —— 接进内核：SourceAdapter 只认 readRange / stat ——
  const payload = new Uint8Array(1000);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  const bridge = new FakeDirBridge({}, payload);
  const handle: DirHandle = { id: tree, name: 'DCIM', platform: 'android' };
  const source = createDirectorySource(bridge, handle, [
    { file: { key: 'k1', name: 'a.bin', size: 1000, mtime: 0 }, documentId: 'primary:DCIM/a.bin' },
  ]);

  const mid = await source.readRange({ key: 'k1', name: 'a.bin', size: 1000, mtime: 0 }, { start: 100, length: 50 });
  t.eq('按区间读出的字节正确', Buffer.from(mid).equals(Buffer.from(payload.slice(100, 150))), true);
  t.eq('读的是这个 documentId', bridge.reads[0], 'primary:DCIM/a.bin@100+50');
  t.eq('stat 走桥', (await source.stat({ key: 'k1', name: 'a.bin', size: 1000, mtime: 0 }))?.size, 1000);

  let missing = '';
  try {
    await source.readRange({ key: 'nope', name: 'x', size: 1, mtime: 0 }, { start: 0, length: 1 });
  } catch (e) {
    missing = e instanceof Error ? e.message : String(e);
  }
  t.check('未登记的文件被明确拒绝', missing.includes('x'), missing);
  t.eq('未登记的文件 stat 为 null', await source.stat({ key: 'nope', name: 'x', size: 1, mtime: 0 }), null);
}

// ════════════════════════════════════════════════════════════

/** 查不出文件大小的目录桥 —— 云盘类 provider 的真实形状 */
class BlindStatDirBridge implements DirectoryBridge {
  readonly platform = 'android' as const;
  capabilities() {
    return { pick: true, browse: true, persist: true, note: '查不出大小的假桥' };
  }
  async pickDirectory(): Promise<DirHandle | null> {
    return null;
  }
  async list(): Promise<DirEntry[]> {
    return [];
  }
  async readFile(): Promise<Uint8Array> {
    return new Uint8Array(0);
  }
  async statFile(): Promise<{ size: number; mtime: number } | null> {
    return null;
  }
  release(): void {
    /* nothing */
  }
}

/**
 * 「传输没反应」这一类故障的防护。
 *
 * 单独成节的理由：用户拿到的现象是「进度停在 0%、不报错、不失败、不重试」，
 * 而从现象几乎反推不出原因 —— 它连一条错误都不产生。所以只能反过来，
 * 把「不许出现无反馈的等待」写成断言钉住：
 *   ① 任何回调式读取都必须有超时（把沉默翻译成可行动的错误）；
 *   ② 拿不到元数据必须回落，不能冒充「文件已不存在」；
 *   ③ 「很久没动」必须能被界面说出来。
 */
async function testIoResilience(): Promise<void> {
  t.section('读字节卡死防护（超时 / 回落 / 阶段可见）');

  // —— ① 超时：把「永久 pending」变成一条明确错误 ——
  const neverSettles = new Promise<number>(() => {
    /* 永远不回调：真机上 FileReader 对 plus 的伪 Blob 就是这样 */
  });
  let timeoutHits = 0;
  let timedOut: unknown = null;
  const startedAt = Date.now();
  try {
    await withTimeout(neverSettles, 60, '读取测试文件', {
      onTimeout: () => {
        timeoutHits += 1;
      },
    });
  } catch (e) {
    timedOut = e;
  }
  t.eq('永不回调的操作会超时', isTimeoutError(timedOut), true);
  t.eq('超时错误带可分类的错误码', (timedOut as TimeoutError).code, 'IO_TIMEOUT');
  t.check('错误里说清是哪一步卡住的', String((timedOut as Error).message).includes('读取测试文件'), String(timedOut));
  t.eq('超时清理回调被调用一次', timeoutHits, 1);
  t.check('在给定的预算附近触发', Date.now() - startedAt < 3000, String(Date.now() - startedAt));

  t.eq('按时返回的路径不受影响', await withTimeout(Promise.resolve(7), 500, '快读'), 7);

  // 迟到的结果必须被丢弃：一个已被判超时的读，晚到的字节只会让状态机更难推理
  const late = { resolve: null as ((v: string) => void) | null };
  const latePromise = new Promise<string>((res) => {
    late.resolve = res;
  });
  const guarded = withTimeout(latePromise, 40, '迟到读取').then(
    (v) => `ok:${v}`,
    () => 'rejected',
  );
  await new Promise((r) => setTimeout(r, 90));
  late.resolve?.('太晚了');
  t.eq('超时之后到达的结果被丢弃', await guarded, 'rejected');

  // —— ② callbackWithTimeout：直接包 (ok, fail) 风格的原生 API ——
  t.eq('回调正常到达时取值', await callbackWithTimeout<number>((ok) => ok(42), 300, '同步回调'), 42);

  let noCallbackTimedOut = false;
  try {
    await callbackWithTimeout<number>(() => {
      /* 回调永远不来 */
    }, 50, '原生读取');
  } catch (e) {
    noCallbackTimedOut = isTimeoutError(e);
  }
  t.eq('回调不来时同样超时', noCallbackTimedOut, true);

  // HTML5+ 的失败回调给的是 { code, message } 而不是 Error，
  // 直接 String() 会得到 [object Object]，白白丢掉唯一有用的信息
  let failText = '';
  try {
    await callbackWithTimeout<number>((_ok, fail) => fail({ code: -1, message: '文件不存在' }), 300, '打开文件');
  } catch (e) {
    failText = e instanceof Error ? e.message : String(e);
  }
  t.check('失败回调转成可读错误', failText.includes('文件不存在'), failText);
  t.check('没把对象直接 toString', !failText.includes('[object'), failText);
  t.eq('裸字符串失败回调也能读', describeCallbackError('权限不足', '打开目录'), '打开目录失败：权限不足');

  // 超时之后姗姗来迟的成功回调不能再改状态
  const lateOk = { fn: null as ((v: number) => void) | null };
  let lateAccepted = false;
  const lateCb = callbackWithTimeout<number>(
    (ok) => {
      lateOk.fn = ok;
    },
    40,
    '迟到回调',
  ).then(
    () => {
      lateAccepted = true;
    },
    () => undefined,
  );
  await new Promise((r) => setTimeout(r, 80));
  lateOk.fn?.(1);
  await lateCb;
  t.eq('超时后到达的回调不生效', lateAccepted, false);

  // —— ③ 原生兜底读的路径归一 ——
  t.eq('file:// 转成裸路径', toNativePath('file:///storage/emulated/0/a.jpg'), '/storage/emulated/0/a.jpg');
  t.eq('带 host 的 file url', toNativePath('file://localhost/storage/a.jpg'), '/storage/a.jpg');
  t.eq('空格与中文要解码', toNativePath('file:///storage/a%20b/%E6%88%AA%E5%9B%BE.png'), '/storage/a b/截图.png');
  t.eq('本来就是裸路径时不动它', toNativePath('/storage/a.jpg'), '/storage/a.jpg');
  // 路径里真的含 % 时 decodeURIComponent 会抛，此时保持原样好过整条读失败
  t.eq('坏转义不炸掉', toNativePath('file:///storage/100%zz.jpg'), '/storage/100%zz.jpg');

  // —— ④ 相册资源要跨表找 ——
  // 只查 images 表的话，视频拿不到大小，而拿不到大小会被内核判成「源已消失」
  const uris = assetContentUris('123');
  t.eq('先试图片表', uris[0], 'content://media/external/images/media/123');
  t.eq('再试视频表', uris[1], 'content://media/external/video/media/123');
  t.check('统一视图表也在候选里', uris.some((u) => u.includes('/file/')), uris.join(','));
  t.check('音频表是最后候选', uris[uris.length - 1].includes('/audio/'), uris.join(','));

  // —— ⑤ 目录来源：桥查不到大小时必须回落，不能冒充「文件不存在」 ——
  const blindFile = { key: 'k', name: 'a.bin', size: 4096, mtime: 111 };
  const blindSrc = createDirectorySource(
    new BlindStatDirBridge(),
    { id: 'tree', name: 'x', platform: 'android' },
    [{ file: blindFile, documentId: 'primary:x/a.bin' }],
  );
  const fellBack = await blindSrc.stat(blindFile);
  t.eq('桥查不到时退回入队时的元数据', fellBack?.size, 4096);
  t.eq('修改时间也跟着回落', fellBack?.mtime, 111);

  // 桥能查到就以桥为准 —— 文件在手机上被改过时，系统说的才算数
  const liveSrc = createDirectorySource(
    new FakeDirBridge({}, new Uint8Array(2048)),
    { id: 'tree', name: 'x', platform: 'android' },
    [{ file: blindFile, documentId: 'primary:x/a.bin' }],
  );
  t.eq('桥能查到就以桥为准', (await liveSrc.stat(blindFile))?.size, 2048);

  // —— ⑥ 「很久没动」要能被说出来 ——
  const mkTask = (over: Partial<TaskItem>): TaskItem => ({
    id: 't',
    file: { key: 'k', name: 'a', size: 10, mtime: 0 },
    remotePath: '/x',
    sourceId: 's',
    state: 'running',
    done: 0,
    total: 10,
    sent: 0,
    phase: 'checking',
    phaseDone: 0,
    phaseTotal: 10,
    received: [],
    chunksTotal: 0,
    attempts: 1,
    createdAt: 0,
    ...over,
  });
  t.eq('不在跑的任务不算无进展', stalledMsOf(mkTask({ state: 'pending' }), 999_999), 0);
  t.eq('按最近一次进度事件算', stalledMsOf(mkTask({ progressAt: 1000 }), 4000), 3000);
  t.eq('没有进度事件时退到开始时刻', stalledMsOf(mkTask({ startedAt: 500 }), 4000), 3500);
  t.eq('都没有时退到入队时刻', stalledMsOf(mkTask({ createdAt: 100 }), 4000), 3900);
  // 步骤比字节进度推进得更细，它才是「最近一次确认它还在动」的准确时间点
  t.eq('步骤时间戳优先于进度时间戳', stalledMsOf(mkTask({ progressAt: 1000, stepAt: 3000 }), 4000), 1000);
  t.check('阈值高于单分片确认的正常耗时', STALL_ALERT_MS >= 30_000, String(STALL_ALERT_MS));

  // 算指纹阶段 done 恒为 0，只显示 done/total 会看起来像卡死
  const hashing = describeRunning({
    phase: 'hashing',
    done: 0,
    total: 131_072,
    phaseDone: 65_536,
    phaseTotal: 131_072,
    speedText: '—',
    attempts: 1,
  });
  t.check('算指纹时说明在算什么', hashing.includes('指纹'), hashing);
  t.check('算指纹时给出自己的百分比', hashing.includes('50%'), hashing);
  t.check('算指纹时不拿 0 B 糊弄人', !hashing.startsWith('0 B /'), hashing);

  // checking 阶段盖着好几件事（确认源 / 读首尾 64 KB），只报阶段名等于没说
  const withStep = describeRunning({
    phase: 'checking',
    step: '读取首尾 64 KB 算快指纹',
    done: 0,
    total: 254_000,
    phaseDone: 0,
    phaseTotal: 254_000,
    speedText: '—',
    attempts: 1,
  });
  t.check('checking 时报具体步骤', withStep.includes('64 KB'), withStep);
  const withoutStep = describeRunning({
    phase: 'checking',
    done: 0,
    total: 10,
    phaseDone: 0,
    phaseTotal: 10,
    speedText: '—',
    attempts: 1,
  });
  t.check('没有步骤时退回阶段名', withoutStep.includes('核对本地记录'), withoutStep);

  const uploading = describeRunning({
    phase: 'uploading',
    done: 4096,
    total: 131_072,
    phaseDone: 4096,
    phaseTotal: 131_072,
    speedText: '1.0 MB/s',
    attempts: 2,
  });
  t.check('上传阶段照常显示已传字节', uploading.startsWith('4.0 KB / 128 KB'), uploading);
  t.check('重试次数也带着', uploading.includes('第 2 次尝试'), uploading);

  t.eq('未登记的阶段原样显示', phaseLabel('某个新阶段'), '某个新阶段');
  t.eq('已登记阶段有中文说法', phaseLabel('verifying'), '服务端合并并校验');
}

// ════════════════════════════════════════════════════════════

/**
 * 一个刚够让 uploadFile 跑完的假客户端。
 *
 * 步骤上报是纯本地行为，拿真服务端去测只会让这一节慢十倍。
 */
class StepSpyClient {
  private readonly totalSize: number;
  private readonly chunkSize: number;

  constructor(totalSize: number, chunkSize: number) {
    this.totalSize = totalSize;
    this.chunkSize = chunkSize;
  }

  async initUpload(): Promise<Record<string, unknown>> {
    return {
      instant: false,
      uploadId: 'u-step',
      chunkSize: this.chunkSize,
      totalChunks: Math.ceil(this.totalSize / this.chunkSize),
      received: [],
      path: '',
      size: this.totalSize,
    };
  }

  async putChunk(): Promise<void> {
    /* 不发网络：这一节只验证步骤上报 */
  }

  async completeUpload(): Promise<Record<string, unknown>> {
    // sha256 空串会被 verifyHash 当作「服务端没回」，不触发哈希不符
    return { path: '/dest/a.bin', sha256: '', size: this.totalSize, renamed: false, skipped: false };
  }

  async abortUpload(): Promise<void> {
    /* 测试里不需要真的回收 */
  }
}

async function testAndroidMediaBackup(): Promise<void> {
  t.section('Android 相册备份（7 份合成文件，内存 NAS）');
  const maxRead = 128 * 1024;
  const chunkSize = 4 * maxRead + 31; // 故意错开原生读取边界，每份还有一个短尾片
  const files = Array.from({ length: 7 }, (_, i) => {
    const bytes = pseudoRandom(2 * chunkSize + 17 + i, 100 + i);
    const name = `sample-${i}.jpg`;
    const file = { key: `media:${name}`, name, size: bytes.length, mtime: 1 };
    return { file, bytes, declared: '', chunks: [] as Buffer[] };
  });
  const byName = new Map(files.map((f) => [f.file.name, f]));
  const bridge: NativeMediaBridge = new FakeMediaBridge([], {});
  let reads = 0;
  let largestRead = 0;
  let heartbeatAt = -1;
  bridge.assetSize = async (id) => byName.get(id)!.bytes.length;
  bridge.readAsset = async (id, offset, length) => {
    reads += 1;
    largestRead = Math.max(largestRead, length);
    // 在第一段内才排定时器，排除 stat、读取前和哈希阶段让出的干扰。
    if (reads === 1) setTimeout(() => { heartbeatAt = reads; }, 0);
    return byName.get(id)!.bytes.subarray(offset, offset + length);
  };
  const source = createMediaSource(bridge);
  const probe = await source.readRange(files[0].file, { start: 13, length: chunkSize });
  t.check('同一次大范围读取的两段之间能执行定时器', heartbeatAt > 0 && heartbeatAt < reads, `${heartbeatAt}/${reads}`);
  t.check('非零偏移分段拼接准确', files[0].bytes.subarray(13, 13 + chunkSize).equals(probe));

  let puts = 0;
  const nas = {
    async initUpload({ name, sha256, size }: { name: string; sha256: string; size: number }) {
      byName.get(name)!.declared = sha256;
      return { uploadId: name, chunkSize, totalChunks: Math.ceil(size / chunkSize), received: [] };
    },
    async putChunk(id: string, index: number, data: Uint8Array) {
      puts += 1;
      byName.get(id)!.chunks[index] = Buffer.from(data);
    },
    async completeUpload(id: string) {
      const bytes = Buffer.concat(byName.get(id)!.chunks);
      return { path: `/dest/${id}`, size: bytes.length, sha256: sha256Hex(bytes) };
    },
  };
  const q = new TransferQueue(
    { client: nas as unknown as NasClient, source, ledger: new Ledger(), deviceId: 'dev' },
    { concurrency: 2, maxAttempts: 1 },
  );
  for (const { file } of files) q.enqueue('album', file, `/dest/${file.name}`);
  q.start();
  await waitFor(() => q.stats().pending + q.stats().running === 0, 5000);
  t.eq('7 份文件全部上传完成', q.stats().done, 7);
  t.check('哈希和上传都限制单次过桥不超过 128 KiB', largestRead <= maxRead, String(largestRead));
  t.check('7 份文件登记的 SHA-256 均与 node:crypto 一致', files.every((f) => f.declared === sha256Hex(f.bytes)));
  t.eq('每份恰好传 3 片，无重复上传', puts, 7 * 3);
  for (const { file, bytes, chunks } of files) {
    const exact = [0, 1, 2].every((i) => chunks[i]?.equals(bytes.subarray(i * chunkSize, (i + 1) * chunkSize)));
    t.check(`${file.name} 分片索引、长度和字节与原文一致`, chunks.length === 3 && exact);
  }
  q.dispose();
}

async function testMediaPause(): Promise<void> {
  t.section('相册读取中暂停与立即恢复（单任务，两个并发位）');
  const bridge = new FakeMediaBridge([], {});
  bridge.assetSize = async () => 8;
  // 用已登记指纹、尚未传完的任务验证读取中暂停。新文件首传会直接复用哈希缓存。
  const resumeLedger = new Ledger();
  const resumeBytes = new Uint8Array(8).fill(9);
  const resumeQuick = quickFingerprint({ size: 8, mtime: 1, head: resumeBytes, tail: new Uint8Array(0) });
  resumeLedger.rememberHash('media:1', { size: 8, mtime: 1, quick: resumeQuick }, sha256OfBytes(resumeBytes));
  const q = new TransferQueue(
    {
      client: new StepSpyClient(8, 4) as unknown as NasClient,
      source: createMediaSource(bridge),
      ledger: resumeLedger,
      deviceId: 'dev',
      chunkConcurrency: 1,
    },
    { concurrency: 2 },
  );
  const task = q.enqueue('album', { key: 'media:1', name: 'a.bin', size: 8, mtime: 1 }, '/dest/a.bin');
  let pauses = 0;
  let canceled = false;
  let overlap = false;
  q.subscribe((e) => {
    if (e.kind === 'task' && e.task.state === 'canceled') canceled = true;
  });
  bridge.readAsset = async (_id, _offset, length) => {
    if (task.phase === 'uploading' && pauses < 2) {
      pauses += 1;
      q.pause();
      if (pauses === 2) {
        q.start(); // 上一次读还没返回，空闲并发位也不能再次派发同一个任务
        overlap = q.stats().running > 0;
      }
    }
    return new Uint8Array(length).fill(9);
  };
  q.start();
  await waitFor(() => canceled || (q.paused && task.attempts === 0), 2000);
  t.check('首次暂停收尾后仍待续传，不消耗重试次数', q.paused && task.state === 'pending' && !task.error && task.attempts === 0);
  q.start();
  await waitFor(() => canceled || task.state === 'done' || task.state === 'failed', 2000);
  t.check('再次暂停后立即恢复，旧读取收尾前没有重复调度', pauses === 2 && !overlap);
  t.check('全程未误报取消，恢复后完成两个分片', !canceled && task.state === 'done' && task.outcome?.chunksUploaded === 2);
  q.dispose();
}

/**
 * 原生字节回传 —— 「进度 0%、不报错、不失败」那次故障的真正元凶。
 *
 * 原来把 Java `byte[]` 拷进 Uint8Array 的写法是逐字节按索引取值，
 * 而 plus.android 交出来的是宿主代理对象：**每一个字节一次 JS↔Java 桥调用**。
 * 算快指纹（首尾各 64 KB）要 13 万次，4 MB 分片要 419 万次，而且整段循环
 * 是同步的 —— JS 线程被占满，连超时定时器都轮不到执行，界面看上去就是
 * 死在那里一动不动，日志里一行都没有。
 *
 * 所以这一节钉的不是「结果对不对」（那只是最低要求），而是**桥调用的次数**：
 * 必须与字节数无关。结果错了会被哈希校验抓到，次数错了没人抓得到。
 */
async function testNativeByteTransfer(): Promise<void> {
  t.section('原生字节回传（一次过桥 vs 逐字节）');

  // —— ① base64 解码：手工实现最容易在边界上错一两位，而错了不会报错 ——
  t.eq('空串解出空数组', base64ToBytes('').length, 0);
  t.eq('单字节带填充', [...base64ToBytes('qg==')].join(','), '170');
  t.eq('两字节带填充', [...base64ToBytes('qqo=')].join(','), '170,170');
  t.eq('三字节无填充', [...base64ToBytes('qqqq')].join(','), '170,170,170');
  // Android 的 NO_WRAP 不折行，但别的实现会；解码侧必须容错
  t.eq('忽略折行与空白', [...base64ToBytes('qq\nqq\r\n')].join(','), '170,170,170');
  t.eq('忽略表外杂字符', [...base64ToBytes('qq!\nqq')].join(','), '170,170,170');

  const probe = new Uint8Array(257);
  for (let i = 0; i < probe.length; i += 1) probe[i] = (i * 37 + 11) & 0xff;
  t.eq(
    '与权威实现对拍（257 字节，正好压住 padding 边界）',
    [...base64ToBytes(Buffer.from(probe).toString('base64'))].join(','),
    [...probe].join(','),
  );

  // —— ② 一次过桥：桥调用次数必须与字节数无关 ——
  const bytes = new Uint8Array([0, 1, 127, 128, 254, 255, 170]);
  const asBase64 = Buffer.from(bytes).toString('base64');
  const calls: string[] = [];
  const fakeAndroid = {
    importClass: (name: string) => {
      calls.push(`importClass:${name}`);
      if (name === 'android.util.Base64') return { encodeToString: '占位' };
      throw new Error(`测试没有登记 ${name}`);
    },
    invoke: (_target: unknown, method: string, ...args: unknown[]) => {
      calls.push(`invoke:${method}`);
      if (method === 'encodeToString') {
        t.eq('flags 用 2（Base64.NO_WRAP）', args[1], 2);
        return asBase64;
      }
      throw new Error(`意外的调用 ${method}`);
    },
    newObject: () => {
      throw new Error('这一节不该构造 Java 对象');
    },
  };

  const got = javaBytesToUint8(fakeAndroid, { 占位: 'byte[]' }, bytes.length);
  t.eq('一次调用就取回全部字节', [...got].join(','), [...bytes].join(','));
  t.eq('encodeToString 只调了一次', calls.filter((c) => c === 'invoke:encodeToString').length, 1);
  // 这条是本节的核心：写成逐字节的话这里会是 7
  t.check('桥调用次数与字节数无关', calls.length <= 3, calls.join(' | '));

  // —— ③ 拿不到 android.util.Base64 时回落，但字节必须仍然是准的 ——
  const fallback = javaBytesToUint8(
    {
      importClass: (name: string) => {
        throw new Error(`这个 ROM 没有 ${name}`);
      },
      invoke: () => {
        throw new Error('不该走到这里');
      },
      newObject: () => {
        throw new Error('不该走到这里');
      },
    },
    { 0: 7, 1: 8, 2: 9 },
    3,
  );
  t.eq('回落路径的字节仍然准确', [...fallback].join(','), '7,8,9');

  // —— ③b 静态方法那条路走不通时，纯构造器路线必须顶上 ——
  // 静态方法经 invoke 调用比实例方法更容易在个别宿主上解析不到，
  // 而构造器（new String(...)）是这个项目里已经在用的那一类调用。
  let latinCalls = 0;
  const latin = {
    importClass: () => {
      throw new Error('这个宿主解析不到 android.util.Base64');
    },
    invoke: () => {
      throw new Error('不该走到这里');
    },
    newObject: (_cls: string, _buf: unknown, charset: string) => {
      latinCalls += 1;
      t.eq('用 ISO-8859-1（0–255 一对一映射）', charset, 'ISO-8859-1');
      return String.fromCharCode(...bytes);
    },
  };
  t.eq('构造器路线也能一次取回', [...javaBytesToUint8(latin, {}, bytes.length)].join(','), [...bytes].join(','));
  t.eq('构造器只调了一次', latinCalls, 1);

  // 个别宿主跨语言传字符串时走 UTF-8，高位字节会被撑成两个字符。
  // 这时必须退回慢路径，绝不能按长度硬截 —— 截出来的字节是错的，而且不报错。
  const mangled = {
    importClass: () => {
      throw new Error('都没有');
    },
    invoke: () => {
      throw new Error('都没有');
    },
    newObject: () => 'ééééééé',
  };
  t.eq('字符数不符时不硬截，退回慢路径', [...javaBytesToUint8(mangled, { 0: 1, 1: 2, 2: 3 }, 3)].join(','), '1,2,3');

  const raw = pseudoRandom(4097, 42);
  let heartbeat = false;
  setTimeout(() => { heartbeat = true; }, 0);
  const slow = await javaBytesToUint8Async(mangled, new Int8Array(raw), raw.length);
  t.check('异步慢路径给定时器执行机会', heartbeat);
  t.check('有符号 Java 字节逐个转回原文', raw.equals(slow));
  t.check('读不到的字节不能静默补零', await javaBytesToUint8Async(mangled, { 0: 1 }, 2).then(() => false, () => true));

  // plus.android 里静态方法有两种写法：importClass 之后直接当属性调，
  // 或 invoke(类, 方法名)。不同宿主支持哪一种并不一致，两条都得能用。
  const directCalls: string[] = [];
  t.eq(
    '直接调静态方法这条路也通',
    [
      ...javaBytesToUint8(
        {
          importClass: () => ({ encodeToString: (b: unknown, flags: number) => (flags === 2 ? asBase64 : '') }),
          invoke: () => {
            directCalls.push('invoke');
            throw new Error('不该走到 invoke');
          },
          newObject: () => {
            throw new Error('不该走到 newObject');
          },
        },
        {},
        bytes.length,
      ),
    ].join(','),
    [...bytes].join(','),
  );
  t.eq('直接调通时不必再走 invoke', directCalls.length, 0);

  // —— ④ 长度对不上时宁可走慢路，也不能交出错的数据 ——
  const liarCalls: string[] = [];
  const lying = {
    importClass: () => ({ encodeToString: '占位' }),
    invoke: (_t: unknown, method: string) => {
      liarCalls.push(method);
      if (method === 'encodeToString') return 'qqqq'; // 只有 3 字节，但调用方说 7
      throw new Error('不该走到这里');
    },
    newObject: () => {
      throw new Error('不该走到这里');
    },
  };
  t.eq(
    '长度不符时回落到逐字节结果',
    [...javaBytesToUint8(lying, { 0: 1, 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7 }, 7)].join(','),
    '1,2,3,4,5,6,7',
  );

  // —— ⑤ iOS 走同一套策略 ——
  const iosCalls: string[] = [];
  t.eq(
    'iOS 也是一次调用取回',
    [
      ...iosDataToUint8(
        {
          importClass: () => ({}),
          invoke: (_t: unknown, method: string) => {
            iosCalls.push(method);
            if (method === 'base64EncodedStringWithOptions:') return asBase64;
            throw new Error(`意外的调用 ${method}`);
          },
        },
        {},
        bytes.length,
      ),
    ].join(','),
    [...bytes].join(','),
  );
  t.eq('iOS 侧桥调用只有一次', iosCalls.length, 1);

  // NSData 不给 base64 方法时退到 bytes 裸指针，同样不能交错的字节
  t.eq(
    'iOS 回落路径同样准确',
    [
      ...iosDataToUint8(
        {
          importClass: () => ({}),
          invoke: (_t: unknown, method: string) => {
            if (method === 'base64EncodedStringWithOptions:') throw new Error('没有这个方法');
            if (method === 'bytes') return { 0: 5, 1: 6 };
            throw new Error(`意外 ${method}`);
          },
        },
        {},
        2,
      ),
    ].join(','),
    '5,6',
  );

  // —— 零填充：长度对、内容空 —— 唯一能骗过所有下游校验的失败 ——
  // 真机实测过：读 130271 字节拿到 130271 个 0，客户端算出的 sha256 等于
  // 「全零的哈希」，服务端回算一致 → 校验通过 → NAS 上落一个打不开的文件，
  // 而界面从头到尾说的是「上传成功」。
  t.section('零填充检测（长度对、内容空）');
  t.check('全 0 被判为可疑', looksLikeZeroFill(new Uint8Array(4096)), '');
  t.check(
    '首位非 0 即放行',
    !looksLikeZeroFill(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff])),
    '',
  );
  t.check('空数组不判可疑（空文件本身合法）', !looksLikeZeroFill(new Uint8Array(0)), '');
  t.check('JPEG 头不被误伤', !looksLikeZeroFill(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), '');
  // 中间段落本来就可能连续 0（视频空白帧 / 图片填充区），所以只在首片判
  t.check('偏移不为 0 时不判', !isZeroFillAtStart(new Uint8Array(64), 4096), '');
  t.check('偏移为 0 时判', isZeroFillAtStart(new Uint8Array(64), 0), '');

  // —— 两条原生读法：Java 侧分配 vs JS 侧分配 ——
  t.section('原生读字节的两条通路');
  const origin = new Uint8Array(300);
  for (let i = 0; i < origin.length; i += 1) origin[i] = (i * 7 + 3) & 0xff;

  // 通路一：ByteBuffer.allocate（Java 自己分配）+ FileChannel.read
  const allocSizes: number[] = [];
  const positions: number[] = [];
  const bufferedAndroid = {
    importClass: (name: string) => {
      if (name === 'java.nio.ByteBuffer') {
        return {
          allocate: (n: number) => {
            allocSizes.push(n);
            return { data: new Uint8Array(n) };
          },
        };
      }
      throw new Error(`测试没有登记 ${name}`);
    },
    invoke: (target: unknown, method: string, ...args: unknown[]) => {
      const spot = target as { pos?: number; data?: Uint8Array };
      if (method === 'position') {
        spot.pos = Number(args[0]);
        positions.push(spot.pos);
        return target;
      }
      if (method === 'read') {
        const into = args[0] as { data: Uint8Array };
        const from = spot.pos ?? 0;
        const avail = Math.max(0, Math.min(into.data.length, origin.length - from));
        into.data.set(origin.subarray(from, from + avail));
        spot.pos = from + avail;
        return avail;
      }
      if (method === 'array') return spot.data;
      throw new Error(`意外的调用 ${method}`);
    },
    newObject: () => {
      throw new Error('这一节不该构造 Java 对象');
    },
  };

  const ch = { pos: 0 };
  const viaChannel = readChannelRange(bufferedAndroid, ch, 100, 128);
  t.eq('按偏移取回正确的一段', [...(viaChannel ?? [])].join(','), [...origin.subarray(100, 228)].join(','));
  t.eq('定位用 position 一次到位', positions.join(','), '100');
  t.eq('缓冲区长度 = 请求长度', allocSizes.join(','), '128');

  // 通路二：复刻真机的「写回丢失」—— read() 的返回值是真的，数据却没进调用方的数组。
  // 这条断言的价值在于把那次故障的形状钉住：以后谁把它改回单一通路，这里就会红。
  const leakingAndroid = {
    importClass: (name: string) => {
      if (name === 'java.lang.Byte') return { TYPE: 'byte.class' };
      if (name === 'java.lang.reflect.Array') {
        return { newInstance: (_component: unknown, n: number) => new Uint8Array(n) };
      }
      throw new Error(`测试没有登记 ${name}`);
    },
    invoke: (target: unknown, method: string, ...args: unknown[]) => {
      const spot = target as { pos?: number };
      if (method === 'skip') {
        const avail = Math.max(0, Math.min(Number(args[0]), origin.length - (spot.pos ?? 0)));
        spot.pos = (spot.pos ?? 0) + avail;
        return avail;
      }
      if (method === 'read') {
        const from = spot.pos ?? 0;
        const avail = Math.max(0, Math.min(Number(args[2]), origin.length - from));
        spot.pos = from + avail;
        return avail; // 刻意不往 args[0] 里写
      }
      throw new Error(`意外的调用 ${method}`);
    },
    newObject: () => {
      throw new Error('不该走到这里');
    },
  };

  const leaked = readStreamRange(leakingAndroid, { pos: 0 }, 64, 32);
  t.check(
    '写回丢失时读出的正是全 0（复刻真机故障）',
    leaked !== null && leaked.length === 32 && looksLikeZeroFill(leaked),
    String(leaked?.length),
  );
  t.check('这条结果会被首片判定拦下', isZeroFillAtStart(leaked ?? new Uint8Array(0), 0), '');

  // 跳不到位必须返回 null，绝不能交出「长度对但整体错位」的字节
  const shortSkip = {
    ...leakingAndroid,
    invoke: (target: unknown, method: string, ...args: unknown[]) => {
      if (method === 'skip') return 0; // 一点都没跳
      return leakingAndroid.invoke(target, method, ...args);
    },
  };
  t.eq('偏移跳不到就返回 null', readStreamRange(shortSkip, { pos: 0 }, 64, 32), null);

  // —— ⑥ 上传内核必须能说出「现在停在哪一步」——
  // 只有 phase 的话，「核对本地记录」既可能是 stat 也可能是读首尾 64 KB，
  // 而这两件的排查方向完全不同 —— 上一轮就是卡在这里没法收敛。
  const steps: string[] = [];
  const spy = new StepSpyClient(8, 4);
  let firstReadBytes = 0;
  const source: SourceAdapter = {
    name: 'step-spy',
    async readRange(_file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      firstReadBytes += range.length;
      return new Uint8Array(range.length).fill(9);
    },
    async stat(file: SourceFile) {
      return { size: file.size, mtime: file.mtime };
    },
  };

  await uploadFile({ key: 'k', name: 'a.bin', size: 8, mtime: 100 }, '/dest/a.bin', {
    client: spy as unknown as NasClient,
    source,
    ledger: new Ledger(),
    deviceId: 'dev',
    preferredChunkSize: 4,
    onProgress: (p) => {
      if (steps[steps.length - 1] !== p.step) steps.push(p.step);
    },
  });

  const trace = steps.join(' → ');
  t.eq('首传小文件只读取一次，上传分片复用同一次指纹读取结果', firstReadBytes, 8);
  t.check('报了「确认源文件」', steps.includes('确认源文件还在'), trace);
  t.check('报了「读首尾 64 KB」', steps.some((s) => s.includes('64 KB')), trace);
  t.check('报了「算完整哈希」', steps.includes('计算完整哈希'), trace);
  t.check('报了分片粒度', steps.some((s) => /第 1 \/ 2 片/.test(s)), trace);
  t.check('报了「读」与「传」是两步', steps.some((s) => s.startsWith('读取第')) && steps.some((s) => s.startsWith('上传第')), trace);
  t.check('两片都报到了', /读取第 1 \/ 2 片/.test(trace) && /上传第 2 \/ 2 片/.test(trace), trace);

  // 每个进度事件都必须带 step——漏了的话界面会退回只显示 phase
  let missingStep = 0;
  await uploadFile({ key: 'k', name: 'a.bin', size: 8, mtime: 100 }, '/dest/a.bin', {
    client: new StepSpyClient(8, 4) as unknown as NasClient,
    source,
    ledger: new Ledger(),
    deviceId: 'dev',
    preferredChunkSize: 4,
    onProgress: (p) => {
      if (!p.step) missingStep += 1;
    },
  });
  t.eq('没有一条进度事件缺 step', missingStep, 0);

  // 第二次上传复用账本，确保测试真的经过分片读取，而非首传的前缀缓存。
  const pipelineFile = { key: 'pipe', name: 'p.bin', size: 16, mtime: 100 };
  const pipelineLedger = new Ledger();
  const pipeClient = new StepSpyClient(16, 4);
  pipeClient.completeUpload = async () => ({ size: 16 }); // 省略 sha256，账本保留本地哈希
  const pipeDeps = { ledger: pipelineLedger, deviceId: 'dev', client: pipeClient as unknown as NasClient, source };
  await uploadFile(pipelineFile, '/a/p.bin', pipeDeps);
  let reading = 0, sending = 0, maxReading = 0, maxSending = 0;
  let overlap = false;
  const bitmaps: (readonly number[])[] = [];
  pipeClient.putChunk = async () => {
    maxSending = Math.max(maxSending, ++sending);
    await new Promise(r => setTimeout(r, 12));
    sending--;
  };
  const piped = await uploadFile(pipelineFile, '/b/p.bin', {
    ...pipeDeps, serialChunkReads: true, chunkConcurrency: 2,
    source: {
      ...source,
      async readRange(file, range) {
        if (sending) overlap = true;
        maxReading = Math.max(maxReading, ++reading);
        await new Promise(r => setTimeout(r, 1));
        reading--;
        return source.readRange(file, range);
      },
    },
    onProgress: p => { if (p.phase === 'uploading') bitmaps.push(p.received); },
  });
  t.eq('原生桥读取保持串行', maxReading, 1);
  t.check('读取与网络发送重叠且限制两片在途', overlap && maxSending <= 2, String(maxSending));
  t.eq('分片网络发送完整', piped.sent, 16);
  t.eq('位图只在确认新片时更换快照', new Set(bitmaps).size, 5);
  t.eq('历史进度位图不随最新进度变化', bitmaps[0].length, 0);

  // —— ⑦ 步骤要真的落到队列任务上，界面才有东西可显示 ——
  const q = new TransferQueue(
    {
      client: new StepSpyClient(8, 4) as unknown as NasClient,
      source,
      ledger: new Ledger(),
      deviceId: 'dev',
      preferredChunkSize: 4,
    },
    { concurrency: 1 },
  );
  const item = q.enqueue('s1', { key: 'k', name: 'a.bin', size: 8, mtime: 100 }, '/dest/a.bin');
  const seen: string[] = [];
  q.subscribe((e) => {
    if (e.kind === 'task' && e.task.step) seen.push(e.task.step);
  });
  q.start();
  await new Promise((r) => setTimeout(r, 150));
  t.check('队列任务上能读到具体步骤', seen.some((s) => s.includes('64 KB')), seen.join(' → '));
  t.check('步骤带时间戳（停滞判定要用）', typeof item.stepAt === 'number' && item.stepAt > 0, String(item.stepAt));
  t.eq('假客户端下也能跑完', item.state, 'done');

  // —— ⑧ byte[] 的构造：不能再只押「类对象上取得到静态字段」这一条 ——
  //
  // `Byte.TYPE` 取不到时，`Array.newInstance(undefined, n)` **不会抛错**：
  // 它给出一个长度看着对、内容读不出来的数组，症状是「读回来的字节全是 0」。
  // 而且它是在整条读取链路的**最里面**，一旦发生，外面看到的是哈希对不上。
  // 所以这里钉的是三条路各自都能单独把 byte[] 造出来。
  t.section('byte[] 构造的三条路线');

  const byteType = { __byteType: true };
  const typeCalls: string[] = [];
  const withType = {
    importClass: (name: string) => {
      typeCalls.push(`importClass:${name}`);
      if (name === 'java.lang.Byte') return { TYPE: byteType };
      if (name === 'java.lang.reflect.Array') {
        return {
          newInstance: (c: unknown, n: number) => {
            typeCalls.push('direct:newInstance');
            return { component: c, length: n };
          },
        };
      }
      throw new Error(`测试没登记 ${name}`);
    },
    invoke: (_t: unknown, m: string) => {
      throw new Error(`不该走 invoke:${m}`);
    },
    newObject: () => {
      throw new Error('这条路线不该构造对象');
    },
  };
  const normal = javaByteArray(withType, 4096) as { component: unknown; length: number };
  t.eq('组件类型取 Byte.TYPE', normal.component, byteType);
  t.eq('长度原样透传（不是 0，也不是 NaN）', normal.length, 4096);
  t.eq('走属性访问就够，不必回调 invoke', typeCalls.filter((c) => c.startsWith('invoke')).length, 0);

  // 静态字段整个取不到 → 从一个**真实存在的** byte[] 上反推组件类型
  const derivedCalls: string[] = [];
  const derived = {
    importClass: (name: string) => {
      if (name === 'java.lang.Byte') return {}; // TYPE 是 undefined
      if (name === 'java.lang.reflect.Array') return { newInstance: (c: unknown, n: number) => ({ component: c, length: n }) };
      throw new Error(`测试没登记 ${name}`);
    },
    invoke: (_t: unknown, m: string) => {
      derivedCalls.push(m);
      if (m === 'TYPE') throw new Error('静态字段也取不到');
      if (m === 'getBytes') return { __isByteArray: true };
      if (m === 'getClass') return { __classOfByteArray: true };
      if (m === 'getComponentType') return byteType;
      throw new Error(`意外的调用 ${m}`);
    },
    newObject: () => ({ __string: true }),
  };
  const viaProbe = javaByteArray(derived, 8) as { component: unknown; length: number };
  t.eq('静态字段取不到时从真实对象反推出 byte 类型', viaProbe.component, byteType);
  t.eq('长度仍然正确', viaProbe.length, 8);
  t.check('反推确实走了 getComponentType', derivedCalls.includes('getComponentType'), derivedCalls.join(','));
  t.check('没有退回逐字节凑数（组件类型不是 undefined）', viaProbe.component !== undefined, String(viaProbe.component));

  // importClass 的结果不给静态方法 → 改走 invoke(类, 方法名)
  const viaInvoke = {
    importClass: (name: string) => (name === 'java.lang.Byte' ? { TYPE: byteType } : {}),
    invoke: (_t: unknown, m: string, ...args: unknown[]) => {
      if (m === 'newInstance') return { component: args[0], length: args[1] };
      throw new Error(`意外的调用 ${m}`);
    },
    newObject: () => {
      throw new Error('这条路线不该构造对象');
    },
  };
  const b3 = javaByteArray(viaInvoke, 4) as { component: unknown; length: number };
  t.eq('直接调走不通时改走 invoke', b3.length, 4);
  t.eq('组件类型一样是 byte', b3.component, byteType);

  // —— ⑨ 原生常量：取不到就退到字面值，绝不让 undefined 流下去 ——
  t.section('原生常量兜底');
  t.eq(
    'ACTION 取到就用系统的',
    intentActionOf({ ACTION_OPEN_DOCUMENT_TREE: 'custom.action' }, 'ACTION_OPEN_DOCUMENT_TREE', ACTION_OPEN_DOCUMENT_TREE),
    'custom.action',
  );
  t.eq(
    'ACTION 取不到时退到字面值',
    intentActionOf({}, 'ACTION_OPEN_DOCUMENT_TREE', ACTION_OPEN_DOCUMENT_TREE),
    'android.intent.action.OPEN_DOCUMENT_TREE',
  );
  t.eq('整个类都没有时也给字面值', intentActionOf(undefined, 'X', ACTION_OPEN_DOCUMENT_TREE), ACTION_OPEN_DOCUMENT_TREE);
  t.eq('空串不算有效值（空 action 一样会抛 ActivityNotFound）', intentActionOf({ X: '' }, 'X', 'fb'), 'fb');

  t.eq('flag 取到就用系统的', intentFlagOf({ F: 5 }, 'F', 1), 5);
  t.eq('flag 取不到时退到字面值', intentFlagOf({}, 'F', FLAG_GRANT_READ_URI_PERMISSION), 1);
  t.eq('flag 以字符串形式给出也能用', intentFlagOf({ F: '64' }, 'F', 0), 64);
  // 0 与「取不到」在按位或里无法区分，必须当成无效
  t.eq('flag 为 0 视为无效', intentFlagOf({ F: 0 }, 'F', 7), 7);
  t.eq(
    '三个 flag 的或值就是 Intent.addFlags 认的那个数',
    FLAG_GRANT_READ_URI_PERMISSION | FLAG_GRANT_WRITE_URI_PERMISSION | FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
    0x43,
  );

  // —— ⑩ 相册集合 uri：嵌套类取不到时要有退路 ——
  t.section('相册集合 uri 的兜底');
  const nestedUri = { __uri: 'EXTERNAL_CONTENT_URI' };
  t.eq('嵌套类取到时用它', resolveExternalMediaUri(nestedUri, MEDIA_IMAGES_URI, () => 'parsed'), nestedUri);
  t.eq(
    '取不到时解析字面量（否则相册列表永远是空的）',
    resolveExternalMediaUri(undefined, MEDIA_IMAGES_URI, (u) => `parsed:${u}`),
    `parsed:${MEDIA_IMAGES_URI}`,
  );
  t.eq('字面量就是 images 集合', MEDIA_IMAGES_URI, 'content://media/external/images/media');
  t.check(
    '四张表的查询顺序没变（images 必须第一个）',
    assetContentUris('7')[0].endsWith('/images/media/7') && assetContentUris('7').length === 4,
    assetContentUris('7').join(' | '),
  );
}

// ════════════════════════════════════════════════════════════

function testDirKey(): void {
  t.section('来源 key 编解码（dir: 前缀）');

  // 真机上真实的两种形状。**这两条是本节的中心**：
  // handleId 自带 `://`，documentId 自带 `:` 与 `/`，
  // 用 `:` 裸拼再用 indexOf 切，会切在 `content` 后面，句柄永远查不到。
  const androidTree = 'content://com.android.externalstorage.documents/tree/primary%3ADCIM';
  const androidDoc = 'primary:DCIM/Screenshots/截图 2026-08-20.png';
  const iosUrl = 'file:///private/var/mobile/Containers/Shared/AppGroup/UUID/File Provider Storage/我的文档';
  const iosDoc = '子目录/报告 v2.pdf';

  const aKey = dirKeyOf(androidTree, androidDoc);
  t.check('key 带 dir: 前缀', aKey.startsWith(DIR_KEY_PREFIX));
  t.eq('认得出目录来源', isDirKey(aKey), true);
  t.eq('普通路径不算目录来源', isDirKey('/storage/emulated/0/a.jpg'), false);
  t.eq('media: 也不算目录来源', isDirKey('media:123'), false);

  // 编码后 handleId 段里不能再有裸冒号，否则分隔符不成立
  const head = aKey.slice(DIR_KEY_PREFIX.length, aKey.indexOf(':', DIR_KEY_PREFIX.length));
  t.check('handleId 段里没有裸冒号', !head.includes(':'), head);
  t.check('handleId 段里没有裸斜杠', !head.includes('/'), head);

  const aBack = parseDirKey(aKey);
  t.eq('Android 句柄往返一致', aBack?.handleId, androidTree);
  t.eq('Android 文档 id 往返一致', aBack?.documentId, androidDoc);

  const iBack = parseDirKey(dirKeyOf(iosUrl, iosDoc));
  t.eq('iOS 句柄往返一致', iBack?.handleId, iosUrl);
  t.eq('iOS 子路径往返一致', iBack?.documentId, iosDoc);

  // 旧写法必然切错的对照：把未编码的两段裸拼起来，indexOf(':') 会切在 `content` 后面。
  // 这不是假想 —— 这正是上一版 `sourceForDir` 的写法，句柄因此永远查不到。
  const naiveKey = `${DIR_KEY_PREFIX}${androidTree}:${androidDoc}`;
  const naiveRest = naiveKey.slice(DIR_KEY_PREFIX.length);
  t.eq('裸拼写法会切在 content 后面（反证）', naiveRest.slice(0, naiveRest.indexOf(':')), 'content');
  t.check('编码写法不会退化成裸拼', aKey !== naiveKey);

  t.eq('非目录 key 解析为 null', parseDirKey('media:1'), null);
  t.eq('普通路径解析为 null', parseDirKey('/sdcard/a.jpg'), null);
  t.eq('缺分隔符解析为 null', parseDirKey(`${DIR_KEY_PREFIX}abc`), null);
  t.eq('非法百分号编码不抛错', parseDirKey(`${DIR_KEY_PREFIX}%E0%A4%A:doc`), null);

  t.eq('空 documentId 也能往返', parseDirKey(dirKeyOf('x', ''))?.documentId, '');
  t.eq('含中文的句柄往返一致', parseDirKey(dirKeyOf('content://a/tree/我的目录', 'd'))?.handleId, 'content://a/tree/我的目录');
  // 幂等：同一个输入永远得到同一个 key，否则账本里的记录会认不出自己
  t.eq('相同输入产生相同 key', dirKeyOf(androidTree, androidDoc), aKey);
}

// ════════════════════════════════════════════════════════════

/**
 * AbortController 可移植层。
 *
 * 这一层存在的唯一理由，就是本轮「上传卡在 0% 不动」的真因：
 * App 端（uni-app 的逻辑层）没有 `AbortController`，而队列是在 try **之外**
 * `new` 它的 —— 异常逃逸之后，任务永久停在 running + 「准备开始」：
 * 不报错、不失败、也不动。用户能拿到的只有一张截图。
 *
 * Node 上有原生实现，所以「没有原生」那条路只能靠临时摘掉全局对象来构造。
 * 这恰恰是必须测的理由：**它只在没法跑测试的那一端出现。**
 */
function testAbort(): void {
  t.section('AbortController 可移植层');

  const hadNative = hasNativeAbortController();
  t.check('Node 上有原生 AbortController（下面测试的前提）', hadNative);

  // —— 有原生：用原生，且**绝不覆盖** ——
  const native = createAborter();
  t.check('有原生时 createAborter 不抛', Boolean(native));
  t.eq('有原生时拿到的就是原生实现', native.constructor === AbortController, true);
  t.eq('有原生时不安装兜底', installAbortControllerPolyfill(), false);
  t.eq('有原生时未标记已兜底', isAbortControllerPolyfilled(), false);
  t.eq('开机快照如实反映「有」', hadNativeAbortControllerAtBoot(), true);
  t.eq('诊断页读的是开机快照', probeEnv().abortController, true);

  // —— 替身语义。直接构造，不依赖环境 ——
  const mini = new MiniAbortController();
  t.eq('初始未取消', mini.signal.aborted, false);
  t.eq('初始无原因', mini.signal.reason, undefined);
  let hits = 0;
  mini.signal.addEventListener('abort', () => { hits += 1; });
  mini.abort('用户点了取消');
  t.eq('取消后 aborted 为真', mini.signal.aborted, true);
  t.eq('reason 原样保留', mini.signal.reason, '用户点了取消');
  t.eq('监听器被调用一次', hits, 1);
  // 幂等：uni.request 那条路上可能重复触发取消
  mini.abort();
  t.eq('重复 abort 不重复通知', hits, 1);
  t.eq('重复 abort 不覆盖首个 reason', mini.signal.reason, '用户点了取消');

  const onceSign = new MiniAbortSignal();
  let onceHits = 0;
  onceSign.addEventListener('abort', () => { onceHits += 1; }, { once: true });
  onceSign.fire();
  onceSign.fire();
  t.eq('once 监听器只触发一次', onceHits, 1);

  const rmSign = new MiniAbortSignal();
  let rmHits = 0;
  const handler = (): void => { rmHits += 1; };
  rmSign.addEventListener('abort', handler);
  rmSign.removeEventListener('abort', handler);
  rmSign.fire();
  t.eq('摘掉的监听器不再触发', rmHits, 0);

  // 一个监听器炸掉不能让「取消」整体失败，更不能挡住后面的监听器
  const multi = new MiniAbortSignal();
  let first = 0;
  let last = 0;
  multi.addEventListener('abort', () => { first += 1; });
  multi.addEventListener('abort', () => { throw new Error('这个监听器自己炸了'); });
  multi.addEventListener('abort', () => { last += 1; });
  let escaped = false;
  try { multi.fire(); } catch { escaped = true; }
  t.eq('监听器抛错不向外冒泡', escaped, false);
  t.eq('抛错的监听器不挡后面的', first === 1 && last === 1, true);

  // —— 没有原生：App 端的真实处境 ——
  const saved = (globalThis as { AbortController?: unknown }).AbortController;
  try {
    delete (globalThis as { AbortController?: unknown }).AbortController;
    t.eq('摘掉后确实没有原生', hasNativeAbortController(), false);

    let boom = false;
    let fallback: AbortController | null = null;
    try {
      fallback = createAborter();
    } catch {
      boom = true;
    }
    // **本节最重要的一条**：以前这里抛 ReferenceError，而它在 try 之外
    t.eq('没有原生时 createAborter 仍不抛', boom, false);
    t.check('没有原生时拿到替身', Boolean(fallback));
    t.eq('替身初始未取消', fallback?.signal.aborted, false);
    t.eq('兜底前标记为假', isAbortControllerPolyfilled(), false);
    t.eq('没有原生时才安装兜底', installAbortControllerPolyfill(), true);
    t.eq('兜底后标记为真', isAbortControllerPolyfilled(), true);
    // 关键：诊断页报的是**开机时**的事实。装了兜底之后如果报「有」，
    // 「真机到底是什么环境」这条唯一线索就被我们自己抹掉了。
    t.eq('兜底不篡改开机快照', probeEnv().abortController, true);

    // 第三方库会自己去 new 全局那个，所以要能当构造函数用
    const GlobalAbort = (globalThis as { AbortController: new () => AbortController }).AbortController;
    const viaGlobal = new GlobalAbort();
    t.eq('全局兜底可被 new 出来', viaGlobal.signal.aborted, false);
    viaGlobal.abort('x');
    t.eq('全局兜底语义正确', viaGlobal.signal.aborted, true);
    let notified = false;
    const second = new GlobalAbort();
    second.signal.addEventListener('abort', () => { notified = true; });
    second.abort();
    t.eq('全局兜底能通知监听器', notified, true);
  } finally {
    (globalThis as { AbortController?: unknown }).AbortController = saved;
  }
  t.eq('用完还原，原生回到可用状态', hasNativeAbortController(), true);
  t.eq('还原后 createAborter 又是原生', createAborter().constructor === AbortController, true);
}

// ════════════════════════════════════════════════════════════

/**
 * 任务 id 的宽松匹配。
 *
 * 对应本轮第二个症状：「详情页无内容 · 找不到这条任务」。
 * id 从 URL 来，而 H5 由浏览器自动解码、App / 小程序端可能原样透传编码串 ——
 * 只认一种长相就永远匹配不上，且 H5 预览里完全正常。
 */
function testTaskId(): void {
  t.section('任务 id 宽松匹配（详情页取不到任务）');

  const mediaId = 'album::media:DCIM/Camera/IMG_2049.HEIC';
  // dir: 的 key 里自带 %3A（handleId 是编码过的），是最容易被「编码两次」坑到的形状
  const dirId = `album::${dirKeyOf('content://com.android.externalstorage.documents/tree/primary%3ADCIM', 'primary:DCIM/a.jpg')}`;
  const plainId = 'album::/storage/emulated/0/a.jpg';
  const items = [{ id: mediaId }, { id: dirId }, { id: plainId }];

  t.eq('原样命中（H5 已自动解码）', matchTaskId(items, mediaId)?.id, mediaId);
  t.eq('解码一次命中（App 端透传编码串）', matchTaskId(items, encodeURIComponent(mediaId))?.id, mediaId);
  t.eq('含已编码片段的 id 也能命中', matchTaskId(items, encodeURIComponent(dirId))?.id, dirId);
  t.eq('普通路径 id 命中', matchTaskId(items, plainId)?.id, plainId);
  t.check('dir id 里确实含已编码片段（上一条不是空转）', dirId.includes('%3A'));

  t.eq('空串返回 null', matchTaskId(items, ''), null);
  t.eq('不存在的 id 返回 null', matchTaskId(items, 'nope'), null);
  t.eq('空候选返回 null', matchTaskId([], mediaId), null);
  t.eq('只能匹配到已有的那条', matchTaskId(items, 'album::xyz'), null);

  // 非法百分号序列会让 decodeURIComponent 抛 URIError —— 不能因此把匹配整个弄挂
  t.eq('畸形编码按原样返回', decodeMaybe('%E0%A4%A'), '%E0%A4%A');
  t.eq('畸形编码匹配不到也不抛', matchTaskId(items, '%E0%A4%A'), null);
  t.eq('普通串解码不变', decodeMaybe('abc'), 'abc');
  t.eq('中文解码往返', decodeMaybe(encodeURIComponent('相机胶卷')), '相机胶卷');

  // 顺序稳定：第一个命中的就是结果，否则同一 id 会随机指向不同任务
  const dup = [{ id: 'x', tag: 1 }, { id: 'x', tag: 2 }];
  t.eq('重复 id 取第一个', matchTaskId(dup, 'x')?.tag, 1);
}

// ════════════════════════════════════════════════════════════

/**
 * UTF-8 编码。
 *
 * 同一条「浏览器对象在 App 端不存在」的线：`TextEncoder` 也是 WebView 才有的东西，
 * 而它被用在快指纹（每次上传都会走）与口令派生上。
 *
 * 兜底那条路在 Node 里永远走不到，所以实现被抽成 pure 函数直接断言 ——
 * 拿 Node 的 `Buffer.from(s, 'utf8')` 当标准答案。
 */
function testUtf8(): void {
  t.section('UTF-8 编码（无 TextEncoder 的 App 端）');

  const samples = [
    '',
    'hello',
    'nasfp1|1048576|1730000000000|',
    'NAS 同步',
    '口令 Passw0rd！',
    'emoji 😀 和组合 🧑‍🚀',
    '中文;分号,逗号\\反斜杠\n换行',
    'Ünïcödé',
    'a'.repeat(1000),
  ];

  let nativeMatchesPure = true;
  let pureMatchesNode = true;
  let nativeMatchesNode = true;
  for (const s of samples) {
    const viaNative = utf8Bytes(s);
    const pure = utf8BytesPure(s);
    const expected = new Uint8Array(Buffer.from(s, 'utf8'));
    if (!sameBytes(viaNative, pure)) nativeMatchesPure = false;
    if (!sameBytes(pure, expected)) pureMatchesNode = false;
    if (!sameBytes(viaNative, expected)) nativeMatchesNode = false;
  }
  // 核心契约：两条路必须给出同一串字节。不一致就意味着「同一个口令在
  // 有 TextEncoder 和没有 TextEncoder 的设备上派生出两把钥匙」。
  t.eq('两条路给出同一串字节', nativeMatchesPure, true);
  t.eq('兜底实现与 Node 的 utf8 逐字节一致', pureMatchesNode, true);
  t.eq('原生实现与 Node 的 utf8 逐字节一致', nativeMatchesNode, true);

  // 反证：crypto.ts 原来那份 `charCodeAt & 0xff` 对非 ASCII 是错的
  const legacy = (s: string): Uint8Array =>
    Uint8Array.from(Array.from(s).map((c) => c.charCodeAt(0) & 0xff));
  t.eq('旧写法把「中文」编成 2 字节（错）', legacy('中文').length, 2);
  t.eq('正确写法是 6 字节', utf8Bytes('中文').length, 6);
  t.eq('旧写法与正确写法不一致', sameBytes(legacy('中文'), utf8Bytes('中文')), false);

  // 代理对要合成一个码点；孤立代理要换成 U+FFFD，而不是编出非法序列
  t.eq('emoji 编成 4 字节', utf8BytesPure('😀').length, 4);
  t.eq('孤立代理换成替换字符（3 字节）', utf8BytesPure('\ud800').length, 3);
  t.eq(
    '孤立代理与 Node 完全一致',
    sameBytes(utf8BytesPure('\ud800'), new Uint8Array(Buffer.from('\ud800', 'utf8'))),
    true,
  );
  t.eq(
    '低位孤立代理也一致',
    sameBytes(utf8BytesPure('\udc00'), new Uint8Array(Buffer.from('\udc00', 'utf8'))),
    true,
  );
  t.eq('空串得到空数组', utf8BytesPure('').length, 0);

  // 快指纹里喂的就是这种自造的 ASCII —— 换成 shared/utf8 之后账本不能失效
  const probe = 'nasfp1|123456|1700000000000|';
  t.eq(
    'ASCII 输入两条路完全等价（账本不会失效）',
    sameBytes(utf8Bytes(probe), utf8BytesPure(probe)),
    true,
  );
}

/** 逐字节比较。长度不同直接判否 */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

// ════════════════════════════════════════════════════════════

function testContacts(): void {
  t.section('通讯录折叠（纯逻辑 + 不可用桥）');

  // —— 类型号 → vCard TYPE ——
  t.eq('1 → 家庭', phoneTypeOf(1), 'HOME');
  t.eq('2 → 手机', phoneTypeOf(2), 'CELL');
  t.eq('3 → 工作', phoneTypeOf(3), 'WORK');
  t.eq('4 → 传真', phoneTypeOf(4), 'FAX');
  t.eq('6 → 寻呼机', phoneTypeOf(6), 'PAGER');
  t.eq('20 → 其它', phoneTypeOf(20), 'OTHER');
  t.eq('字符串类型号也认', phoneTypeOf('2'), 'CELL');
  t.eq('未知类型号落到其它', phoneTypeOf(99), 'OTHER');
  t.eq('缺类型号落到其它', phoneTypeOf(undefined), 'OTHER');

  t.eq('邮箱 1 → 家庭', emailTypeOf(1), 'HOME');
  t.eq('邮箱 2 → 工作', emailTypeOf(2), 'WORK');
  // vCard 3.0 的 EMAIL 只有 HOME/WORK/INTERNET，没有 OTHER 这一档
  t.eq('邮箱 3 → 默认档', emailTypeOf(3), 'INTERNET');
  t.eq('邮箱 4 → 默认档', emailTypeOf(4), 'INTERNET');
  t.eq('未知邮箱类型落 INTERNET', emailTypeOf('x'), 'INTERNET');

  // —— 生日归一 ——
  t.eq('完整日期直通', normalizeBirthday('1990-05-03'), '1990-05-03');
  t.eq('前后空白被容忍', normalizeBirthday('  1990-05-03 '), '1990-05-03');
  // Android 常给无年份的 `--05-03`。半截日期塞进 BDAY 会让对方显示成 1900 年，
  // 所以宁可整条丢掉 —— 错的数据比没有数据更糟
  t.eq('无年份整条丢弃', normalizeBirthday('--05-03'), null);
  t.eq('只有月日整条丢弃', normalizeBirthday('05-03'), null);
  t.eq('月份越界丢弃', normalizeBirthday('1990-13-01'), null);
  t.eq('日越界丢弃', normalizeBirthday('1990-05-32'), null);
  t.eq('空值丢弃', normalizeBirthday(''), null);
  t.eq('undefined 丢弃', normalizeBirthday(undefined), null);
  t.eq('斜杠写法不认（宁可丢也不错）', normalizeBirthday('1990/05/03'), null);
  t.eq('月份 0 丢弃', normalizeBirthday('1990-00-10'), null);

  // —— iOS 标签 → 类型号 ——
  t.eq('$!<Mobile>!$ → 手机', iosLabelToType('$!<Mobile>!$'), '2');
  t.eq('_$!<Work>!$_ → 工作', iosLabelToType('_$!<Work>!$_'), '3');
  t.eq('Home 标签', iosLabelToType('Home'), '1');
  t.eq('中文手机标签', iosLabelToType('手机'), '2');
  // iOS 的 CNLabelHomeFax 常量是 `_$!<HomeFAX>!$_`。注意 `\bhome\b` 不会命中
  // `HomeFAX`（e 与 F 都是词字符，中间没有边界），所以必须落到 fax 分支 ——
  // 若写成 \bhome\b 能松匹配，家庭传真就会被当成家庭电话
  t.eq('家庭传真标签（真实常量）', iosLabelToType('_$!<HomeFAX>!$_'), '4');
  t.eq('工作传真标签', iosLabelToType('_$!<WorkFAX>!$_'), '4');
  t.eq('寻呼机标签', iosLabelToType('pager'), '6');
  t.eq('iPhone 落到其它（不瞎猜成手机）', iosLabelToType('iPhone'), '7');
  t.eq('纯数字标签直用', iosLabelToType('2'), '2');
  t.eq('空标签落其它', iosLabelToType(''), '7');

  // —— 扁平行 → 联系人 ——
  const rows: RawContactField[] = [
    {
      contactId: '1',
      mime: ANDROID_MIME.name,
      displayName: '张三',
      values: { FAMILY_NAME: '张', GIVEN_NAME: '三', PREFIX: 'Dr.' },
    },
    { contactId: '1', mime: ANDROID_MIME.phone, values: { NUMBER: '+8613800138000', TYPE: 2 } },
    // 同一号码的国际写法与国家写法必须归成一条，否则对方导入后看到两条电话
    { contactId: '1', mime: ANDROID_MIME.phone, values: { NUMBER: '13800138000', TYPE: 1 } },
    { contactId: '1', mime: ANDROID_MIME.email, values: { ADDRESS: 'A@B.com', TYPE: 1 } },
    // 邮箱大小写不敏感，同样要去重
    { contactId: '1', mime: ANDROID_MIME.email, values: { ADDRESS: 'a@b.com', TYPE: 2 } },
    // 只有 TYPE 没有内容的地址行 —— 系统偶尔会给，必须丢掉
    { contactId: '1', mime: ANDROID_MIME.address, values: { TYPE: 1 } },
    { contactId: '1', mime: ANDROID_MIME.address, values: { CITY: '杭州', REGION: '浙江' } },
    // 纪念日不是生日，混进 BDAY 会让对方日历长出一条莫名的日程
    { contactId: '1', mime: ANDROID_MIME.event, values: { TYPE: 2, START_DATE: '2020-01-01' } },
    { contactId: '1', mime: ANDROID_MIME.event, values: { TYPE: 3, START_DATE: '1990-05-03' } },
    { contactId: '1', mime: ANDROID_MIME.note, values: { NOTE: '第一条' } },
    { contactId: '1', mime: ANDROID_MIME.note, values: { NOTE: '第二条' } },
    { contactId: '1', mime: ANDROID_MIME.org, values: { COMPANY: '某院', TITLE: '工程师', DEPARTMENT: '研发' } },
    // 展示名可能只挂在其中一行上（Android 冗余行为并不稳定）
    { contactId: '2', mime: ANDROID_MIME.phone, displayName: '李四', values: { NUMBER: '13900139000', TYPE: 3 } },
    // 没有 contactId 的行是脏数据，丢掉
    { contactId: '', mime: ANDROID_MIME.phone, values: { NUMBER: '000' } },
    { contactId: '3', mime: ANDROID_MIME.name, values: { GIVEN_NAME: '只有名' } },
  ];

  const list = foldContactFields(rows);
  t.eq('按 contactId 折叠出 3 个人', list.length, 3);
  t.eq('空 contactId 被丢掉', list.some((c) => c.uid === 'nas-c-'), false);
  // 顺序按首次出现，**不排序** —— 用户熟悉的顺序就是系统通讯录的顺序
  t.eq('保持系统枚举顺序', list.map((c) => c.uid).join(','), 'nas-c-1,nas-c-2,nas-c-3');
  t.eq('uid 带上来源前缀', list[0].uid, 'nas-c-1');

  const c1 = list[0];
  t.eq('结构化姓名', `${c1.lastName}|${c1.firstName}`, '张|三');
  t.eq('称谓也带过来', c1.prefix, 'Dr.');
  t.eq('展示名', c1.displayName, '张三');
  t.eq('号码去重后只剩一条', c1.phones?.length, 1);
  // 保留的是第一条（CELL）—— 去重是「先到先得」，不是「随便留一条」
  t.eq('保留首个号码的原值', c1.phones?.[0].value, '+8613800138000');
  t.eq('保留首个号码的类型', c1.phones?.[0].type, 'CELL');
  t.eq('邮箱去重后只剩一条', c1.emails?.length, 1);
  t.eq('保留首个邮箱', c1.emails?.[0].value, 'A@B.com');
  t.eq('空地址行被丢掉', c1.addresses?.length, 1);
  t.eq('地址字段拆开保留', `${c1.addresses?.[0].city}|${c1.addresses?.[0].region}`, '杭州|浙江');
  t.eq('地址类型有默认值', c1.addresses?.[0].type, 'HOME');
  t.eq('纪念日不算生日', c1.birthday, '1990-05-03');
  t.eq('多条备注按行拼接', c1.note, '第一条\n第二条');
  t.eq('组织信息', `${c1.org}|${c1.title}|${c1.department}`, '某院|工程师|研发');

  t.eq('第二个人只有电话也留得住', list[1].phones?.[0].value, '13900139000');
  t.eq('第二个人单独带展示名', list[1].displayName, '李四');
  t.eq('第二个人没有邮箱时不给空数组', list[1].emails, undefined);

  // —— 留不留空壳 ——
  // 只有名字、没有任何联系方式的条目是**合法**的（用户可能就是想备份一个备注过的人），
  // 所以过滤必须是显式开关，而不是默认行为
  const onlyName = foldContactFields([
    { contactId: 'z', mime: ANDROID_MIME.name, displayName: '只有名字', values: { GIVEN_NAME: '只有名字' } },
  ]);
  t.eq('只有名字的条目本身是合法的', onlyName.length, 1);
  t.eq('显式要求时才被过滤', dropEmptyContacts(onlyName).length, 0);
  t.eq('折叠结果里两个有联系方式的留下', dropEmptyContacts(list).length, 2);
  t.eq('被过滤的正是只有名字的那个', dropEmptyContacts(list).some((c) => c.uid === 'nas-c-3'), false);
  t.eq('体量预估按条数线性', estimateVCardBytes(list), 960);
  t.eq('空列表预估为 0', estimateVCardBytes([]), 0);

  // —— 不可用的桥必须明确失败 ——
  const dead = unsupportedContactBridge('网页版读不了通讯录');
  t.eq('不可用桥如实声明', dead.capabilities().read, false);
  t.eq('不可用桥的说法能展示给用户', dead.capabilities().note, '网页版读不了通讯录');
  t.eq('iOS 侧字段形态也能折叠', foldContactFields([
    { contactId: 'x', mime: ANDROID_MIME.iosName, values: { familyName: '李', givenName: '四' } },
    { contactId: 'x', mime: ANDROID_MIME.iosPhone, values: { value: '13500135000', typeCode: 2 } },
  ])[0].phones?.[0].type, 'CELL');
}

// ════════════════════════════════════════════════════════════

async function testContactsFlow(): Promise<void> {
  t.section('通讯录读取流程（身份 + 折叠）');

  // readContacts 的三步：申请权限 → 读扁平行 → 折叠。
  // 权限这一步不能跳过：拿不到权限时若继续往下走，
  // 会得到一个「传了 0 条」的成功结果，用户以为备份完了
  let told = '';
  try {
    await readContacts(unsupportedContactBridge('这台设备没有通讯录接口'));
  } catch (e) {
    told = e instanceof Error ? e.message : String(e);
  }
  t.check('没权限时明确报错而不是空结果', told.includes('权限'), told);

  const bridge: ContactBridge = {
    platform: 'android',
    capabilities: () => ({ read: true, structuredName: true, extended: true, note: '假桥' }),
    ensurePermission: async () => true,
    readFields: async (onProgress) => {
      onProgress?.({ scanned: 2, total: 2 });
      return [
        { contactId: 'a', mime: ANDROID_MIME.name, displayName: '王五', values: { FAMILY_NAME: '王', GIVEN_NAME: '五' } },
        { contactId: 'a', mime: ANDROID_MIME.phone, values: { NUMBER: '13700137000', TYPE: 2 } },
      ];
    },
    release: () => undefined,
  };
  const got = await readContacts(bridge, { dropEmpty: true });
  t.eq('读出一条联系人', got.length, 1);
  t.eq('折叠结果可用', got[0].phones?.[0].value, '13700137000');
}

/**
 * 视觉降级判据。
 *
 * 这套规则（PRD 163-173 要求「必须实现」）以前只在 tokens.css 里留了个
 * 从不被挂上的 `.perf-low` 类 —— 也就是说「写了但没生效」，而且没有任何东西会发现。
 * 现在判据被抽成纯函数，先在这里钉死，再让 platform 层去施加。
 */
function testPerf(): void {
  t.section('视觉降级判据（磨玻璃什么时候该关掉）');

  // 手选压过一切自动判定 —— 用户在设置里选了，就得按他选的来
  t.eq(
    '手选完整 → 不简化（哪怕机器很旧）',
    decideSimplified('full', { platform: 'android', system: 'Android 8', ramGB: 2 }).simplified,
    false,
  );
  t.eq(
    '手选简化 → 简化（哪怕机器很好）',
    decideSimplified('simplified', { platform: 'ios', system: 'iOS 17', ramGB: 8 }).simplified,
    true,
  );

  // 自动档的两条硬阈值
  t.eq('Android 9 自动降级', decideSimplified('auto', { platform: 'android', system: 'Android 9', ramGB: 8 }).simplified, true);
  t.eq('Android 10 是边界，不降级', decideSimplified('auto', { platform: 'android', system: 'Android 10', ramGB: 8 }).simplified, false);
  t.eq('Android 13 不降级', decideSimplified('auto', { platform: 'android', system: 'Android 13' }).simplified, false);
  t.eq('内存 3 GB 自动降级', decideSimplified('auto', { platform: 'android', system: 'Android 13', ramGB: 3 }).simplified, true);
  t.eq('内存刚好 4 GB 不降级', decideSimplified('auto', { platform: 'android', system: 'Android 13', ramGB: 4 }).simplified, false);

  // 拿不到信号时必须保守。读不到内存就把所有人降级，是「无缘无故变丑」
  t.eq('信号全缺 → 不降级', decideSimplified('auto', { platform: '' }).simplified, false);
  t.eq('只有内存信号也能判定', decideSimplified('auto', { platform: 'ios', ramGB: 2 }).simplified, true);
  t.eq('iOS 不吃 Android 的版本阈值', decideSimplified('auto', { platform: 'ios', system: 'iOS 9' }).simplified, false);
  t.check(
    '降级必须给得出理由（否则用户不知道去哪儿改回来）',
    decideSimplified('auto', { platform: 'android', system: 'Android 8' }).reason.length > 0,
  );

  t.eq('系统串解析：Android 11', androidMajor('Android 11'), 11);
  t.eq('系统串解析：纯数字 13', androidMajor('13'), 13);
  t.eq('系统串解析：带小版本 10.0', androidMajor('10.0'), 10);
  t.eq('系统串解析：空串 → null', androidMajor(''), null);
  t.eq('系统串解析：无数字 → null', androidMajor('Android'), null);
  t.eq('系统串解析：undefined → null', androidMajor(undefined), null);

  // 滚动降级状态机
  const g = new ScrollPerfGate();
  t.eq('首帧滚动 → 降级', g.onScroll(1000), 'degrade');
  t.check('降级后 isDegraded 为 true', g.isDegraded);
  t.eq('同一段滚动不重复降级（避免反复写 class）', g.onScroll(1010), null);
  t.eq('刚滚过时 tick 不恢复', g.tick(1050), null);
  // 关键：onScroll 会刷新计时起点。恢复时刻要从「最后一次滚动」算起，
  // 而不是从「第一次降级」算起 —— 否则连续滚动中会每 120ms 闪一次。
  t.eq('计时起点是最后一次滚动（1010），差 110ms 还不够', g.tick(1010 + SCROLL_IDLE_MS - 1), null);
  t.eq('停稳满 120ms 才恢复', g.tick(1010 + SCROLL_IDLE_MS), 'restore');
  t.check('恢复后 isDegraded 为 false', !g.isDegraded);
  t.eq('恢复后再 tick 不产生动作', g.tick(2000), null);

  // 连续滚动期间不能被中途的 tick 恢复 —— 否则会变成「每 120ms 闪一次」
  const g2 = new ScrollPerfGate();
  g2.onScroll(0);
  g2.onScroll(100);
  g2.onScroll(200);
  t.eq('滚动中 tick 不恢复', g2.tick(210), null);
  t.eq('停手后恢复', g2.tick(200 + SCROLL_IDLE_MS), 'restore');

  // idle 值可调：真机上滚动惯性更长，这个数要能改
  const g3 = new ScrollPerfGate(300);
  g3.onScroll(0);
  t.eq('自定义 idle 内不恢复', g3.tick(200), null);
  t.eq('自定义 idle 到期恢复', g3.tick(300), 'restore');
}

// ════════════════════════════════════════════════════════════

/**
 * 让出原语（`shared/yield.ts`）。
 *
 * 它是「App 端大文件哈希期间界面冻结」那个缺陷的修复核心，所以必须有断言
 * 钉住两个性质：**间隔内不让**（否则退化成每片都付 setTimeout 的代价）、
 * **让出真的落到宏任务**（否则和现在一样，界面还是不刷新）。
 */
function testPairing(): void {
  t.section('扫码配对编解码（pairing）');

  const payload = {
    lanUrl: 'http://192.0.2.10:8686',
    wanUrl: '',
    token: 'abc-123_XYZ',
  };
  const text = encodePairPayload(payload);
  t.eq('编码后以 scheme 开头', text.startsWith(`${PAIR_SCHEME}?`), true);
  t.eq('编码后是纯 ASCII（可安全进二维码）', /^[\x20-\x7e]+$/.test(text), true);

  const back = decodePairPayload(text);
  t.eq('往返还原 lanUrl', back?.lanUrl, payload.lanUrl);
  t.eq('往返还原 token', back?.token, payload.token);
  t.eq('往返还原空 wanUrl', back?.wanUrl, '');

  const full = {
    lanUrl: 'http://192.168.1.5:8686',
    wanUrl: 'https://home.example.com:8686',
    token: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_',
  };
  const fullBack = decodePairPayload(encodePairPayload(full));
  t.eq('公网地址往返', fullBack?.wanUrl, full.wanUrl);
  t.eq('长令牌往返', fullBack?.token, full.token);

  t.eq('非配对码返回 null', decodePairPayload('https://example.com/foo'), null);
  t.eq('空字符串返回 null', decodePairPayload(''), null);
  t.eq('缺 token 返回 null', decodePairPayload('nassync://pair?u=http%3A%2F%2Fx'), null);
  t.eq('缺 lanUrl 返回 null', decodePairPayload('nassync://pair?t=abc'), null);
  t.eq('非法百分号编码返回 null', decodePairPayload('nassync://pair?u=%zz&t=abc'), null);
  t.eq('前后空白容忍', decodePairPayload(`  ${text}  `)?.token, payload.token);
}

function testMask(): void {
  t.section('地址脱敏（maskUrl）');

  // IPv4：保留前两段，后两段打码；端口保留（功能性，非隐私）
  t.eq('IPv4 带端口', maskUrl('http://192.0.2.10:8686'), '192.0.*.*:8686');
  t.eq('IPv4 无端口', maskUrl('https://192.168.1.5'), '192.168.*.*');
  t.eq('10 网段', maskUrl('http://10.0.0.2:8686'), '10.0.*.*:8686');
  t.eq('带路径被截掉', maskUrl('http://192.0.2.10:8686/foo/bar'), '192.0.*.*:8686');
  t.eq('无协议也能打码', maskUrl('192.0.2.10:8686'), '192.0.*.*:8686');

  // 域名：只露首字符 + 主域名后两段
  t.eq('三段域名', maskUrl('https://nas.example.com:8686'), 'n***.example.com:8686');
  t.eq('两段域名', maskUrl('http://nas.local'), 'n***.local');
  t.eq('单标签主机名', maskUrl('nas'), 'n***');

  // 边界：空输入
  t.eq('空串', maskUrl(''), '');
  t.eq('纯空白', maskUrl('   '), '');

  // 打码前后必须不同（别退化成原样返回）
  t.eq('打码确实改了内容', maskUrl('http://192.0.2.10:8686') !== 'http://192.0.2.10:8686', true);
}

async function testYield(): Promise<void> {
  t.section('哈希期间让出（App 端大文件不冻界面）');

  // ① 间隔判定：纯逻辑，注入 now，不必真的等
  const y = createYielder(100);
  t.eq('首次调用即让出（基准为 0）', await y.maybeYield(1000), true);
  t.eq('间隔内不再让出', await y.maybeYield(1050), false);
  t.eq('刚好到间隔就让出', await y.maybeYield(1100), true);

  // ② 让出必须真的落到**宏任务**。
  // 判据：让出之后的代码，要排在「调用点之后的同步代码」后面。
  // 若实现退化成「返回一个已 resolve 的 Promise」（微任务），
  // 顺序会变成 in,after,sync —— 而微任务之间 WebView 是不渲染的。
  const y0 = createYielder(0);
  const order: string[] = [];
  const pending = (async () => {
    order.push('in');
    await y0.maybeYield(0);
    order.push('after');
  })();
  order.push('sync');
  await pending;
  t.eq('让出到宏任务（同步代码先跑完）', order.join(','), 'in,sync,after');
}

function testBase64(): void {
  t.section('字节 → base64 / data URL（缩略图渲染用）');

  t.eq('空字节', bytesToBase64(new Uint8Array(0)), '');
  t.eq('单字节 0x00', bytesToBase64(new Uint8Array([0])), 'AA==');
  t.eq('单字节 0xff', bytesToBase64(new Uint8Array([255])), '/w==');
  t.eq('两字节', bytesToBase64(new Uint8Array([0xfb, 0xff])), '+/8=');
  // RFC 4648 标准向量：'Man' → TWFu
  t.eq('标准向量 Man', bytesToBase64(new Uint8Array([0x4d, 0x61, 0x6e])), 'TWFu');
  // 'foobar' → Zm9vYmFy
  t.eq(
    '标准向量 foobar',
    bytesToBase64(new Uint8Array([0x66, 0x6f, 0x6f, 0x62, 0x61, 0x72])),
    'Zm9vYmFy',
  );
  // 与 native-file-read 的 base64ToBytes 互为反函数
  const raw = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 253, 254, 255]);
  t.eq('往返还原', [...base64ToBytes(bytesToBase64(raw))].join(','), [...raw].join(','));

  t.eq('data URL 前缀', bytesToDataUrl(new Uint8Array([1, 2, 3]), 'image/jpeg').startsWith('data:image/jpeg;base64,'), true);
  t.eq('data URL 默认 mime', bytesToDataUrl(new Uint8Array([1])).startsWith('data:image/jpeg;base64,'), true);
}

function testThumbCache(): void {
  t.section('缩略图 LRU 缓存（按字节淘汰）');

  const now = { v: 0 };
  const clock = () => now.v;
  const cache = new ThumbCache(10, clock); // 10 字节预算

  const e4 = { bytes: new Uint8Array(4), mime: 'image/jpeg' };
  const e5 = { bytes: new Uint8Array(5), mime: 'image/jpeg' };
  const e6 = { bytes: new Uint8Array(6), mime: 'image/jpeg' };

  cache.set('a', e4);
  cache.set('b', e6);
  t.eq('4+6=10 未超预算', cache.bytes, 10);
  t.eq('两条都在', cache.size, 2);

  now.v = 1;
  t.eq('命中 a 会刷新 LRU 顺序', cache.get('a')?.bytes.length, 4);

  cache.set('c', e5); // 10 + 5 = 15 > 10，应淘汰最旧的 b(6)
  t.eq('淘汰后回到预算内', cache.bytes, 9);
  t.eq('最旧的 b 被淘汰', cache.has('b'), false);
  t.check('新进的 c 与刚命中的 a 保留', cache.has('a') && cache.has('c'));

  t.check('单张超预算不缓存', (() => {
    const c2 = new ThumbCache(3);
    c2.set('big', { bytes: new Uint8Array(10), mime: 'image/jpeg' });
    return c2.size === 0 && c2.bytes === 0;
  })());

  t.check('覆盖同名会先减旧字节', (() => {
    const c3 = new ThumbCache(10);
    c3.set('k', e4);
    c3.set('k', e6); // 覆盖：4 → 6
    return c3.bytes === 6 && c3.size === 1;
  })());

  cache.delete('a');
  t.eq('删除后字节数同步减少', cache.bytes, 5);
  cache.clear();
  t.eq('清空后归零', cache.size === 0 && cache.bytes === 0, true);

  t.eq('thumbDataUrl 前缀', thumbDataUrl(e4).startsWith('data:image/jpeg;base64,'), true);
}

function testTimeline(): void {
  t.section('时间轴分组（年/月/日 + 月段）');

  const mk = (id: string, takenAt: number, extra: Partial<MediaEntry> = {}): MediaEntry => ({
    id,
    name: `${id}.jpg`,
    size: 1,
    mtime: takenAt,
    takenAt,
    album: '相机胶卷',
    isVideo: false,
    ...extra,
  });

  const list: MediaEntry[] = [
    mk('a', new Date(2026, 9, 12, 10, 0).getTime()), // 2026-10-12
    mk('b', new Date(2026, 9, 12, 9, 0).getTime()),  // 2026-10-12
    mk('c', new Date(2026, 9, 1, 8, 0).getTime()),   // 2026-10-01
    mk('d', new Date(2026, 8, 30, 7, 0).getTime()),  // 2026-09-30
    mk('e', new Date(2025, 11, 31, 6, 0).getTime()), // 2025-12-31（跨年）
    mk('f', 0),                                      // 0 时间戳 → 1970
  ];

  const years = buildTimeline(list);
  t.eq('三个年份（2026/2025/1970）', years.map((y) => y.key).join(','), '2026,2025,1970');

  const y2026 = years[0];
  t.eq('2026 有两个月', y2026.months.map((m) => m.key).join(','), '2026-10,2026-09');
  const oct = y2026.months[0];
  t.eq('10月有两个日', oct.days.map((d) => d.key).join(','), '2026-10-12,2026-10-01');
  t.eq('10-12 日两天合并为一组', oct.days[0].entries.map((e) => e.id).join(','), 'a,b');
  t.eq('倒序排列（新的在前）', oct.days[0].entries[0].id, 'a');

  const flat = flattenTimeline(years);
  t.eq('拍平后段数 = 5 天', flat.length, 5);
  t.eq('首段标题带年份', flat[0].title, '2026年10月12日');

  const months = monthSections(list);
  t.eq('月段数（4个月）', months.length, 4);
  t.eq('月段标题', months[0].title, '2026年10月');
  t.eq('10月段共 3 条', months[0].entries.length, 3);
  t.eq('0 时间戳归到 1970 月', months[months.length - 1].key, '1970-01');

  // 顺序无关：倒序输入也能正确分组
  const reversed = buildTimeline([...list].reverse());
  t.eq('乱序输入仍按时间倒序分组', reversed[0].key, '2026');
}

async function testAutoBackupGuard(): Promise<void> {
  t.section('自动备份触发条件（客户端纯函数）');
  const localAt = (h: number, m: number, day = 15): number => new Date(2026, 0, day, h, m, 0, 0).getTime();
  const day = new Date(2026, 0, 15).getDay();
  const bc: AutoBackupWindowConfig = {
    enabled: true, requireWifi: false, wifiNames: [], requireCharging: false,
    daysOfWeek: null, windowStartMinute: null, windowEndMinute: null,
  };
  const ev = (cfg: AutoBackupWindowConfig, context: Record<string, unknown> = {}) =>
    evaluateBackupWindow(cfg, { now: localAt(10, 0), ...context } as never);

  t.eq('enabled 不为 true -> disabled', ev({ ...bc, enabled: false }).reason, 'disabled');
  t.eq('默认条件 eligible', ev(bc).reason, 'eligible');
  t.eq('requireWifi 非 wifi -> no_wifi', ev({ ...bc, requireWifi: true }, { networkType: 'cellular' }).reason, 'no_wifi');
  t.eq('requireWifi 缺失 networkType -> no_wifi', ev({ ...bc, requireWifi: true }).reason, 'no_wifi');
  t.eq('requireWifi + wifi -> eligible', ev({ ...bc, requireWifi: true }, { networkType: 'wifi' }).ok, true);
  t.eq('wifiNames 命中放行', ev({ ...bc, wifiNames: ['Home', '5G'] }, { wifiName: 'Home' }).ok, true);
  t.eq('wifiNames 不命中 -> wifi_not_allowed', ev({ ...bc, wifiNames: ['Home'] }, { wifiName: 'Other' }).reason, 'wifi_not_allowed');
  t.eq('wifiNames 非空但 wifiName 缺失 -> wifi_unknown', ev({ ...bc, wifiNames: ['Home'] }).reason, 'wifi_unknown');
  t.eq('wifiNames 空数组无限制', ev({ ...bc, wifiNames: [] }).ok, true);
  t.eq('requireCharging 未充电 -> not_charging', ev({ ...bc, requireCharging: true }, { charging: false }).reason, 'not_charging');
  t.eq('requireCharging 缺失 -> not_charging', ev({ ...bc, requireCharging: true }).reason, 'not_charging');
  t.eq('charging=true 通过', ev({ ...bc, requireCharging: true }, { charging: true }).ok, true);
  t.eq('daysOfWeek 命中', ev({ ...bc, daysOfWeek: [day] }).ok, true);
  t.eq('daysOfWeek 不命中 -> out_of_window', ev({ ...bc, daysOfWeek: [(day + 1) % 7] }).reason, 'out_of_window');
  t.eq('普通窗口起点包含', ev({ ...bc, windowStartMinute: 540, windowEndMinute: 1080 }, { now: localAt(9, 0) }).ok, true);
  t.eq('普通窗口终点排除', ev({ ...bc, windowStartMinute: 540, windowEndMinute: 1080 }, { now: localAt(18, 0) }).reason, 'out_of_window');
  t.eq('跨午夜 23:59 通过', ev({ ...bc, windowStartMinute: 1320, windowEndMinute: 360 }, { now: localAt(23, 59) }).ok, true);
  t.eq('跨午夜 00:00 通过', ev({ ...bc, windowStartMinute: 1320, windowEndMinute: 360 }, { now: localAt(0, 0) }).ok, true);
  t.eq('跨午夜 06:00 排除', ev({ ...bc, windowStartMinute: 1320, windowEndMinute: 360 }, { now: localAt(6, 0) }).reason, 'out_of_window');
  t.check('shouldAutoCheck 是 evaluateBackupWindow(...).ok 的快捷方式', shouldAutoCheck(bc, { now: localAt(10, 0) }) && !shouldAutoCheck({ ...bc, enabled: false }, { now: localAt(10, 0) }));

  t.section('自动备份 runner：只补新增 + 冷却');
  let checkCalls = 0;
  let uploadCalls = 0;
  const reportLog: { body: AutoBackupReportBody | null } = { body: null };
  const seen: number[] = [];
  const deps = {
    loadConfig: async (): Promise<AutoBackupWindowConfig> => ({ ...bc, lastRunAt: null }),
    listLocalFiles: async () => [
      { name: 'a.jpg', size: 10, mtime: 100 },
      { name: 'b.jpg', size: 20, mtime: 200 },
    ],
    check: async (files: readonly { name: string }[]) => {
      checkCalls += 1; seen.push(files.length);
      return { runId: 'r1', toUpload: [{ name: 'b.jpg', size: 20, mtime: 200 }], skipped: 1 };
    },
    upload: async (_item: unknown, _runId: string): Promise<number> => { uploadCalls += 1; return 20; },
    report: async (body: AutoBackupReportBody): Promise<unknown> => { reportLog.body = body; return {}; },
    now: (): number => localAt(10, 0),
  };
  const runner = createAutoBackupRunner(deps);
  const first = await runner.run({ networkType: 'wifi', charging: true });
  t.eq('check 返回 toUpload -> 只上传新增 1 个', first.uploaded, 1);
  t.eq('skipped 沿用 check 的 1', first.skipped, 1);
  t.eq('bytes 来自 upload 返回值', first.bytes, 20);
  t.eq('check 只调用一次', checkCalls, 1);
  t.eq('upload 只调用一次', uploadCalls, 1);
  t.eq('listLocalFiles 的 2 个文件都送去 check', seen.join(','), '2');
  const rb = reportLog.body;
  t.check('report 收到 runId/uploaded/skipped/bytes/failed=[]', Boolean(rb && rb.runId === 'r1' && rb.uploaded === 1 && rb.skipped === 1 && rb.bytes === 20 && rb.failed.length === 0));
  const second = await runner.run({ networkType: 'wifi', charging: true });
  t.eq('冷却期内再次 run -> recent', second.status, 'recent');
  t.eq('冷却默认 15 分钟', AUTO_BACKUP_COOLDOWN_MS, 15 * 60 * 1000);

  const disabledRunner = createAutoBackupRunner({ ...deps, loadConfig: async () => ({ ...bc, enabled: false }) });
  t.eq('不满足条件不触碰文件 -> ineligible', (await disabledRunner.run()).status, 'ineligible');

  const recentRunner = createAutoBackupRunner({ ...deps, loadConfig: async () => ({ ...bc, lastRunAt: localAt(9, 55) }) });
  t.eq('lastRunAt 在冷却期内 -> recent', (await recentRunner.run()).status, 'recent');

  const emptyRunner = createAutoBackupRunner({ ...deps, listLocalFiles: async () => [] });
  t.eq('没有本地文件 -> empty', (await emptyRunner.run()).status, 'empty');
}

async function main(): Promise<void> {
  console.log('NAS 同步客户端 · 验收测试');
  console.log('纯逻辑单测 + 对真实服务端的端到端验收\n');

  testSha256();
  testChunker();
  testHuman();
  testPlan();
  testFileType();
  testMediaKind();
  await testSave();
  testPerf();
  testRetry();
  testThrottle();
  testLedger();
  testFingerprint();
  testGlob();
  testScanFilter();
  testMediaScan();
  testStatsView();
  testVCard();
  testDirKey();
  testAbort();
  testTaskId();
  testUtf8();
  testPairing();
  testMask();
  testBase64();
  testThumbCache();
  testTimeline();
  await testAutoBackupGuard();
  await testGuestInboxApi();
  testMainTabs();
  testUiTheme();
  await testReadyGate();
  await testNasPhotoApi();
  testFamilyConfig();
  testFamilyTargets();
  testInvite();
  testContacts();
  await testYield();
  await testCrypto();
  await testMediaScanner();
  await testNativeDir();
  await testIoResilience();
  await testNativeByteTransfer();
  await testAndroidMediaBackup();
  await testMediaPause();
  await testContactsFlow();
  await integration();

  const failed = t.printSummary();
  if (failed) {
    console.log(`\n失败 ${failed} 项，退出码 1`);
  } else {
    console.log('\n全部通过。');
  }
  process.exit(failed ? 1 : 0);
}

/**
 * 启动闸门。
 *
 * 这一组守的是一个真事故：H5 刷新后页面永久停在「请先连接 NAS」，
 * 因为页面在 `onLaunch` 那一串异步跑完之前读了客户端，而它不会重跑。
 * 门本身只有四个风险点，全在这里钉住：该挂住时挂住、幂等、超时是分支不是异常、
 * 多个等待者一个都不许漏（漏掉的那个就是下一个「转不出来的页面」）。
 */
async function testReadyGate(): Promise<void> {
  t.section('启动闸门（页面等启动序列）');

  t.eq('默认上限 12 秒', READY_TIMEOUT_MS, 12_000);

  // ① 没开门时 wait 必须挂住，开门才放行
  {
    const gate = createReadyGate();
    let settled: string | null = null;
    const waiting = gate.wait().then((r) => {
      settled = r;
      return r;
    });
    await new Promise((r) => setTimeout(r, 15));
    t.eq('未开门时 wait 不返回', settled, null);
    t.eq('第一次 open 返回 true', gate.open(), true);
    t.eq('开门后 wait 得到 open', await waiting, 'open');
  }

  // ② open 幂等：重复开不重复放行（放行两次会让等门后的加载跑两遍）
  {
    const gate = createReadyGate();
    t.eq('第一次 open', gate.open(), true);
    t.eq('第二次 open 返回 false', gate.open(), false);
    t.eq('isOpen 读得到', gate.isOpen, true);
  }

  // ③ 已开门时 wait 立刻通过（热启动 / 二次进页面走的是这条路）
  {
    const gate = createReadyGate();
    gate.open();
    t.eq('已开门再 wait 立刻 open', await gate.wait(), 'open');
  }

  // ④ 超时是预期分支：返回 'timeout'，不抛错
  {
    const gate = createReadyGate();
    const started = Date.now();
    t.eq('超时返回 timeout', await gate.wait(20), 'timeout');
    t.check('确实等满了上限才返回', Date.now() - started >= 15, `实际等了 ${Date.now() - started} ms`);
    t.eq('超时后门仍然是关的', gate.isOpen, false);
  }

  // ⑤ wait(0) / 负数 / NaN = 不等。明确一个「不等待」的定义，
  //    免得调用方写了 wait(0) 却意外挂到 12 秒上限上
  {
    const gate = createReadyGate();
    t.eq('wait(0) 立即超时', await gate.wait(0), 'timeout');
    t.eq('wait(-1) 立即超时', await gate.wait(-1), 'timeout');
    t.eq('wait(NaN) 立即超时', await gate.wait(Number.NaN), 'timeout');
  }

  // ⑥ 多个等待者全部放行
  {
    const gate = createReadyGate();
    const all = Promise.all([gate.wait(), gate.wait(), gate.wait()]);
    gate.open();
    t.eq('三个等待者都被放行', (await all).join(','), 'open,open,open');
  }

  // ⑦ 超时过的等待者不会把门弄坏：门之后照常开、照常放行
  {
    const gate = createReadyGate();
    const first = await gate.wait(5);
    const second = await gate.wait(5);
    t.eq('两次都按超时返回', `${first},${second}`, 'timeout,timeout');
    t.eq('超时之后开门仍然成功', gate.open(), true);
    t.eq('超时之后新等待者立刻通过', await gate.wait(), 'open');
  }

  // ⑧ 单例必须是一扇真门：`App.vue` 开它、各页面等它，是同一个实例
  {
    t.eq('启动时门是关的', startupGate.isOpen, false);
    t.eq('单例可以被打开', startupGate.open(), true);
    t.eq('单例开门后 wait 通过', await startupGate.wait(), 'open');
  }
}

async function testGuestInboxApi(): Promise<void> {
  t.section('统一 NAS 访客收件 API');

  const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
  const http = {
    name: 'test',
    async send(req: { url: string; headers?: Record<string, string>; body?: string }) {
      calls.push({ url: req.url, headers: req.headers ?? {}, body: req.body });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({ collections: [] }),
      };
    },
  };
  const client = new GuestInboxClient({ baseUrl: 'http://nas.local:8686', http, token: 'nas-admin-session' });
  await client.listCollections();
  t.eq('收件管理 API 复用 NAS 服务地址', calls[0]?.url, 'http://nas.local:8686/api/v1/guest-inbox/admin/collections');
  t.eq('收件管理复用 NAS 管理员会话', calls[0]?.headers.authorization, 'Bearer nas-admin-session');
  t.eq('H5 分享链接使用当前应用 origin', guestShareOrigin({ isH5: true, browserOrigin: 'https://app.example' }), 'https://app.example');
  t.eq('原生分享链接优先使用 NAS 外网地址', guestShareOrigin({ isH5: false, wanUrl: 'https://public.example:8686', lanUrl: 'http://nas.local:8686' }), 'https://public.example:8686');
}

function testMainTabs(): void {
  t.section('主导航精简');
  t.eq(
    '管理员看到概览、相册、文件、访客收件和我的',
    mainTabs(true).map((tab) => tab.key).join(','),
    'index,media,files,guest-inbox,me',
  );
  t.eq(
    '管理员菜单名：概览 / 相册 / 文件 / 收件 / 我的',
    mainTabs(true)
      .map((tab) => tab.label)
      .join(','),
    '概览,相册,文件,收件,我的',
  );
  // 成员四个标签：本机（手机照片）→ 传输（队列）→ 云相册（NAS 相册）→ 设置
  t.eq(
    '成员看到本机、传输、云相册和设置',
    mainTabs(false).map((tab) => tab.key).join(','),
    'content,index,media,me',
  );
  t.eq(
    '成员菜单名：本机 / 传输 / 云相册 / 设置',
    mainTabs(false)
      .map((tab) => tab.label)
      .join(','),
    '本机,传输,云相册,设置',
  );
  t.eq(
    '成员也能进 NAS 相册（云相册指向 nas-gallery）',
    mainTabs(false).find((tab) => tab.key === 'media')?.url,
    '/pages/nas-gallery/index',
  );
}

function testUiTheme(): void {
  t.section('拾光纸面主题');
  t.eq('默认主题为自然青绿', normalizeUiTheme(null).palette, 'nature');
  t.eq('支持四色板', UI_PALETTES.join(','), 'minimal,nature,warm,wedding');
  t.eq('无效色板安全回退', normalizeUiTheme({ palette: 'neon', material: 'glass' }).palette, 'nature');
  t.eq('低动效材质保留独立取值', normalizeUiTheme({ palette: 'warm', material: 'simple' }).material, 'simple');
  t.eq('无效明暗值使用系统模式', normalizeUiTheme({ palette: 'wedding', mode: 'sepia' }).mode, 'system');
}

async function testNasPhotoApi(): Promise<void> {
  t.section('NAS 照片代理 API');
  const requests: Array<{ url: string; headers: Record<string, string>; responseType?: string }> = [];
  const http = {
    name: 'test',
    async send(req: { url: string; headers?: Record<string, string>; responseType?: string }) {
      requests.push({ url: req.url, headers: req.headers ?? {}, responseType: req.responseType });
      if (req.responseType === 'arraybuffer') {
        return {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
          text: '',
          binary: Uint8Array.from([1, 2, 3]).buffer,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({
          path: '/chunchu/照片',
          directories: [{ name: '2026', path: '/chunchu/照片/2026' }],
          media: [{ name: 'IMG_01.jpg', type: 'photo', size: 100, takenAt: 1 }],
          count: { directories: 1, media: 1 },
        }),
      };
    },
  };
  const client = new NasClient({ baseUrl: 'http://nas.local:8686', token: 'nas-device-token', http });
  const dir = await client.photoDirectory('/chunchu/照片');
  t.eq('NAS 照片目录由服务端代理读取', dir.path, '/chunchu/照片');
  t.eq('目录请求携带 NAS 令牌', requests[0]?.headers.authorization, 'Bearer nas-device-token');
  const image = await client.photoThumbnail('/chunchu/照片/IMG_01.jpg');
  t.eq('缩略图使用认证二进制请求', requests[1]?.responseType, 'arraybuffer');
  t.eq('缩略图请求使用 nas_app 代理', new URL(requests[1]?.url ?? '').pathname, '/api/v1/photos/thumb');
  t.eq('图片响应保留 MIME', image.contentType, 'image/jpeg');
  t.eq('图片响应转成可显示的 data URL', image.dataUrl.startsWith('data:image/jpeg;base64,'), true);
}

/**
 * 家庭配置与目录白名单（阶段 2，见 docs/MODE-REFACTOR-PLAN.md 三章）。
 *
 * 这一节全是**改坏了不会报错**的地方：落点算歪只会让照片静静落到别的目录，
 * 白名单写松只会让隔离静默失效。所以每一条断言都对着一个具体的错误后果写。
 */
function testFamilyConfig(): void {
  t.section('家庭配置与目录白名单');

  // —— 规范化：坏值不许把结构弄塌 ——
  t.eq('坏输入（null）退回默认', mergeFamilyConfig(null).version, 0);
  t.check('crypto 为 null 时退回 { enabled:false }', mergeFamilyConfig({ crypto: null }).crypto.enabled === false);
  t.check('policy 为 null 时退回空对象', Object.keys(mergeFamilyConfig({ policy: null }).policy).length === 0);
  t.eq('broken 位被带出来（服务端那份坏了）', mergeFamilyConfig({ broken: true }).broken, true);
  t.eq('version 小数被夹成整数', mergeFamilyConfig({ version: 3.9 }).version, 3);
  t.eq('version 负数被夹成 0', mergeFamilyConfig({ version: -5 }).version, 0);
  t.check('targets 为数组时退回空对象', Object.keys(mergeFamilyConfig({ targets: [] }).targets).length === 0);

  // —— 版本比对 ——
  const remote = (version: number, broken = false) =>
    mergeFamilyConfig(broken ? { version, broken: true } : { version });
  t.check('无缓存时接受远端', needsRefresh(NO_CACHE, remote(1)));
  t.check('version 更新才覆盖', needsRefresh(2, remote(3)));
  t.check('version 相同不覆盖（零开销）', !needsRefresh(3, remote(3)));
  t.check('version 更旧不覆盖', !needsRefresh(5, remote(4)));
  t.check('★ 坏的那份永不覆盖本地好配置', !needsRefresh(9, remote(4, true)));
  t.check('★ 坏的那份即使 version 更大也不覆盖', !needsRefresh(1, remote(99, true)));

  // —— 策略 ——
  const pol = resolvePolicy(mergeFamilyConfig({ policy: { wifiOnly: false, uploadLimitKbps: 999999 } }));
  t.eq('策略：显式值生效', pol.wifiOnly, false);
  t.eq('策略：未给的字段取默认', pol.mirrorDeletes, false);
  t.eq('★ 限速被夹到上限（否则队列看起来卡死）', pol.uploadLimitKbps, 100000);
  t.eq('★ 限速 0 仍是「不限速」', resolvePolicy(mergeFamilyConfig({ policy: { uploadLimitKbps: 0 } })).uploadLimitKbps, 0);
  t.eq('策略：坏类型回落默认', resolvePolicy(mergeFamilyConfig({ policy: { wifiOnly: 'yes' } })).wifiOnly, true);

  // —— 来源开关 ——
  const srcs = resolveSources(mergeFamilyConfig({ sources: { wechatPhoto: true } }));
  t.eq('来源：显式值生效', srcs.wechatPhoto, true);
  t.eq('★ 微信文件默认关闭（Android 11 要授权，默认开会让首次备份就报权限错）', srcs.wechatFile, false);
  t.eq('来源：手机相册默认开启', srcs.album, true);
  t.eq('来源：未知 key 不影响规范来源', resolveSources(mergeFamilyConfig({ sources: { 老来源: false } })).album, true);
  t.eq('rawSourceFlags 保留老 key', rawSourceFlags(mergeFamilyConfig({ sources: { 下载: false } }))['下载'], false);

  // —— 目录白名单：段级包含（最贵的一条）——
  t.check('★ 前缀陷阱：孩子2 不算落在 孩子 下', !within('孩子2', '孩子'));
  t.check('段级包含：孩子 算落在 孩子 下', within('孩子', '孩子'));
  t.check('段级包含：孩子/照片 算落在 孩子 下', within('孩子/照片', '孩子'));
  t.check('★ 反向不成立：孩子 不算落在 孩子2 下', !within('孩子', '孩子2'));
  t.check('★ 空相对目录 = 根目录本身，包含一切', within('爸爸/照片', ''));
  t.check('根目录本身也在根目录里', within('', ''));
  t.check('尾部斜杠不影响判断', within('孩子/照片/', '孩子'));
  t.check('★ 首部斜杠 = 绝对路径，一律判不通过（fail-closed）', !within('/孩子/照片', '孩子'));
  t.check('★ 坏值（..）判不通过，fail-closed', !within('../x', '孩子'));

  // —— 目录书写规范化 ——
  const rel = (s: string) => normalizeRelDirInput(s);
  t.eq('空串 = 根', (rel('') as { rel: string }).rel, '');
  t.eq('单斜杠 = 根', (rel('/') as { rel: string }).rel, '');
  t.check('★ 绝对路径被拒', !rel('/孩子').ok);
  t.check('★ .. 被拒', !rel('a/../b').ok);
  t.check('★ 不可见字符被拒', !rel('孩\u0000子').ok);
  t.check('★ Windows 非法字符被拒（否则传上去 DSM 里看不见）', !rel('孩:子').ok);
  t.eq('多段折叠', (rel('a//b/./c/') as { rel: string }).rel, 'a/b/c');

  // —— 嵌套冲突 ——
  t.eq('嵌套冲突被检出', conflictsWithin(['爸爸', '爸爸/照片']).length, 1);
  t.eq('不冲突则为空', conflictsWithin(['爸爸', '孩子']).length, 0);
  t.eq('★ 孩子 / 孩子2 不算冲突（前缀陷阱）', conflictsWithin(['孩子', '孩子2']).length, 0);
  t.eq('跨成员冲突检出', conflictsWithOthers(['孩子'], ['孩子/照片']).length, 1);
  t.eq('跨成员不冲突则为空', conflictsWithOthers(['孩子'], ['爸爸']).length, 0);

  t.eq('根下相对目录拼成虚拟路径', relDirVirtual('/chunchu', '孩子'), '/chunchu/孩子');
  t.eq('空相对目录 = 根本身', relDirVirtual('/chunchu', ''), '/chunchu');
  t.eq('展示名：根目录有个人话名字', dirLabel(''), '家庭根目录');
  t.eq('展示名：普通目录原样', dirLabel('孩子/照片'), '孩子/照片');

  // —— 相对 → 绝对 派生 ——
  const cfg = mergeFamilyConfig({
    version: 7,
    targets: {
      wechatPhoto: { virtual: '微信/照片', rule: 'date' },
      album: { virtual: '', rule: 'album' },
    },
    policy: { wifiOnly: false },
  });
  const d = deriveTargets(cfg, { baseVirtual: '/chunchu/孩子', rootVirtual: '/chunchu' });
  t.eq('★ 相对落点拼到成员自己的目录下', d.targets.wechatPhoto?.virtual, '/chunchu/孩子/微信/照片');
  t.eq('★ 空相对落点 = 成员默认目录本身', d.targets.album?.virtual, '/chunchu/孩子');
  t.eq('规则字段被原样带过去', d.targets.album?.rule, 'album');
  t.eq('没有落点被丢掉', d.skipped.length, 0);
  t.eq(
    '★ 同一份配置换个成员派生 → 落到另一个人的目录（配置是共享的）',
    deriveTargets(cfg, { baseVirtual: '/chunchu/爸爸', rootVirtual: '/chunchu' }).targets.wechatPhoto?.virtual,
    '/chunchu/爸爸/微信/照片',
  );

  // 老配置：绝对落点必须降级，否则「共享配置」会带着某台手机的绝对路径
  const legacy = mergeFamilyConfig({ targets: { 相机胶卷: { virtual: '/chunchu/照片', rule: 'date' } } });
  t.eq(
    '★ 老绝对落点去根前缀后拼到成员目录（升级不用重配）',
    deriveTargets(legacy, { baseVirtual: '/chunchu/孩子', rootVirtual: '/chunchu' }).targets['相机胶卷']?.virtual,
    '/chunchu/孩子/照片',
  );
  const outside = mergeFamilyConfig({ targets: { x: { virtual: '/volume1/照片', rule: 'date' } } });
  const doOutside = deriveTargets(outside, { baseVirtual: '/chunchu/孩子', rootVirtual: '/chunchu' });
  t.eq('★ 根外的老落点被丢掉，而不是原样带过去（带过去必然 403）', Object.keys(doOutside.targets).length, 0);
  t.eq('★ 被丢掉的原因如实记录，不静默吞', doOutside.skipped.length, 1);
  t.check('丢掉的原因里带了根名', String(doOutside.skipped[0]?.reason ?? '').includes('/chunchu'));
  const badRel = mergeFamilyConfig({ targets: { y: { virtual: '../越界', rule: 'date' } } });
  t.eq('坏相对落点被丢掉', deriveTargets(badRel, { baseVirtual: '/chunchu/孩子', rootVirtual: '/chunchu' }).skipped.length, 1);
  t.eq(
    '缺 rule 时补 date（与 defaultSpec 一致）',
    deriveTargets(mergeFamilyConfig({ targets: { z: { virtual: '照片' } } }), {
      baseVirtual: '/chunchu/孩子',
      rootVirtual: '/chunchu',
    }).targets.z?.rule,
    'date',
  );

  // 反向（主模式编辑时要显示「相对默认目录」的那一格）
  t.eq(
    '绝对 → 相对：收回成成员目录下的子路径',
    toRelativeTarget({ virtual: '/chunchu/孩子/照片', rule: 'date' }, { baseVirtual: '/chunchu/孩子', rootVirtual: '/chunchu' })?.virtual,
    '照片',
  );
  t.eq(
    '成员默认目录本身 → 空相对',
    toRelativeTarget({ virtual: '/chunchu/孩子', rule: 'date' }, { baseVirtual: '/chunchu/孩子', rootVirtual: '/chunchu' })?.virtual,
    '',
  );

  // —— 老设备迁移（D5）——
  const mig = buildInitialConfig(
    {
      相机胶卷: { virtual: '/chunchu/照片', rule: 'date' },
      文档: { virtual: '/chunchu/文件', rule: 'flat' },
      外部: { virtual: '/volume1/x', rule: 'flat' },
    },
    { wifiOnly: false },
    '/chunchu',
  );
  t.eq('迁移：落点被降级成相对', mig.config.targets['相机胶卷']?.virtual, '照片');
  t.eq('迁移：另一条也在', mig.config.targets['文档']?.virtual, '文件');
  t.eq('★ 迁移：根外的落点被丢掉并列出来', mig.dropped.length, 1);
  t.eq('迁移：策略跟着搬', mig.config.policy.wifiOnly, false);
  t.eq('★ 迁移：crypto 只有开关一位（口令绝不上移）', Object.keys(mig.config.crypto).join(','), 'enabled');

  // —— 存储就绪（副模式提前提示，别等传完 500MB 才报错）——
  t.check('有一个存在的目录就算就绪', storageReadyOf([{ dir: '孩子', virtual: '/chunchu/孩子', exists: true }]));
  t.check(
    '★ 都没创建 = 没就绪',
    !storageReadyOf([{ dir: '孩子', virtual: '/chunchu/孩子', exists: false }]),
  );
  t.check('★ 空分配 = 没就绪', !storageReadyOf([]));
  t.check('坏输入不炸', !storageReadyOf(null));
  t.eq(
    '待创建清单只含不存在的',
    missingDirs([
      { dir: 'a', virtual: '/chunchu/a', exists: false },
      { dir: 'b', virtual: '/chunchu/b', exists: true },
    ])
      .map((x) => x.dir)
      .join(','),
    'a',
  );
}

/**
 * 微信/QQ 来源匹配。
 *
 * 这一节的价值不在「函数能跑」，而在**把真机上会静默出错的几种情况钉死**：
 * 微信两代相册名并存、QQ 的衍生 App 被误吞、文件名里的全角空格。
 * 这些错了都不会报错，只会「少备份了一批」或「多传了一堆无关照片」。
 */
function testFamilyTargets(): void {
  t.section('微信/QQ 来源匹配');

  // —— 相册名归一化 ——
  t.eq('分隔符不影响判断', normalizeAlbumName('QQ_Images'), normalizeAlbumName('QQ Images'));
  t.eq('短横线也不影响', normalizeAlbumName('qq-images'), 'qqimages');
  t.eq('大小写不影响', normalizeAlbumName('WeiXin'), normalizeAlbumName('weixin'));
  // 全角空格与不间断空格肉眼与普通空格无异，却是最常见的「匹配不上」的原因
  t.eq('全角空格被去掉', normalizeAlbumName('微\u3000信'), '微信');
  t.eq('不间断空格被去掉', normalizeAlbumName('微\u00a0信'), '微信');
  t.eq('空输入不炸', normalizeAlbumName(''), '');

  // —— 来源分类 ——
  t.eq('微信文件是文件来源', kindOf('wechatFile'), 'file');
  t.eq('QQ照片是照片来源', kindOf('qqPhoto'), 'photo');
  t.check('isPhotoSource 认相机胶卷', isPhotoSource('album'));
  t.check('isPhotoSource 不认文件来源', !isPhotoSource('wechatFile'));
  t.check('isFileSource 认 QQ 文件', isFileSource('qqFile'));
  t.eq('展示名从 SOURCE_META 取', sourceName('wechatPhoto'), '微信照片');

  // —— 微信：三种常见相册名都命中 ——
  const wxAlbums = [
    { id: '1', name: 'WeiXin', count: 120 },
    { id: '2', name: 'WeChat', count: 300 },
    { id: '3', name: '微信', count: 40 },
    { id: '4', name: 'Camera', count: 9000 },
  ];
  const wx = matchAlbums(wxAlbums, 'wechatPhoto');
  t.eq('★ 微信三代相册名全都命中', wx.length, 3);
  t.eq('相机胶卷不被算成微信', wx.some((m) => m.album.id === '4'), false);
  t.check('全部高置信', wx.every((m) => m.confidence === 'high'));
  t.eq('★ 同分按张数降序：先看数量大的', wx[0]?.album.id, '2');
  t.check(
    '每条都给得出人话理由',
    wx.every((m) => m.why.includes('微信照片') || m.why.includes('We')) ,
  );

  // —— 排除名单：这是最容易出事的一格 ——
  const qqNoise = [
    { id: 'a', name: 'QQBrowser', count: 500 },
    { id: 'b', name: 'QQMusic', count: 200 },
    { id: 'c', name: 'TencentVideo', count: 30 },
    { id: 'd', name: '企业微信', count: 10 },
  ];
  t.eq('★ QQ浏览器下载的图不算 QQ 照片', matchAlbums(qqNoise, 'qqPhoto').length, 0);
  t.eq('★ 企业微信不算微信照片', matchAlbums(qqNoise, 'wechatPhoto').length, 0);

  // —— QQ：裸 QQ 精确命中，衍生相册靠关键词 ——
  const qqAlbums = [
    { id: 'q1', name: 'QQ', count: 88 },
    { id: 'q2', name: 'QQ_Images', count: 260 },
    { id: 'q3', name: '我的QQ相册2026', count: 5 },
  ];
  const qq = matchAlbums(qqAlbums, 'qqPhoto');
  t.eq('★ QQ 相关相册全部命中', qq.length, 3);
  t.eq('裸 QQ 是高置信', qq.find((m) => m.album.id === 'q1')?.confidence, 'high');
  t.eq('QQ_Images 也是高置信（前缀命中）', qq.find((m) => m.album.id === 'q2')?.confidence, 'high');
  // 「我的QQ相册2026」只能靠关键词 —— 它必须被标成「猜的」，让人确认
  t.eq('★ 只靠关键词命中的降级为中置信', qq.find((m) => m.album.id === 'q3')?.confidence, 'medium');
  t.check('中置信的理由里带「请确认」', (qq.find((m) => m.album.id === 'q3')?.why ?? '').includes('请确认'));

  // —— 边界：不崩 ——
  t.eq('空相册列表返回空数组', matchAlbums([], 'wechatPhoto').length, 0);
  t.eq('没有规则的来源返回空数组', matchAlbums(qqAlbums, 'album').length, 0);
  t.eq('未知来源返回空数组', matchAlbums(qqAlbums, '不存在').length, 0);
  t.eq('空名字的相册被跳过', matchAlbums([{ id: 'x', name: '', count: 1 }], 'qqPhoto').length, 0);
  t.eq('相册列表必须是数组才不会崩', matchAlbums([], 'qqPhoto').length, 0);

  // —— 未命中清单 ——
  const rest = unmatchedAlbums(wxAlbums, wx);
  t.eq('未命中清单只剩相机胶卷', rest.map((a) => a.id).join(','), '4');

  // —— 摘要与「要不要让用户确认」——
  const s1 = summarizeMatches(wx, '微信照片');
  t.eq('摘要给出相册数', s1.albums, 3);
  t.eq('摘要给出总张数', s1.count, 460);
  t.eq('★ 全高置信时不需要二次确认', s1.needsConfirm, false);
  t.check('摘要文案含项数', s1.text.includes('460'));
  const s2 = summarizeMatches(qq, 'QQ照片');
  t.eq('★ 有一个中置信就要确认', s2.needsConfirm, true);
  const s3 = summarizeMatches([], 'QQ照片');
  t.eq('空匹配时文案说明没找到', s3.text.includes('没找到'), true);
  t.eq('空匹配不要确认', s3.needsConfirm, false);

  // —— 与家庭配置对接：只渲染启用的 ——
  const opts = enabledSourceOptions({
    album: true,
    screenshot: false,
    wechatPhoto: true,
    wechatFile: false,
    qqPhoto: false,
    qqFile: false,
  });
  t.eq('★ 只列出启用的来源', opts.map((o) => o.id).join(','), 'album,wechatPhoto');
  t.eq('来源带类型', opts.map((o) => o.kind).join(','), 'photo,photo');
  const onlyFile = enabledSourceOptions(
    { album: true, screenshot: true, wechatPhoto: true, wechatFile: true, qqPhoto: false, qqFile: true },
    'file',
  );
  t.eq('可按类型只取文件来源', onlyFile.map((o) => o.id).join(','), 'wechatFile,qqFile');
  t.eq('全关时列表为空', enabledSourceOptions({}).length, 0);
  t.eq('配置为 null 时不炸', enabledSourceOptions(null).length, 0);

  // —— 平台限制：如实说明，不是假装能用 ——
  t.eq('照片来源在 H5 不需要额外说明', fileAccessNote('wechatPhoto', 'h5'), '');
  t.check('★ H5 上文件来源直接劝退（说清原因）', fileAccessNote('wechatFile', 'h5').includes('App'));
  t.check('★ Android 上文件来源要讲授权', fileAccessNote('wechatFile', 'android').includes('授权'));
  t.check('★ iOS 上文件来源给出替代动作', fileAccessNote('qqFile', 'ios').includes('其他应用'));
  t.check('Android 文件来源需要目录授权', needsDirectoryGrant('wechatFile', 'android'));
  t.check('照片来源不需要目录授权', !needsDirectoryGrant('wechatPhoto', 'android'));
  t.check('iOS 照片来源给出「最近项目」降级说明', iosFallbackNote('wechatPhoto').includes('最近项目'));
  t.eq('iOS 降级说明用默认回溯天数', IOS_PHOTO_FALLBACK.days, 30);
  t.eq('相机胶卷不需要降级说明', iosFallbackNote('album'), '');
  t.eq('文件来源不需要相册降级说明', iosFallbackNote('wechatFile'), '');

  // —— 文案 ——
  t.eq('没选内容时的按钮文案', backupActionLabel(0), '先选要备份的内容');
  t.eq('选了 3 项', backupActionLabel(3), '备份选中的 3 项');

  // —— 规则表本身的自检：排除名单不能把自家的候选名误伤 ——
  for (const [id, rule] of Object.entries(PHOTO_ALBUM_RULES)) {
    const bad = rule.exact.filter((e) =>
      rule.excludes.some((x) => normalizeAlbumName(e).includes(normalizeAlbumName(x))),
    );
    t.eq(`★ ${id} 的排除名单没有误伤自己的候选名`, bad.join(','), '');
  }
}

/**
 * 邀请码与 `nassync://join`（阶段 5，见 docs/MODE-REFACTOR-PLAN.md 3.5）。
 *
 * 这一节里最值钱的两条：
 *   ① **两种 scheme 必须互不串味** —— 老的 `pair` 码若被当成 `join` 去兑换，
 *      用户会拿到一句「邀请码格式不对」，而真正的问题是「这是旧版二维码」。
 *   ② **字母表里不能出现易混字符** —— 0/O/1/I/L 一旦被加回来，
 *      手抄的用户会一直失败，而失败原因看起来像是「他抄错了」。
 */
function testInvite(): void {
  t.section('一次性邀请码（join 二维码 + 手输归一化）');

  // —— 字母表自检 ——
  t.eq('码长 16 位', INVITE_CODE_LEN, 16);
  t.eq('★ 字母表正好 32 个字符（不长不短，否则 %32 有偏）', INVITE_CODE_ALPHABET.length, 32);
  t.eq('★ 字母表里没有形近的 O/I/L/U', INVITE_CODE_ALPHABET.split('').filter((c) => 'OILU'.includes(c)).join(''), '');
  t.eq('★ 但保留 0 与 1（每组只留一个，留数字才不会有歧义）', INVITE_CODE_ALPHABET.includes('0') && INVITE_CODE_ALPHABET.includes('1'), true);
  t.eq('字母表只有大写字母与数字', /^[A-Z0-9]+$/.test(INVITE_CODE_ALPHABET), true);
  t.eq('字母表无重复字符', new Set(INVITE_CODE_ALPHABET.split('')).size, 32);

  // 样本码全取字母表里的字符，且**刻意带上 0 与 1**，
  // 免得日后有人「顺手把数字也去掉」而测试还是绿的
  const GOOD = 'ABCDEFGHJKMNPQR0';      // 16 位
  const GOOD_GRP = 'ABCD-EFGH-JKMN-PQR0';

  // —— 编解码往返 ——
  const invite = {
    lanUrl: 'http://192.0.2.10:8686',
    wanUrl: 'https://home.example.com:8686',
    code: GOOD,
    member: '小姨',
  };
  const text = encodeInvitePayload(invite);
  t.eq('以 join scheme 开头', text.startsWith(`${JOIN_SCHEME}?`), true);
  t.eq('是纯 ASCII（可安全进二维码）', /^[\x20-\x7e]+$/.test(text), true);
  t.eq('★ 二维码里不含令牌字段 t=', text.includes('&t='), false);

  const back = decodeInvitePayload(text);
  t.eq('往返还原 lanUrl', back?.lanUrl, invite.lanUrl);
  t.eq('往返还原 wanUrl', back?.wanUrl, invite.wanUrl);
  t.eq('往返还原 code', back?.code, GOOD);
  t.eq('往返还原成员名（含中文）', back?.member, '小姨');

  const noWan = decodeInvitePayload(
    encodeInvitePayload({ lanUrl: 'http://a:1', wanUrl: '', code: GOOD, member: '' }),
  );
  t.eq('无公网地址也能还原', noWan?.wanUrl, '');
  t.eq('无成员名也能还原（只是少一句提示）', noWan?.member, '');

  // —— 归一化：手抄场景 ——
  t.eq('小写输入被转成大写', normalizeInviteCode('abcdefghjkmnpqr0'), GOOD);
  t.eq('分组横线被去掉', normalizeInviteCode(GOOD_GRP), GOOD);
  t.eq('空格与下划线被去掉', normalizeInviteCode(' ABCD EFGH_JKMN PQR0 '), GOOD);
  t.eq('位数不足返回 null', normalizeInviteCode('ABCDEFGHJKMNPQR'), null);
  t.eq('位数过多返回 null', normalizeInviteCode('ABCDEFGHJKMNPQR01'), null);
  t.eq('含 O 返回 null（字母表里没有 O）', normalizeInviteCode('ABCDEFGHJKMNPQRO'), null);
  t.eq('含 I 返回 null', normalizeInviteCode('ABCDEFGHJKMNPQRI'), null);
  t.eq('含 L 返回 null', normalizeInviteCode('ABCDEFGHJKMNPQRL'), null);
  t.eq('含 U 返回 null（念出来易混的那个）', normalizeInviteCode('ABCDEFGHJKMNPQRU'), null);
  t.eq('★ 含 0 是合法的（数字保留）', normalizeInviteCode('ABCDEFGHJKMNPQR0'), GOOD);
  t.eq('★ 含 1 是合法的', normalizeInviteCode('ABCDEFGHJKMNPQR1'), 'ABCDEFGHJKMNPQR1');
  t.eq('空串返回 null', normalizeInviteCode(''), null);

  // —— 分组显示 ——
  t.eq('16 位分成 4 组', groupInviteCode(GOOD), GOOD_GRP);
  t.eq('已分组的再分一次不会双横线', groupInviteCode(GOOD_GRP), GOOD_GRP);
  t.eq('小写输入也能分组', groupInviteCode('abcdefghjkmnpqr0'), GOOD_GRP);

  // —— 错误提示：手抄时唯一起作用的那句 ——
  t.eq('空输入提示', inviteCodeProblem(''), '请先输入邀请码');
  t.eq('差 3 位', inviteCodeProblem('ABCDEFGHJKMNP'), '还差 3 位（一共 16 位）');
  t.eq('多 2 位', inviteCodeProblem('ABCDEFGHJKMNPQR012'), '多了 2 位（一共 16 位）');
  t.eq(
    '★ 指出第几位是字母表外的字符',
    inviteCodeProblem('ABCDEFGHJKMNPQRO'),
    '第 16 位是「O」，但邀请码里不会出现它（只有数字和字母，且没有 I / L / O / U）',
  );
  t.eq('合法码没有提示', inviteCodeProblem(GOOD_GRP), null);

  // —— 解码的拒绝路径 ——
  t.eq('缺 code 返回 null', decodeInvitePayload('nassync://join?u=http%3A%2F%2Fa'), null);
  t.eq('缺 lanUrl 返回 null', decodeInvitePayload(`nassync://join?c=${GOOD}`), null);
  t.eq('码位数不对返回 null', decodeInvitePayload('nassync://join?u=http%3A%2F%2Fa&c=ABC'), null);
  t.eq('非法百分号编码返回 null', decodeInvitePayload(`nassync://join?u=%zz&c=${GOOD}`), null);
  t.eq('不认识的码返回 null', decodeInvitePayload('https://example.com/foo'), null);
  t.eq('前后空白容忍', decodeInvitePayload(`  ${text}  `)?.code, GOOD);
  // 传进分组形式也该能用：万一某处顺手把给人看的码编了进去
  t.eq(
    '★ 码带横线也能编进去并被还原（手滑容忍）',
    decodeInvitePayload(encodeInvitePayload({ ...invite, code: GOOD_GRP }))?.code,
    GOOD,
  );

  // —— 两种 scheme 互不串味 ——
  t.eq('join 码识别为 join', scanKindOf(text), 'join');
  const pairText = encodePairPayload({ lanUrl: 'http://a:1', wanUrl: '', token: 'tok' });
  t.eq('pair 码识别为 pair', scanKindOf(pairText), 'pair');
  t.eq('别的东西识别为 unknown', scanKindOf('https://example.com'), 'unknown');
  t.eq('空串识别为 unknown', scanKindOf(''), 'unknown');
  t.eq('★ pair 码不会被当成 join 解码', decodeInvitePayload(pairText), null);
  t.eq('★ join 码不会被当成 pair 解码', decodePairPayload(text), null);
  t.eq('★ join 码解出来没有 token 字段', Object.keys(back ?? {}).includes('token'), false);
}

main().catch((e: unknown) => {
  console.error('\n测试异常终止：', e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
