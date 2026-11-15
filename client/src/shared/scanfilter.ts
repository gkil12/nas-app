import { matchesAny, matchedPattern } from './glob';

/**
 * 扫描过滤（M3 扩展名名单 + M7 排除目录）。
 *
 * 这两条都属于「**不放过比多放过的代价大得多**」的一类规则：
 * 漏掉一个该备份的文件，用户几个月后在 NAS 上找不到照片时才发现；
 * 多备份几个缓存文件，只是多占点空间。
 *
 * 所以这里的默认值刻意保守：默认**不排除**任何东西，扩展名默认**全收**。
 * 想让用户开启白名单，必须由他在界面上明确勾选。
 *
 * 例外是 `DEFAULT_EXCLUDES` —— 那些目录里的东西不是「用户的数据」，
 * 而是应用的私有缓存，备份上去只会把归档搞乱。这一条默认开启。
 */

/**
 * 默认排除目录（M7）。
 *
 * 逐条说明为什么：
 *   Android/data / Android/obb  —— 应用的私有目录，几十万个碎文件，且随时会被系统清掉
 *   .thumbnails / .cache        —— 缩略图缓存，删了会自动重建
 *   LOST.DIR                    —— Android 修复文件系统时产生的碎片，不是用户数据
 *   .trash / .Trash             —— 回收站，备份它等于把「已经删掉的东西」又存一份
 *   node_modules / .git         —— 开发机的常见目录，同步上去毫无意义
 *   微信/QQ 的缓存子目录         —— 聊天图片的原始文件在别处，这里多半是缩略图与数据库
 *
 * 注意 `微信` 这类中文目录名只排除其中的缓存子目录，不排除整个目录：
 * 「微信收到的文件」恰恰是用户很可能想备份的东西。
 */
export const DEFAULT_EXCLUDES: readonly string[] = [
  'Android/data',
  'Android/obb',
  'Android/media',
  '.thumbnails',
  '.cache',
  '.nomedia',
  'LOST.DIR',
  '.trash',
  '.Trash',
  'node_modules',
  '.git',
  '.svn',
  '**/Android/data/**',
  '**/Tencent/MicroMsg/**/cache/**',
  '**/Tencent/MicroMsg/**/image2/**',
  '**/Tencent/QQfile_recv/**',
  '**/com.tencent.mm/cache/**',
  '**/com.tencent.mobileqq/cache/**',
  '**/DCIM/.thumbnails/**',
  '**/.gs/**',
  '**/#recycle/**',
];

export interface ScanFilter {
  /** 排除目录的 glob 列表。空数组表示不排除任何东西 */
  excludeDirs: readonly string[];
  /** 扩展名白名单（不含点，小写）。非空时**只**备份这些 */
  includeExt: readonly string[];
  /** 扩展名黑名单。白名单非空时忽略黑名单 */
  excludeExt: readonly string[];
  /** 跳过隐藏文件（以 `.` 开头） */
  skipHidden: boolean;
  /** 跳过零字节文件 */
  skipEmpty: boolean;
}

export const DEFAULT_SCAN_FILTER: ScanFilter = {
  excludeDirs: DEFAULT_EXCLUDES,
  includeExt: [],
  excludeExt: [],
  skipHidden: false,
  skipEmpty: false,
};

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
};

export type SkipReason = 'excluded-dir' | 'ext-not-included' | 'ext-excluded' | 'hidden' | 'empty' | 'pattern';

export interface SkipDecision {
  skip: boolean;
  reason?: SkipReason;
  /** 命中的具体规则，UI 上要告诉用户是哪一条 */
  rule?: string;
}

const KEEP: SkipDecision = { skip: false };

/**
 * 该不该跳过这个文件。
 *
 * 判定顺序是有讲究的：先看目录再看扩展名。
 * 因为「在 Android/data 里」这个事实比扩展名更强 ——
 * 就算用户把 jpg 加进白名单，也不该把应用缓存里的图收进来。
 */
export function shouldSkip(filePath: string, name: string, size: number, filter: ScanFilter): SkipDecision {
  const hit = matchedPattern(filter.excludeDirs, filePath);
  if (hit) return { skip: true, reason: 'excluded-dir', rule: hit };

  if (filter.skipHidden && name.startsWith('.')) return { skip: true, reason: 'hidden' };

  const ext = extOf(name);
  const inc = filter.includeExt.map((e) => String(e).replace(/^\./, '').toLowerCase()).filter(Boolean);
  const exc = filter.excludeExt.map((e) => String(e).replace(/^\./, '').toLowerCase()).filter(Boolean);

  if (inc.length) {
    if (!inc.includes(ext)) return { skip: true, reason: 'ext-not-included' };
  } else if (exc.length && exc.includes(ext)) {
    return { skip: true, reason: 'ext-excluded' };
  }

  if (filter.skipEmpty && size === 0) return { skip: true, reason: 'empty' };

  return KEEP;
}

export function shouldSkipPath(path: string, filter: ScanFilter): boolean {
  return matchesAny(filter.excludeDirs, path);
}

/** 从一批路径里挑出被排除的那些。设置页要能预览「这条规则会挡住什么」 */
export function previewExcluded(paths: readonly string[], filter: ScanFilter, limit = 50): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (shouldSkipPath(p, filter)) {
      out.push(p);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** 常见扩展名分组，设置页勾选用 */
export const EXT_GROUPS: readonly { label: string; exts: readonly string[] }[] = [
  { label: '照片', exts: ['jpg', 'jpeg', 'png', 'gif', 'heic', 'heif', 'webp', 'bmp', 'tif', 'tiff', 'dng', 'raw'] },
  { label: '视频', exts: ['mp4', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'webm', 'm4v', '3gp', 'mts'] },
  { label: '音频', exts: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'amr'] },
  { label: '文档', exts: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'rtf', 'epub'] },
  { label: '压缩包', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'iso'] },
];
