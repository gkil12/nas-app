import { javaBytesToUint8Async } from './native-file-read';

/**
 * Android 相册缩略图（反射）。
 *
 * 这段**只能在真机上验证**，Node 里一行都跑不了（plus.android 不存在），
 * 所以隔离在这个文件里，与 native-media / native-file-read 的分工一致：
 * 真机出问题时排查范围就是这几个反射调用。
 *
 * 三条通路，从最省电到最兜底：
 *   ① MediaStore 预生成的 MINI 缩略图（512px，系统算好的）
 *   ② API 29+ 的 `ContentResolver.loadThumbnail`（可指定边长）
 *   ③ 直接 `openInputStream` + `BitmapFactory.decodeStream` 自己缩
 *
 * **为什么要三条而不是一条：** 真机上一旦静默失败，界面只是「格子空着」，
 * 没有任何错误可看。三条通路各自记一条失败原因到 `thumbnailDiagnostic()`，
 * 页面把它们当提示显示出来 —— 这样「缩略图不出来」才第一次变成可读的证据，
 * 而不是靠再打一次包去猜。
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

/** 最近几条失败原因（去重、最多 6 条）。只在本次会话有效，用途是让失败可见 */
const failures: string[] = [];

function note(step: string, detail: unknown): void {
  const text =
    detail instanceof Error
      ? `${detail.name}: ${detail.message}`
      : String(detail ?? '(空)');
  const line = `${step} → ${text}`.slice(0, 160);
  if (!failures.includes(line)) failures.push(line);
  // 上限从 3 提到 6：原来只留最后 3 条，⓪ 的失败会被 ①②③ 挤掉，
  // 于是「按路径解码也失败了」这个最关键的信息永远显示不出来
  while (failures.length > 6) failures.shift();
  if (typeof console !== 'undefined') console.warn('[thumbnail]', line);
}

/** 取最近失败的说明，页面用它显示提示；没失败过就是空串 */
export function thumbnailDiagnostic(): string {
  return failures.join(' · ');
}

/** 清掉旧记录：换相册/重扫时先清，免得上一批的原因一直挂着 */
export function clearThumbnailDiagnostic(): void {
  failures.length = 0;
}

/**
 * 把 bitmap 缩到长边不超过 maxPx。失败就原样返回（大图总比空白好）。
 *
 * `createScaledBitmap` 的最后一个参数是 filter（true = 双线性），
 * 布尔字面量在这里是安全的 —— 它不涉及重载匹配。
 */
function scaleDown(a: PlusAndroidLike, bitmap: unknown, maxPx: number): unknown {
  try {
    const w = Number(a.invoke(bitmap, 'getWidth'));
    const h = Number(a.invoke(bitmap, 'getHeight'));
    const long = Math.max(w, h);
    if (!w || !h || long <= maxPx) return bitmap;
    const ratio = maxPx / long;
    const nw = Math.max(1, Math.round(w * ratio));
    const nh = Math.max(1, Math.round(h * ratio));
    const BitmapCls = a.importClass('android.graphics.Bitmap');
    const scaled = a.invoke(BitmapCls, 'createScaledBitmap', bitmap, nw, nh, true);
    return scaled ?? bitmap;
  } catch (e) {
    note('③ createScaledBitmap', e);
    return bitmap;
  }
}

/**
 * 取一张缩略图，三条通路都拿不到返回 null（调用方用占位图兜底，绝不因此报错）。
 *
 * @param a           plus.android 反射句柄
 * @param resolver    ContentResolver
 * @param uriParse    Uri.parse 的引用（由 native-media 传进来，避免这里再 importClass 一次）
 * @param assetId     MediaStore 的 _ID
 * @param maxPx       期望边长（②③ 用；MINI 缩略图固定 512 不受它影响）
 * @param isVideo     视频走 Video.Thumbnails 表
 * @param dataPath    MediaStore 的 `_data` 绝对路径（真机上唯一能用的入口）
 * @param readWhole   按绝对路径整块读文件；页面用 WebView 自己的解码器显示
 */
export async function androidThumbnail(
  a: PlusAndroidLike,
  resolver: unknown,
  uriParse: (u: string) => unknown,
  assetId: string,
  maxPx: number,
  isVideo: boolean,
  dataPath?: string,
  readWhole?: (path: string) => Promise<ThumbnailBytes | null>,
): Promise<ThumbnailBytes | null> {
  const id = Number(assetId);
  if (!Number.isFinite(id)) {
    note('assetId 不是数字', assetId);
    return null;
  }

  // ⓪ 按绝对路径整块读字节，原样交给页面。
  //
  // 真机实测（2026-12-12）：这个运行时里静态方法调用普遍拿不到结果 ——
  // `Uri.parse` 返回 null、`BitmapFactory.decodeFile(路径)` 返回 null，
  // 而同一个路径 `java.io.File(path).length()` 是正常的 140920。
  // 所以 ①②③ 这些依赖静态方法（getThumbnail / loadThumbnail / decodeStream）
  // 的通路注定是空的；而「FileInputStream + getChannel 读字节」是实例方法，
  // 已由备份链路的成功（指纹计算 + 上传 138KB 到 100%）证明可用。
  // 视频文件本身不能作为图片显示，哪怕很小也只走系统取帧接口。
  if (!isVideo && dataPath && readWhole) {
    try {
      const raw = await readWhole(dataPath);
      if (raw) return raw;
      note('⓪ 整块读文件失败', dataPath);
    } catch (e) {
      note('⓪ 整块读文件', e);
    }
  }

  const kind = isVideo ? 'video' : 'images';
  const uri = uriParse(
    `content://media/external/${kind}/media/${encodeURIComponent(String(assetId))}`,
  );

  let bitmap: unknown = null;

  // ⓪b 按 `_data` 绝对路径用 BitmapFactory.decodeFile 解码（静态方法，实测返回 null）。
  //    留着只为在诊断卡上显示「它确实失败了」，出图的活已经交给上面的整块读。
  if (!isVideo && dataPath) {
    try {
      const Factory = a.importClass('android.graphics.BitmapFactory');
      const byFile = a.invoke(Factory, 'decodeFile', dataPath);
      if (byFile) bitmap = scaleDown(a, byFile, maxPx);
      else note('⓪b decodeFile 返回空', dataPath);
    } catch (e) {
      note('⓪b decodeFile', e);
      bitmap = null;
    }
  } else if (!isVideo) {
    // 走到这里说明列目录时没记到 `_data`（列不存在，或 id 对不上）。
    // 不写出来的话，「按路径解码」这一步无声无息地被跳过，看起来像没执行
    note('⓪ 没有 _data 路径', assetId);
  }

  // ① 系统预生成的缩略图（最省电，最兼容）
  if (!bitmap) try {
    const cls = isVideo
      ? 'android.provider.MediaStore$Video$Thumbnails'
      : 'android.provider.MediaStore$Images$Thumbnails';
    const Thumbs = a.importClass(cls);
    bitmap = a.invoke(Thumbs, 'getThumbnail', resolver, id, MINI_KIND, null);
    if (!bitmap) note('① getThumbnail 返回空', cls);
  } catch (e) {
    note('① getThumbnail', e);
    bitmap = null;
  }

  // ② API 29+：ContentResolver.loadThumbnail(uri, Size, signal)
  if (!bitmap) {
    try {
      const Size = a.importClass('android.util.Size');
      const size = a.newObject(Size, maxPx, maxPx);
      // signal 传真实实例而不是 null：plus.android 给强类型参数传 null
      // 时容易匹配不到重载，整条调用静默失败（这正是「图片空白却无报错」的成因）
      const signal = a.newObject(a.importClass('android.os.CancellationSignal'));
      bitmap = a.invoke(resolver, 'loadThumbnail', uri, size, signal);
      if (!bitmap) note('② loadThumbnail 返回空', 'API 29+');
    } catch (e) {
      note('② loadThumbnail', e);
      bitmap = null;
    }
  }

  // ③ 自己解码 + 缩放。刻意用单参 decodeStream：不需要 Options/Rect，
  //    也就不存在「传 null 匹配不到重载」这一层风险
  if (!bitmap && !isVideo) {
    let stream: unknown = null;
    try {
      stream = a.invoke(resolver, 'openInputStream', uri);
      if (!stream) {
        note('③ openInputStream 返回空', 'content uri');
      } else {
        const Factory = a.importClass('android.graphics.BitmapFactory');
        bitmap = a.invoke(Factory, 'decodeStream', stream);
        if (!bitmap) {
          note('③ decodeStream 返回空', 'stream 已打开');
        } else {
          // 原图可能是 4000px 宽：不缩就压，一条 data URL 能有几 MB，
          // 105 格铺满会把 WebView 内存吃穿。这里缩到 maxPx 以内再压。
          bitmap = scaleDown(a, bitmap, maxPx);
        }
      }
    } catch (e) {
      note('③ decodeStream', e);
      bitmap = null;
    } finally {
      try {
        if (stream) a.invoke(stream, 'close');
      } catch {
        /* ignore */
      }
    }
  }

  if (!bitmap) return null;

  // ④ Bitmap → JPEG byte[]
  let baos: unknown = null;
  try {
    const BAOS = a.importClass('java.io.ByteArrayOutputStream');
    baos = a.newObject(BAOS);
    const Format = a.importClass('android.graphics.Bitmap$CompressFormat');
    // CompressFormat.JPEG 是枚举常量：优先当静态字段取，取不到再用 valueOf
    const jpeg =
      (Format as { JPEG?: unknown } | null)?.JPEG ?? a.invoke(Format, 'valueOf', 'JPEG');
    const ok = a.invoke(bitmap, 'compress', jpeg, 80, baos);
    if (!ok) {
      note('④ compress 返回 false', 'JPEG/80');
      return null;
    }
    const bytes = a.invoke(baos, 'toByteArray');
    const len = Number(a.invoke(bytes, 'length'));
    if (!len) {
      note('④ toByteArray 长度 0', 'ByteArrayOutputStream');
      return null;
    }
    return { bytes: await javaBytesToUint8Async(a, bytes, len), mime: 'image/jpeg' };
  } catch (e) {
    note('④ Bitmap→JPEG', e);
    return null;
  } finally {
    try {
      if (baos) a.invoke(baos, 'close');
    } catch {
      /* ignore */
    }
  }
}
