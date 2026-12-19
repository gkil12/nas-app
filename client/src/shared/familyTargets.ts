/**
 * 微信 / QQ 来源的**内容定位**规则。
 *
 * 这个文件不 import 任何 uni API —— 它只做「给我一批相册名/目录名，告诉我哪些属于
 * 微信照片」这种纯判断，因此能在 Node 里把真机上的坑先跑一遍。
 *
 * 为什么值得单独一层：
 *   方案 6.3 里最诚实的一句话是「相册名在不同版本/机型会变」。微信相册叫
 *   `WeiXin` / `WeChat` / `微信`，QQ 叫 `QQ` / `QQ_Images` / `QQ收藏`，
 *   而且**同一台手机上可能同时存在好几个**（微信用过两代目录、QQ 存过图也收过文件）。
 *   如果把「微信照片 = 名字等于 WeiXin 的相册」写死在页面里，换一台手机就少备份一半，
 *   而且不会报任何错 —— 用户只会觉得「怎么这次少了那么多」。
 *
 * 所以这里做三件事：
 *   ① 候选名 + 关键词**分层打分**，而不是一个 `===` 判断；
 *   ② 显式列出**排除名**（QQ 浏览器、QQ 音乐…），避免「包含 qq 就算」把无关相册吞进来；
 *   ③ 每条命中都带一句**给人看的原因**，因为方案要求把匹配结果交用户确认 ——
 *      用户在微信里选图时会一眼看出「QQ收藏 不在列表里」，但看不出「有一个相册被漏了」。
 */

import { SOURCE_META, type SourceId } from './familyConfig';

// ———————————————————————————— 来源分类 ————————————————————————————

export type SourceKind = 'photo' | 'file';

/** 走相册（MediaStore / PhotoKit）的来源 */
export const PHOTO_SOURCE_IDS = ['album', 'screenshot', 'wechatPhoto', 'qqPhoto'] as const;
/** 走文件目录的来源 */
export const FILE_SOURCE_IDS = ['wechatFile', 'qqFile'] as const;

export type PhotoSourceId = (typeof PHOTO_SOURCE_IDS)[number];
export type FileSourceId = (typeof FILE_SOURCE_IDS)[number];

export function isPhotoSource(id: string): id is PhotoSourceId {
  return (PHOTO_SOURCE_IDS as readonly string[]).includes(id);
}

export function isFileSource(id: string): id is FileSourceId {
  return (FILE_SOURCE_IDS as readonly string[]).includes(id);
}

export function kindOf(id: SourceId | string): SourceKind {
  return isFileSource(id) ? 'file' : 'photo';
}

export function sourceName(id: string): string {
  return SOURCE_META.find((m) => m.id === id)?.name ?? id;
}

// ———————————————————————————— 相册名候选 ————————————————————————————

export interface AlbumRule {
  /** 归一化后完全相同 → 高置信 */
  exact: readonly string[];
  /** 归一化后包含其一 → 中置信，需要用户确认 */
  keywords: readonly string[];
  /**
   * 命中即排除。**必须在打分之前生效**。
   *
   * 少了这一条，「包含 qq」会把 `QQBrowser`（QQ 浏览器下载的图）、
   * `QQMusic`（音乐封面）、`TencentVideo`（腾讯视频截图）全部算成 QQ 照片，
   * 于是家人的备份里混进一堆与 QQ 聊天无关的东西 —— 而这种错误
   * 用户是在 NAS 上翻照片时才发现，那时已经传了几千张。
   */
  excludes: readonly string[];
}

/**
 * 相册名归一化。
 *
 * 去空白与分隔符，是因为真机上同一个相册的写法有 `QQ_Images` / `QQ Images` /
 * `qq-images` 三种，只按原样比对会漏掉后两种。
 * 全角空格与不间断空格一并去掉：截图工具与输入法会产生它们，肉眼完全看不出来。
 */
export function normalizeAlbumName(raw: string): string {
  return String(raw ?? '')
    .replace(/[\u3000\u00a0\s]+/g, '')
    .replace(/[_\-·.]+/g, '')
    .toLowerCase();
}

/**
 * 来源 → 相册名规则。
 *
 * **四个照片来源都必须在这里有规则。** 早先这里只有微信/QQ 两条，手机自己拍的
 * 「相机胶卷」和「截图」交给页面各自判断 —— 结果「内容」页对这两个来源永远
 * `matchAlbums()` 返回空数组（规则缺失时按契约返回 `[]`），界面固定显示
 * 「这台手机上没找到『相机胶卷』对应的相册」。真机上（小米平板 / MIUI，
 * DCIM/Camera 下 105 张图，bucket 名就是 `Camera`）照片明明就在，用户没法备份。
 * 规则集中在这一处之后，页面不再各猜一套。
 */
export const PHOTO_ALBUM_RULES: Partial<Record<SourceId, AlbumRule>> = {
  /**
   * 相机胶卷。
   *
   * 只认相机自己的桶。截图、录屏、微信/QQ/拼多多/微博/抖音的下载图**都不是**
   * 手机自己拍的，混进来等于把家人聊天里存下的图当成本人照片备份。
   *
   * 刻意不写 `dcim`：截图也躺在 `DCIM/` 下面，按父目录名匹配会把截图整桶吞进来。
   */
  album: {
    exact: ['camera', '相机', '相机胶卷', 'cameraroll'],
    keywords: ['camera', '相机'],
    excludes: [
      'screenshot',
      'screencap',
      'screenrecord',
      '截图',
      '截屏',
      '录屏',
      'wechat',
      'weixin',
      '微信',
      'tencent',
      'qq',
      'pdd',
      'pinduoduo',
      'weibo',
      'douyin',
      'kuaishou',
      'bilibili',
      'wxwork',
      '企业微信',
    ],
  },
  /**
   * 截图。
   *
   * 各家桶名差异很大：`Screenshots`（AOSP/MIUI）、`截图`、`ScreenShot`、
   * `截屏`。四个都收。`ScreenRecorder` 是录屏视频桶，不是截图 —— 排除掉，
   * 否则一段录屏会被当成截图备份。
   */
  screenshot: {
    exact: ['screenshots', 'screenshot', '截屏', '截图', '屏幕截图', 'screencaps'],
    keywords: ['screenshot', 'screencap', '截屏', '截图'],
    excludes: ['screenrecord', '录屏'],
  },
  wechatPhoto: {
    // 同一台手机上「微信」常常同时存在两个相册：老版本的 WeiXin 与
    // 新版本按时间分的 WeChat。两个都要收，否则早期保存的图会被漏掉。
    exact: ['weixin', 'wechat', 'wechatimages', '微信', '微信图片', '微信视频', '微信保存'],
    keywords: ['weixin', 'wechat', '微信', 'micromsg', 'wechatimage'],
    // 企业微信是**另一个 App**，家人把它当微信照片备份是误会；
    // 微信读书/微信支付不产生相册，但有的机型会建同名空目录
    excludes: ['wxwork', 'wework', '企业微信', 'weread', '微信读书', 'wechatwork'],
  },
  qqPhoto: {
    exact: ['qq', 'qqimages', 'qq图片', 'qq照片', 'qq收藏', 'qq相册', 'qqsave', 'qqsaved'],
    keywords: ['qqimages', 'qq图片', 'qq照片', 'qq收藏', 'qq相册', 'qqsave'],
    // 这里**刻意不把裸 `qq` 放进 keywords**：放进去之后 `QQBrowser` /
    // `QQMusic` / `TencentVideo` 全都会被吞。`QQ` 本身列在 exact 里已足够。
    excludes: ['qqbrowser', 'qqmusic', 'qqreader', 'qqmail', 'qqnews', 'qqvideo', 'tencentvideo', '腾讯视频', 'qq浏览器', 'qq音乐', 'qq阅读'],
  },
};

// ———————————————————————————— 文件目录候选 ————————————————————————————

export interface FileDirRule {
  /**
   * 相对「手机存储根」的路径候选。Android 上 `/storage/emulated/0` 之下。
   *
   * 微信的文件**不在 MediaStore 里**（方案 6.3），只能按目录找。
   * 新旧版本目录不同：老版把接收文件塞在 `MicroMsg/Download`，
   * 新版分成按月份的子目录；QQ 同理。所以这里给的是「入口目录」，
   * 真正递归由 `native-dir.ts` 完成。
   */
  dirs: readonly string[];
  /** 目录名里出现这些就不进（避免把表情包、缓存当文件备份） */
  excludes: readonly string[];
  /** 给人看的说明 */
  note: string;
}

export const FILE_DIR_RULES: Partial<Record<SourceId, FileDirRule>> = {
  wechatFile: {
    dirs: ['tencent/MicroMsg/Download', 'tencent/MicroMsg/WeiXin', 'Download/WeiXin'],
    excludes: ['cache', 'emoji', '表情', 'thumb', 'thumbnail'],
    note: '微信收到的文件在 tencent/MicroMsg 下，Android 11 起需要你手动授权一次这个目录。',
  },
  qqFile: {
    dirs: ['tencent/QQfile_recv', 'QQfile_recv', 'tencent/QQ_Images'],
    excludes: ['cache', 'thumb', 'thumbnail'],
    note: 'QQ 收到的文件在 tencent/QQfile_recv 下，同样需要一次目录授权。',
  },
};

// ———————————————————————————— 匹配打分 ————————————————————————————

export interface AlbumLike {
  id: string;
  name: string;
  count: number;
}

export interface AlbumMatch {
  album: AlbumLike;
  /** 100 = 同名；80 = 前缀/被包含；55 = 关键词模糊命中 */
  score: number;
  confidence: 'high' | 'medium';
  /** 给人看的一句话，UI 直接显示，不让页面自己编 */
  why: string;
}

const SCORE_EXACT = 100;
const SCORE_AFFIX = 80;
const SCORE_KEYWORD = 55;

function hitsAny(haystack: string, needles: readonly string[]): string | null {
  for (const n of needles) {
    const k = normalizeAlbumName(n);
    if (k && haystack.includes(k)) return n;
  }
  return null;
}

/**
 * 把一个来源匹配到相册列表。
 *
 * 返回**全部**命中，按分数与张数降序 —— 一个来源匹配到多个相册是常态
 * （微信两代目录并存），页面把它们都列出来给家人确认。
 *
 * `albums` 为空或规则缺失时返回空数组，**不抛错**：调用方在真机上拿不到
 * 相册列表是正常情况（没授权、平台不支持），不该因此把页面打崩。
 */
export function matchAlbums(albums: readonly AlbumLike[], sourceId: string): AlbumMatch[] {
  const rule = PHOTO_ALBUM_RULES[sourceId as SourceId];
  if (!rule || !albums.length) return [];

  const out: AlbumMatch[] = [];
  for (const album of albums) {
    const n = normalizeAlbumName(album.name);
    if (!n) continue;

    // 排除先于打分。顺序反了会让「QQBrowser」拿到 80 分，再被排除名单丢掉 ——
    // 结果一样，但 why 会显示成「包含 QQ」然后消失，排查时看不懂
    if (hitsAny(n, rule.excludes)) continue;

    const exactHit = rule.exact.find((e) => normalizeAlbumName(e) === n);
    if (exactHit) {
      out.push({
        album,
        score: SCORE_EXACT,
        confidence: 'high',
        why: `相册「${album.name}」与「${sourceName(sourceId)}」的名字一致`,
      });
      continue;
    }

    // 前缀/被包含：`QQ_Images` 之于 `qqimages`，或 `微信图片2026` 之于 `微信图片`
    const affix = rule.exact.find((e) => {
      const k = normalizeAlbumName(e);
      return k.length >= 2 && (n.startsWith(k) || k.startsWith(n));
    });
    if (affix) {
      out.push({
        album,
        score: SCORE_AFFIX,
        confidence: 'high',
        why: `相册「${album.name}」的名字里带着「${affix}」`,
      });
      continue;
    }

    const kw = hitsAny(n, rule.keywords);
    if (kw) {
      out.push({
        album,
        score: SCORE_KEYWORD,
        confidence: 'medium',
        why: `相册「${album.name}」的名字里含「${kw}」，可能不是，请确认`,
      });
    }
  }

  return out.sort((a, b) => b.score - a.score || b.album.count - a.album.count);
}

/** 给了相册列表、但不是这个来源的 —— 页面用「没找到？看看这些」兜底 */
export function unmatchedAlbums(
  albums: readonly AlbumLike[],
  matches: readonly AlbumMatch[],
): AlbumLike[] {
  const hit = new Set(matches.map((m) => m.album.id));
  return albums.filter((a) => !hit.has(a.id));
}

export interface MatchSummary {
  /** 命中的相册数 */
  albums: number;
  /** 命中的照片/视频总张数 */
  count: number;
  /** 有没有中置信命中（有就必须让用户确认，不能默默全备） */
  needsConfirm: boolean;
  /** 一句话结论 */
  text: string;
}

/**
 * 匹配结果摘要。
 *
 * `needsConfirm` 是这一层唯一「有业务后果」的输出：中置信命中意味着
 * 「我猜这个相册是你的微信照片」，猜错会把不该传的东西传到 NAS。
 * 页面据此决定是直接列出还是先弹一次确认 —— 判断放在这里，是为了让
 * 「什么样的匹配需要确认」有唯一答案，而不是每个页面各写一个阈值。
 */
export function summarizeMatches(matches: readonly AlbumMatch[], label = '内容'): MatchSummary {
  const albums = matches.length;
  const count = matches.reduce((s, m) => s + (m.album.count || 0), 0);
  const needsConfirm = matches.some((m) => m.confidence === 'medium');
  if (!albums) {
    return { albums: 0, count: 0, needsConfirm: false, text: `没找到${label}所在的相册` };
  }
  return {
    albums,
    count,
    needsConfirm,
    text: needsConfirm
      ? `找到 ${albums} 个相册、约 ${count} 项，其中有些是猜的，请确认`
      : `找到 ${albums} 个相册、约 ${count} 项`,
  };
}

// ———————————————————————————— 平台限制（如实说明）————————————————————————————

export type Platform = 'android' | 'ios' | 'h5';

/**
 * iOS 上「微信照片」的降级办法。
 *
 * iOS 的 PhotoKit 能枚举相册，但**微信/QQ 存到相册的图没有独立相册名**，
 * 直接进「最近项目」。所以按相册名筛这条路径在 iOS 上根本不成立 ——
 * 与其做成一个「点了没反应」的按钮，不如换成「按最近时间筛」，
 * 并把这个事实写在界面上。
 */
export interface IosPhotoFallback {
  mode: 'recent';
  /** 默认回溯天数 */
  days: number;
  note: string;
}

export const IOS_PHOTO_FALLBACK: IosPhotoFallback = {
  mode: 'recent',
  days: 30,
  note: 'iPhone 上微信保存的图会直接进「最近项目」，没有单独的相册名。这里按最近时间列出，你勾选后再备份。',
};

export function iosFallbackNote(sourceId: string): string {
  if (!isPhotoSource(sourceId) || sourceId === 'album' || sourceId === 'screenshot') return '';
  return IOS_PHOTO_FALLBACK.note;
}

/**
 * 文件来源在各平台能不能读、要不要授权。返回**空串表示可直接走**，
 * 非空就是要显示给用户的说明 —— 用「能不能用」而不是布尔值，
 * 是因为这三种情况给用户的下一步动作完全不同（授权 / 换方式 / 别试了）。
 */
export function fileAccessNote(sourceId: string, platform: Platform): string {
  if (!isFileSource(sourceId)) return '';
  const rule = FILE_DIR_RULES[sourceId as SourceId];
  const where = rule?.note ?? '';
  if (platform === 'h5') {
    return '网页版读不到手机上微信/QQ 的文件目录，请用手机 App 操作。';
  }
  if (platform === 'ios') {
    return 'iPhone 上读不到微信/QQ 的文件目录（系统不开放）。可以在微信里「用其他应用打开」发到本 App。';
  }
  return `Android 11 起，微信/QQ 的文件目录要你手动授权一次；授权后长期有效。${where}`;
}

/** 需要 SAF 目录授权引导的平台组合 */
export function needsDirectoryGrant(sourceId: string, platform: Platform): boolean {
  return platform === 'android' && isFileSource(sourceId);
}

// ———————————————————————————— 与家庭配置对接 ————————————————————————————

export interface SourceOption {
  id: SourceId;
  name: string;
  hint: string;
  kind: SourceKind;
  /** 主模式里有没有启用。没启用的来源在副模式**根本不该出现**（方案 4.2②） */
  enabled: boolean;
}

/**
 * 把「家庭配置里的来源开关」变成页面要渲染的选项。
 *
 * 只返回启用的 —— 不做「禁用态灰显」。灰掉的开关对一个只想备份照片的家人
 * 只会产生一个疑问：「这个为什么点不了」。真正想开，去找管理员。
 */
export function enabledSourceOptions(
  flags: Partial<Record<SourceId, boolean>> | null | undefined,
  only?: SourceKind,
): SourceOption[] {
  const out: SourceOption[] = [];
  for (const meta of SOURCE_META) {
    if (!flags?.[meta.id]) continue;
    const kind = kindOf(meta.id);
    if (only && kind !== only) continue;
    out.push({ id: meta.id, name: meta.name, hint: meta.hint, kind, enabled: true });
  }
  return out;
}

/** 「备份选中的 N 项」—— 数字与单位都在这里定，免得三个页面各写一种说法 */
export function backupActionLabel(n: number): string {
  return n > 0 ? `备份选中的 ${n} 项` : '先选要备份的内容';
}
