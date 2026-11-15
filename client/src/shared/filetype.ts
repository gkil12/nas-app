/**
 * 文件类型归类 —— 「文件」页按扩展名把选中的内容分流到各自的落点。
 *
 * 单独成模块的理由和 chunker 一样：**归类错了不会报错，只会让文件静静落到错目录**。
 * 用户往往几周后去 DSM 里找某份 PDF 才发现它在「其他」里。
 * 所以这段逻辑必须能在 Node 里被单测钉死，而不是埋在页面文件里。
 */

export interface FileCategory {
  /** 同时是落点的 sourceId，会写进 TargetMap */
  id: string;
  /** 一句话说明这一类是什么，直接展示给用户 */
  hint: string;
  /** 扩展名，小写、不带点。空数组表示兜底类 */
  exts: readonly string[];
}

/**
 * 顺序有意义：先匹配到的赢。
 * 「其他」放在最后且 exts 为空，作为兜底——不在这个列表里的扩展名全进它。
 */
export const FILE_CATEGORIES: readonly FileCategory[] = [
  {
    id: '文档',
    hint: 'PDF、Office、纯文本',
    exts: [
      'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
      'txt', 'md', 'csv', 'rtf', 'pages', 'numbers', 'key',
      'epub', 'mobi', 'tex', 'json', 'xml', 'yaml', 'yml',
    ],
  },
  {
    id: '音频',
    hint: '录音、音乐',
    exts: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'ape', 'amr', 'wma', 'aiff'],
  },
  {
    id: '视频',
    hint: '较大的录像文件',
    exts: ['mp4', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'webm', 'm4v', '3gp', 'ts', 'mpg', 'mpeg', 'rmvb'],
  },
  {
    id: '压缩包',
    hint: '备份包、素材包',
    exts: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'dmg', 'pkg', 'tgz'],
  },
  {
    id: '其他',
    hint: '没归到上面的都进这里',
    exts: [],
  },
];

/** 兜底类别的 id。找不到匹配时用它 */
export const FALLBACK_CATEGORY = '其他';

export function categoryIds(): string[] {
  return FILE_CATEGORIES.map((c) => c.id);
}

/**
 * 取扩展名。返回小写、不含点；没有扩展名时返回空串。
 *
 * 三处刻意处理：
 *   ① 用 lastIndexOf 而不是 split('.').pop()——「2026.10.08 报告.pdf」这种带点的文件名
 *      必须取 pdf，而不是 08 报告；
 *   ② 前导点文件（.gitignore）不算有扩展名，否则 gitignore 会被当成扩展名；
 *   ③ 末尾是点（「报告.」）同样不算。
 */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** 归类。认不出来的一律进兜底类，绝不返回 undefined */
export function categoryOf(name: string): string {
  const ext = extensionOf(name);
  if (!ext) return FALLBACK_CATEGORY;
  for (const c of FILE_CATEGORIES) {
    if (c.exts.includes(ext)) return c.id;
  }
  return FALLBACK_CATEGORY;
}

/**
 * 按类别分组，保持原始顺序。
 * 页面拿它直接调 enqueueFiles，一次入队一个落点。
 */
export function groupByCategory<T>(items: readonly T[], nameOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = categoryOf(nameOf(item));
    const bucket = groups.get(id);
    if (bucket) bucket.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

/** 给用户看的一句话：「这批文件会分流到 3 个落点」 */
export function describeSpread<T>(items: readonly T[], nameOf: (item: T) => string): string {
  const parts: string[] = [];
  for (const [id, group] of groupByCategory(items, nameOf)) {
    parts.push(`${id} ${group.length} 个`);
  }
  return parts.join(' · ');
}
