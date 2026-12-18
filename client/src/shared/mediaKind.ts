/**
 * 四类内容的归类 —— 媒体页的三段、文件库的类型筛选，都读这一份。
 *
 * 为什么不复用 `filetype.ts` 的 `categoryOf`：那一份是**上传落点**的分类，
 * 它的 category id 同时是 `sourceId`，会写进 TargetMap；往里面加「图片」
 * 就等于给每个用户的落点表多一行，属于改数据契约。这里只做展示分类。
 *
 * 单独成模块的理由和 chunker / filetype 一样：**归类错了不会报错**。
 * 一张 HEIC 落到「文档」里，界面只会安静地少一张照片，用户以为备份丢了。
 * 所以这些扩展名必须能在 Node 里被单测钉死。
 */

import { extensionOf } from './filetype';

export type MediaKind = 'photo' | 'video' | 'audio' | 'doc' | 'other';

const PHOTO_EXT = new Set([
  'jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif', 'bmp',
  'tif', 'tiff', 'avif', 'dng', 'raw', 'cr2', 'nef', 'arw', 'orf', 'rw2', 'srw',
]);

const VIDEO_EXT = new Set([
  'mp4', 'mov', 'm4v', 'avi', 'mkv', 'wmv', 'flv', 'webm',
  '3gp', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'rmvb',
]);

const AUDIO_EXT = new Set([
  'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'ape',
  'amr', 'wma', 'aiff', 'aif', 'wv', 'dsf', 'dff',
]);

const DOC_EXT = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'txt', 'md', 'csv', 'rtf', 'pages', 'numbers', 'key',
  'epub', 'mobi', 'tex', 'json', 'xml', 'yaml', 'yml',
]);

/**
 * 归类。认不出的一律 'other'，绝不返回 undefined。
 *
 * 顺序上先判媒体再判文档：`aiff` 与 `ts` 这类扩展名在两边都出现过，
 * 但「先匹配到的赢」比「两边都可以」更容易解释。
 */
export function kindOf(name: string): MediaKind {
  const ext = extensionOf(name);
  if (!ext) return 'other';
  if (PHOTO_EXT.has(ext)) return 'photo';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (DOC_EXT.has(ext)) return 'doc';
  return 'other';
}

/** 给用户看的中文名。文件库里直接当筛选项文案 */
export function kindLabel(kind: MediaKind): string {
  switch (kind) {
    case 'photo':
      return '照片';
    case 'video':
      return '视频';
    case 'audio':
      return '音乐';
    case 'doc':
      return '文档';
    default:
      return '其他';
  }
}

/** 细分标签，用在文件行的「类型 · 时间」里。未知类型不要留空 */
export function kindDetail(name: string): string {
  const ext = extensionOf(name);
  const kind = kindOf(name);
  if (kind === 'other' && !ext) return '无扩展名';
  return ext ? `${ext.toUpperCase()} · ${kindLabel(kind)}` : kindLabel(kind);
}

/** 一段文件名里各类内容各有几条。文件库顶部的计数条就是它 */
export function kindCounts(names: readonly string[]): Record<MediaKind, number> {
  const counts: Record<MediaKind, number> = { photo: 0, video: 0, audio: 0, doc: 0, other: 0 };
  for (const name of names) counts[kindOf(name)] += 1;
  return counts;
}

/** 去掉扩展名当曲名 / 标题用。`夜航.flac` → `夜航` */
export function titleOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}
