/**
 * 扩展名 → 类型 的单一事实来源。
 *
 * 服务端有两处需要它：统计分组（system.js 的 byType）与归档筛选（files.js 的
 * `type` 过滤）。抽成独立模块，避免同一张映射表出现两份、改一处漏一处。
 *
 * 与客户端 `shared/filetype.ts` 是同一套分类，但两边用途不同：
 * 那边决定「落到哪个目录」，这边决定「统计/筛选怎么分组」。
 */

export const TYPE_ORDER = ['图片', '视频', '音频', '文档', '压缩包', '其他'];

const TYPE_MAP = new Map();
const regExt = (type, exts) => exts.forEach((e) => TYPE_MAP.set(e, type));
regExt('图片', ['jpg', 'jpeg', 'png', 'gif', 'heic', 'heif', 'webp', 'bmp', 'tif', 'tiff', 'raw', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'svg', 'avif', 'psd']);
regExt('视频', ['mp4', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'webm', 'm4v', '3gp', '3g2', 'ts', 'mpg', 'mpeg', 'rmvb', 'mts']);
regExt('音频', ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'ape', 'amr', 'aiff', 'wma', 'mid']);
regExt('文档', ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'rtf', 'pages', 'numbers', 'key', 'odt', 'ods', 'odp', 'epub', 'mobi', 'json', 'xml', 'yml', 'yaml', 'log']);
regExt('压缩包', ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'dmg', 'tgz', 'zst']);

/** 扩展名（不带点）→ 类型。认不出归「其他」 */
export function classifyExtension(ext) {
  return TYPE_MAP.get(String(ext || '').toLowerCase()) || '其他';
}

/** 某一类型对应的全部扩展名（不带点）。供 SQL 里拼 `ext IN (...)` 用 */
export function extensionsOf(type) {
  const exts = [];
  for (const [e, t] of TYPE_MAP) if (t === type) exts.push(e);
  return exts;
}

/** 全部已登记的扩展名（五个已知类型的并集），用于「其他」类型的取反 */
export function allExtensions() {
  return TYPE_ORDER.slice(0, -1).flatMap((t) => extensionsOf(t));
}

/** 类型名是否合法（不含「其他」，它没有固定扩展名集合） */
export function isKnownType(type) {
  return TYPE_ORDER.slice(0, -1).includes(type);
}
