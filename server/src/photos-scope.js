import path from 'node:path';
import fsp from 'node:fs/promises';
import { config } from './config.js';
import { HttpError } from './http.js';
import { assertNoEscape, normalizeVirtual, resolveSafe } from './safe-path.js';
import { allowedDirsOf, within } from './paths.js';

/**
 * 照片层的**第二层隔离**：把客户端给的位置收进「这个令牌有权看」的范围。
 *
 * 这块判定原本长在 `engine.js` 里。自研照片层（`photos-native.js`）出现之后，
 * 「谁的哪些目录能看」这件事与「图从哪来」无关 —— 引擎和自研两条路必须用
 * **同一份**判据，否则迟早出现「引擎模式下越权返回 403、自研模式下却放行」这种
 * 只在其中一条路上复现的漏洞。于是判定搬到这里，两条路各自 import。
 *
 * 与写路径的 `gateway()` 同一套判据（`allowedDirsOf` + `within`），但**不查第③道闸
 * （目录是否已存在）**：浏览是读，读一个还不存在的目录只该回 404，
 * 不该回「管理员还没创建存放位置」—— 那是写路径的语义，用在读上会误导。
 */
export function resolvePhotoView(principal, virtual, { required = false } = {}) {
  const root = config.roots[0].virtual;
  const allowed = allowedDirsOf(principal, root);
  if (!allowed.length) {
    throw new HttpError(403, '这个成员还没有被分配存储位置，请联系管理员', 'NO_DIR_ASSIGNED');
  }

  const given = virtual === undefined || virtual === null || virtual === '';
  if (given && required) throw new HttpError(400, '缺少 path 参数', 'MISSING_PATH');
  let v;
  if (given) {
    v = allowed[0]; // 不指定就是「我的默认目录」——副模式的画廊第一次进来走这条
  } else {
    try {
      v = normalizeVirtual(String(virtual));
    } catch (e) {
      throw new HttpError(400, e.message, e.code || 'BAD_PATH');
    }
  }

  if (!within(v, root)) throw new HttpError(403, `没有权限浏览该位置：${v}`, 'OUT_OF_ROOT');
  if (!allowed.some((d) => within(v, d))) {
    throw new HttpError(403, `没有权限浏览该位置：${v}`, 'OUT_OF_MEMBER_DIR');
  }
  return v;
}

/**
 * 磁盘侧的第二道核对：把虚拟路径落到真实磁盘，并确认路径上的符号链接没有把
 * 人带出根目录。虚拟路径是字符串比较，符号链接是文件系统层面的事 ——
 * 只有这一步能把两者对上。
 */
export async function assertPhotoDiskScope(principal, virtual) {
  const root = config.roots[0];
  const allowed = allowedDirsOf(principal, root.virtual);
  if (!allowed.some((dir) => within(virtual, dir))) throw new HttpError(403, '没有权限浏览该位置', 'OUT_OF_MEMBER_DIR');

  const realRoot = await fsp.realpath(root.disk).catch(() => root.disk);
  const { abs } = resolveSafe(virtual, config.roots);
  let probe = abs;
  let realProbe;
  for (;;) {
    try {
      realProbe = await fsp.realpath(probe);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(probe);
      if (parent === probe) throw e;
      probe = parent;
    }
  }
  const expectedProbe = path.resolve(realRoot, path.relative(root.disk, probe));
  if (path.resolve(realProbe) !== expectedProbe) {
    throw new HttpError(403, '成员照片目录包含越权符号链接', 'SYMLINK_ESCAPE');
  }
  try {
    await assertNoEscape(abs, realRoot);
  } catch (e) {
    if (e?.code === 'SYMLINK_ESCAPE') throw new HttpError(403, e.message, e.code);
    throw e;
  }
}

/** 虚拟路径 + 子项名 → 子项虚拟路径。目录项拼接只有这一处 */
export const joinVirtual = (virtual, name) => path.posix.join(virtual, String(name));

/**
 * 按扩展名判媒体类型。引擎与自研两条路共用同一张表，避免同一个文件在两条路上类型不同。
 *
 * 为什么要有 `file` 这一档（这一档是修 bug 加的）：早先的写法是「非视频非音频 = 照片」，
 * 于是在群晖共享目录里 .apk / .zip / .txt / .db 全被当成照片。后果不是「多显示几项」这么轻：
 *   ① 相册网格里出现一堆解码不了的方块；
 *   ② 更贵的是缩略图 —— sharp 解码失败后会**回退直出原图**，一个 28MB 的
 *      base(3).apk 就会被当成缩略图整份推给手机，滚一屏能把蜂窝流量吃光。
 * 所以现在只有**明确的图片扩展名**算 photo，其余一律 `file`，由列目录那一步直接滤掉。
 */
const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v|3gp|mts|m2ts|wmv|flv|mpg|mpeg)$/i;
const AUDIO_EXT = /\.(mp3|m4a|aac|flac|wav|ogg|opus|wma|aiff|ape|amr)$/i;
const PHOTO_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|jxl|dng|cr2|cr3|nef|arw|raf|orf|rw2|sr2|pef)$/i;

export const mediaTypeOf = (name) =>
  VIDEO_EXT.test(name) ? 'video'
    : AUDIO_EXT.test(name) ? 'audio'
      : PHOTO_EXT.test(name) ? 'photo'
        : 'file';

/** 是不是相册该显示的东西。`file`（文档、安装包、压缩包…）一律不进相册 */
export const isMediaType = (type) => type !== 'file';
