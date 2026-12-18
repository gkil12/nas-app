/**
 * 「没被算进来的相册」怎么写成一行字。
 *
 * 这段提示是给家人看的诊断线索，不是相册清单：真机上系统相册名混着
 * 「网易70元撸1年腾讯视频会员+80元实物+各种其他年费vip_qbPartExtractedDir」
 * 这种营销名，十几个原样铺出来会把整块提示糊成一坨，反而看不出重点。
 * 所以只列前几个、长名截断，其余收进一次点击。
 */

/** 一行里最多直接列几个相册名 */
export const UNMATCHED_PREVIEW = 3;

/**
 * 单个相册名最多留几个字。
 *
 * 取 14 是量出来的：卡片宽度下 14 个汉字正好一行放得下两个半名字，
 * 再长就会在中间折行，读起来像两段话。
 */
export const UNMATCHED_NAME_MAX = 14;

/** 相册名可能带首尾空白（系统给的），截断前先收掉 */
export function shortAlbumName(name: string, max: number = UNMATCHED_NAME_MAX): string {
  const trimmed = name.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(1, max - 1))}…`;
}

/** 「A、B、C」；展开时全列，收起时只列前 limit 个 */
export function previewUnmatched(names: string[], expanded: boolean, limit: number = UNMATCHED_PREVIEW): string {
  const shown = expanded ? names : names.slice(0, limit);
  return shown.map((name) => shortAlbumName(name)).join('、');
}

/** 展开按钮的文案；没有需要收起的内容时返回空串（模板据此决定要不要渲染） */
export function moreLabel(total: number, expanded: boolean, limit: number = UNMATCHED_PREVIEW): string {
  if (total <= limit) return '';
  return expanded ? '收起' : `展开其余 ${total - limit} 个`;
}
