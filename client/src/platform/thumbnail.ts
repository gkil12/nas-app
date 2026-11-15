import { javaBytesToUint8 } from './native-file-read';

/**
 * Android 相册缩略图（反射）。
 *
 * 这段**只能在真机上验证**，Node 里一行都跑不了（plus.android 不存在），
 * 所以隔离在这个文件里，与 native-media / native-file-read 的分工一致：
 * 真机出问题时排查范围就是这几个反射调用。
 *
 * 思路：优先拿系统已经算好的 MediaStore 缩略图（MINI，512px），
 * 拿不到再退到 API 29+ 的 `ContentResolver.loadThumbnail`（可指定尺寸）。
 * 拿到 Bitmap 后压缩成 JPEG 字节回传 —— 不把 Bitmap 对象交回 JS，
 * 因为那东西在 WebView 里没有可直接渲染的形式。
 */

interface PlusAndroidLike {
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  newObject(...args: unknown[]): unknown;
}

export interface ThumbnailBytes {
  /** 已编码的缩略图字节（JPEG） */
  bytes: Uint8Array;
  mime: string;
}

/** MediaStore.Images.Thumbnails / Video.Thumbnails 的 MINI_KIND */
const MINI_KIND = 1;

/**
 * 取一张缩略图，拿不到返回 null（调用方用占位图兜底，绝不因此报错）。
 *
 * @param a           plus.android 反射句柄
 * @param resolver    ContentResolver
 * @param uriParse    Uri.parse 的引用（由 native-media 传进来，避免这里再 importClass 一次）
 * @param assetId     MediaStore 的 _ID
 * @param maxPx       期望边长（loadThumbnail 用；MINI 缩略图固定 512 不受它影响）
 * @param isVideo     视频走 Video.Thumbnails 表
 */
export function androidThumbnail(
  a: PlusAndroidLike,
  resolver: unknown,
  uriParse: (u: string) => unknown,
  assetId: string,
  maxPx: number,
  isVideo: boolean,
): ThumbnailBytes | null {
  const id = Number(assetId);
  if (!Number.isFinite(id)) return null;

  let bitmap: unknown = null;

  // ① 系统预生成的缩略图（最省电，最兼容）
  const cls = isVideo
    ? 'android.provider.MediaStore$Video$Thumbnails'
    : 'android.provider.MediaStore$Images$Thumbnails';
  try {
    const Thumbs = a.importClass(cls);
    bitmap = a.invoke(Thumbs, 'getThumbnail', resolver, id, MINI_KIND, null);
  } catch {
    bitmap = null;
  }

  // ② API 29+：ContentResolver.loadThumbnail(uri, Size, signal)
  if (!bitmap) {
    try {
      const kind = isVideo ? 'video' : 'images';
      const uri = uriParse(`content://media/external/${kind}/media/${encodeURIComponent(String(assetId))}`);
      const Size = a.importClass('android.util.Size');
      const size = a.newObject(Size, maxPx, maxPx);
      bitmap = a.invoke(resolver, 'loadThumbnail', uri, size, null);
    } catch {
      bitmap = null;
    }
  }
  if (!bitmap) return null;

  // ③ Bitmap → JPEG byte[]
  let baos: unknown = null;
  try {
    const BAOS = a.importClass('java.io.ByteArrayOutputStream');
    baos = a.newObject(BAOS);
    const Format = a.importClass('android.graphics.Bitmap$CompressFormat');
    // CompressFormat.JPEG 是枚举常量：优先当静态字段取，取不到再用 valueOf
    const jpeg =
      (Format as { JPEG?: unknown } | null)?.JPEG ?? a.invoke(Format, 'valueOf', 'JPEG');
    const ok = a.invoke(bitmap, 'compress', jpeg, 80, baos);
    if (!ok) return null;
    const bytes = a.invoke(baos, 'toByteArray');
    const len = Number(a.invoke(bytes, 'length'));
    if (!len) return null;
    return { bytes: javaBytesToUint8(a, bytes, len), mime: 'image/jpeg' };
  } catch {
    return null;
  } finally {
    try {
      if (baos) a.invoke(baos, 'close');
    } catch {
      /* ignore */
    }
  }
}
