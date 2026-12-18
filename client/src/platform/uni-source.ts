import type { ByteRange, SourceAdapter, SourceFile } from '../core/source';
import { BROWSE_TIMEOUT_MS, IO_TIMEOUT_MS, callbackWithTimeout, isTimeoutError } from '../shared/timeout';
import { extFromMime, restoreOriginalName, stampOf } from '../shared/mediascan';
import { canReadNative, readRangeNative } from './native-file-read';

/**
 * uni-app 的文件来源适配器。
 *
 * 这里必须把一件产品事实说清楚：
 *   **「枚举整个相册」这件事，uni-app 没有内置能力。**
 *   uni 只提供 chooseImage / chooseVideo 这类「让用户挑几个」的接口，
 *   真正的相册遍历要靠 Android 的 MediaStore（或 iOS 的 PHPhotoLibrary），
 *   而这两者都需要原生插件（uni 原生插件或 UTS）才能拿到。
 *
 * 所以本文件实现的是**读取侧**（拿到路径或 Blob 之后怎么按分片读），
 * 而枚举侧抽象成 AlbumScanner 接口，v1 用「用户主动选择 + 目录扫描」顶上，
 * 原生 MediaStore 插件作为下一个里程碑接入，不改动传输内核。
 *
 * 这样分层的好处：传输内核已经用真服务端验证透了，
 * 后面接原生枚举时，风险被完全隔离在 scanner 这一层。
 */

/**
 * 一个可读句柄。App 端是本地路径，H5 端是 Blob。
 *
 * `bytes` 是给「我们自己造出来的内容」用的（比如导出通讯录）：它已经是一块内存里的
 * 字节，没必要也不可能伪装成路径。**存在的理由是 App 端没有 `Blob`** ——
 * 逻辑层不是 WebView，这样那样的浏览器对象说没就没（`AbortController` 已经栽过一次）。
 * 与其写 `typeof Blob !== 'undefined' ? ... : ...` 分两路，不如只留一条：
 * 手里有什么就存什么。
 */
export type UniHandle =
  | { kind: 'path'; path: string }
  | { kind: 'blob'; blob: Blob }
  | { kind: 'bytes'; bytes: Uint8Array };

/**
 * 句柄注册表。
 *
 * H5 上 File 对象无法序列化成 SourceFile.key，所以用一张表把
 * 「稳定 key」映射到「实际句柄」。App 端的路径可以直接当 key，用不上这张表。
 */
export class HandleRegistry {
  private readonly handles = new Map<string, UniHandle>();

  register(key: string, handle: UniHandle): void {
    this.handles.set(key, handle);
  }

  get(key: string): UniHandle | undefined {
    return this.handles.get(key);
  }

  delete(key: string): void {
    this.handles.delete(key);
  }

  get size(): number {
    return this.handles.size;
  }
}

/** H5 端 File 句柄 key 的前缀。冷启动后句柄丢失，这类 key 无法续传 */
export const BLOB_KEY_PREFIX = 'blob:';

/**
 * 是否为 H5 选的 File（Blob）句柄 key。
 * 这类 key 只在内存的 HandleRegistry 里有对应句柄，冷启动后必然读不到字节，
 * 恢复队列时应跳过而不是把它当成路径去打开。
 */
export function isBlobKey(key: string): boolean {
  return key.startsWith(BLOB_KEY_PREFIX);
}

/** HTML5+ 的最小类型声明。App 端由运行时注入，TS 侧只需要够用的形状 */
interface PlusFile {
  slice(start: number, end: number): Blob;
  size: number;
  lastModified?: number;
}

interface PlusMetadata {
  size?: number;
  modificationTime?: Date;
}

/**
 * plus.io 的 Entry。
 * 文件与目录共用同一个类型，靠 isFile / isDirectory 区分——
 * 这也是 HTML5+ 的真实形状（都继承自 Entry），照实声明比拆成两个更贴近运行时。
 */
interface PlusEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  /** 不含 scheme 的绝对路径，如 /storage/emulated/0/... */
  fullPath: string;
  /** 带 file:// scheme，可以直接回喂给 resolveLocalFileSystemURL */
  toLocalURL(): string;
  file(onSuccess: (f: PlusFile) => void, onFail: (e: unknown) => void): void;
  getMetadata(onSuccess: (m: PlusMetadata) => void, onFail: (e: unknown) => void): void;
  createReader(): {
    readEntries(onSuccess: (entries: PlusEntry[]) => void, onFail: (e: unknown) => void): void;
  };
}

declare const plus:
  | undefined
  | {
      io: {
        resolveLocalFileSystemURL(
          url: string,
          onSuccess: (entry: PlusEntry) => void,
          onFail: (e: unknown) => void,
        ): void;
      };
    };

/**
 * 有没有 plus.io。
 *
 * **必须每次现算，不能在模块加载时算一次存下来。**
 * App 冷启动时 plus 是由运行时异步注入的，模块求值的那一刻它多半还不存在；
 * 存下来的结果就是永久性的 `false` —— 于是「这个平台没有文件系统」这句话
 * 会被一直说下去，而这些代码本身其实完全正常。和 selectMediaBridge
 * 必须懒创建是同一个坑（见 stores/tasks.ts 的注释）。
 */
function hasPlusIo(): boolean {
  return typeof plus !== 'undefined' && Boolean(plus?.io);
}

function blobFromArrayBuffer(buf: ArrayBuffer): Uint8Array {
  return new Uint8Array(buf);
}

/** H5：直接用 Blob.slice，浏览器原生支持随机访问，成本 O(1) */
async function readBlobRange(blob: Blob, range: ByteRange): Promise<Uint8Array> {
  const slice = blob.slice(range.start, range.start + range.length);
  return blobFromArrayBuffer(await slice.arrayBuffer());
}

/**
 * 内存里的字节。**必须拷一份再交出去**，不能直接 `subarray`：
 * 返回的是视图，后台多个分片是并发读的，上游任何一次原地改写都会
 * 让已经发出去的分片内容变掉（而且顶层哈希早就算完了，对不上时无从追查）。
 */
function readBytesRange(bytes: Uint8Array, range: ByteRange): Uint8Array {
  const end = Math.min(range.start + range.length, bytes.length);
  return bytes.slice(Math.min(range.start, bytes.length), end);
}

/**
 * 一旦确认 WebView 的 FileReader 读不动 plus 的 File，就整条链路切到原生直读。
 *
 * 按**平台**而不是按文件记忆：这是运行时能力问题，不是某个文件的问题。
 * 不记忆的话，每一片分片都要白等一次超时才降级，一个 100 MB 的文件
 * 会用 25 次 × 超时把用户耗到放弃。
 */
let preferNativeRead = false;

/**
 * App：plus.io 解析路径 → File 对象 → slice → FileReader。
 * 这条链路在大文件上不算快，但它正确，而且能覆盖「用户在文件管理器里选的目录」。
 *
 * 唯一的问题是 FileReader 对 plus 的伪 Blob **不保证回调**（某些 ROM 上
 * onload / onerror 都不触发）。所以这里有两道保险：
 *   ① 超时（见 shared/timeout.ts）—— 把「永久转圈」变成一条明确错误；
 *   ② 原生直读兜底 —— 绕过 FileReader，让重试真的有机会成功。
 */
async function readPathRange(path: string, range: ByteRange): Promise<Uint8Array> {
  if (preferNativeRead && canReadNative()) return readRangeNative(path, range);

  const file = await resolvePlusFile(path);
  const slice = file.slice(range.start, range.start + range.length);
  try {
    return await readSliceBytes(slice, path);
  } catch (e) {
    if (!canReadNative()) throw e;
    // FileReader 这条路走不通。切到原生直读并记住，后面不再重复试错
    preferNativeRead = true;
    return readRangeNative(path, range);
  }
}

/** FileReader 读一段 Blob，带超时。超时后 abort，避免回调晚到时又走一遍成功分支 */
function readSliceBytes(slice: Blob, path: string): Promise<Uint8Array> {
  let reader: FileReader | null = null;
  return callbackWithTimeout<Uint8Array>(
    (ok, fail) => {
      try {
        reader = new FileReader();
      } catch (e) {
        fail(e);
        return;
      }
      reader.onload = () => {
        const result = reader?.result;
        if (result instanceof ArrayBuffer) ok(new Uint8Array(result));
        else fail(new Error(`读取 ${path} 的返回类型异常`));
      };
      reader.onerror = () => fail(new Error(`读取失败：${path}`));
      try {
        reader.readAsArrayBuffer(slice);
      } catch (e) {
        fail(e);
      }
    },
    IO_TIMEOUT_MS,
    `读取 ${path}`,
    {
      onTimeout: () => {
        try {
          reader?.abort();
        } catch {
          /* abort 失败无所谓，超时错误已经定了 */
        }
      },
    },
  );
}

function resolvePlusFile(path: string): Promise<PlusFile> {
  const io = plus?.io;
  if (!io) {
    return Promise.reject(new Error('当前环境没有可用的文件系统，请确认运行在 App 端'));
  }
  return callbackWithTimeout<PlusFile>(
    (ok, fail) => io.resolveLocalFileSystemURL(path, (entry) => entry.file(ok, fail), fail),
    IO_TIMEOUT_MS,
    `打开 ${path}`,
  );
}

async function statPath(path: string): Promise<{ size: number; mtime: number } | null> {
  try {
    const file = await resolvePlusFile(path);
    return { size: file.size, mtime: file.lastModified ?? Date.now() };
  } catch (e) {
    // 「读不动」与「文件不存在」是两件事。都返回 null 的话，超时会被内核
    // 翻译成「源文件已不存在」，把排查方向直接带偏，所以超时必须原样抛出
    if (isTimeoutError(e)) throw e;
    return null;
  }
}

export interface UniSourceOptions {
  registry?: HandleRegistry;
}

export function createUniSource(options: UniSourceOptions = {}): SourceAdapter & { registry: HandleRegistry } {
  const registry = options.registry ?? new HandleRegistry();

  return {
    name: hasPlusIo() ? 'plus.io' : 'blob.slice',
    registry,

    async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      const handle = registry.get(file.key);
      if (handle) {
        if (handle.kind === 'blob') return readBlobRange(handle.blob, range);
        if (handle.kind === 'bytes') return readBytesRange(handle.bytes, range);
        return readPathRange(handle.path, range);
      }
      // 没注册过的 key 一律当本地路径处理——App 端就是靠这个跑通的
      return readPathRange(file.key, range);
    },

    async stat(file: SourceFile): Promise<{ size: number; mtime: number } | null> {
      const handle = registry.get(file.key);
      if (handle?.kind === 'bytes') {
        // 内存里的字节没有「修改时间」这回事，用 0。
        // 内核只比对 size（见 uploader 的 SOURCE_CHANGED），mtime 只进快指纹，
        // 而快指纹另有 size 与首尾内容兜底，为它编一个时间戳反而是说谎。
        return { size: handle.bytes.length, mtime: 0 };
      }
      if (handle?.kind === 'blob') {
        // Blob 本身没有修改时间，只有 File 才有 lastModified。
        // 拿不到就用 0——反正快指纹里还有 size 与首尾内容兜底。
        const maybeFile = handle.blob as Blob & { lastModified?: number };
        const mtime = typeof maybeFile.lastModified === 'number' ? maybeFile.lastModified : 0;
        return { size: handle.blob.size, mtime };
      }
      const path = handle?.kind === 'path' ? handle.path : file.key;
      if (!hasPlusIo()) return null;
      return statPath(path);
    },
  };
}

// —— 选文件 ——

export interface PickedFile {
  file: SourceFile;
  handle: UniHandle;
}

interface ChooseFileLike {
  name?: string;
  path: string;
  size?: number;
  /** MIME，如 image/heic。决定扩展名，比路径尾巴可靠 */
  type?: string;
  blob?: Blob;
  lastModified?: number;
}

export interface PickOptions {
  /** 一次最多选几个 */
  count?: number;
  /** 归属来源名，写进 SourceFile.albumName。落点规则选「按相册名」时要用 */
  albumName?: string;
  /** 平台抹掉文件名时，合成名字用的扩展名（不带点） */
  fallbackExt?: string;
  /**
   * 是否允许降级到 chooseImage。
   * 相册备份为 true；文件备份必须为 false——拿照片接口去选文档是错的，
   * 用户会以为「选不了 PDF」，而不是「这个平台不支持」。
   */
  allowMediaFallback?: boolean;
}

function synthesizeName(path: string, index: number, ext: string): string {
  const tail = path.split('/').pop() ?? '';
  if (tail && /\.[a-z0-9]{2,5}$/i.test(tail)) return tail;
  // chooseImage 在部分平台会把文件名抹掉，这时合成一个带时间戳的名字，
  // 至少保证唯一且可读，用户将来在 NAS 上也认得出是哪一批
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `FILE_${stamp}_${String(index + 1).padStart(3, '0')}.${ext}`;
}

/**
 * 从临时副本里挑出一个「能用的名字」。
 *
 * App 端 `chooseImage` 的名字有两层污染：
 *   ① 系统复制副本时会**在原名前加一个毫秒时间戳**（`1791767690165_mmexport…`）；
 *   ② 部分平台干脆不给名字，只剩路径尾巴。
 * 所以先剥前缀，剥完什么都不剩（只剩时间戳）就用拍摄时间自造一个 ——
 * 之前是直接把那串时间戳当名字传上 NAS 的。
 */
function usableNameFrom(path: string, index: number, ext: string): string {
  const restored = restoreOriginalName(synthesizeName(path, index, ext));
  if (restored) return restored;
  return `IMG_${stampOf(Date.now())}.${ext}`;
}

function fromChooseFileResult(res: unknown, options: PickOptions): PickedFile[] {
  const r = res as { tempFiles?: ChooseFileLike[]; tempFilePaths?: string[] };
  const paths = r.tempFilePaths ?? [];
  const files = r.tempFiles ?? [];
  const ext = options.fallbackExt ?? 'bin';
  const out: PickedFile[] = [];
  files.forEach((f, i) => {
    const path = f.path || paths[i];
    if (!path) return;
    const name = f.name || synthesizeName(path, i, ext);
    // uni-h5 的 chooseFile/chooseImage 给出来的 tempFiles 本身就是浏览器 File
    // （不保证有单独的 .blob 字段）。之前只认 f.blob，H5 上拿到的 File 被当成
    // 路径句柄：既没有 plus.io 可读，也不能持久化；上传层会反复报 SOURCE_GONE。
    const blob = f.blob
      ?? (typeof Blob !== 'undefined' && f instanceof Blob ? (f as unknown as Blob) : undefined);
    // H5 的 File 对象无法序列化进 key，必须登记到注册表；拿得到 blob 就把它当句柄
    const size = f.size ?? blob?.size ?? 0;
    const key = blob ? `${BLOB_KEY_PREFIX}${name}:${size}:${i}:${Date.now()}` : path;
    out.push({
      file: { key, name, size, mtime: f.lastModified ?? Date.now(), albumName: options.albumName },
      handle: blob ? { kind: 'blob', blob } : { kind: 'path', path },
    });
  });
  if (!out.length) throw new Error('没有选中任何文件');
  return out;
}

/**
 * 让用户挑一批文件。
 *
 * H5 / 小程序走 uni.chooseFile，能拿到原始文件名与字节；
 * App 端**没有**选任意文件的接口（uni.chooseFile 在 App 上不可用），
 * 所以只有 allowMediaFallback 时才降级到 chooseImage，
 * 否则明确抛错——由调用方改用「浏览可读目录」那条路，
 * 而不是伪装成「选不了 PDF」。
 */
export function pickFiles(options: PickOptions = {}): Promise<PickedFile[]> {
  const count = options.count ?? 200;
  const chooser = uni as unknown as {
    chooseFile?: (o: Record<string, unknown>) => void;
  };

  if (typeof chooser.chooseFile === 'function') {
    return new Promise((resolve, reject) => {
      chooser.chooseFile!({
        count,
        success: (res: unknown) => {
          try {
            resolve(fromChooseFileResult(res, options));
          } catch (e) {
            reject(e);
          }
        },
        fail: () => reject(new Error('已取消选择')),
      });
    });
  }

  if (!options.allowMediaFallback) {
    return Promise.reject(
      new Error('这个平台没有「选择任意文件」的系统接口，请改用下面的目录浏览'),
    );
  }

  // App 端：chooseImage 返回真实临时路径，但拿不到原始文件名
  return new Promise((resolve, reject) => {
    uni.chooseImage({
      count,
      /**
       * **只要原图。** 不带这个参数时系统默认允许「压缩」那一档，
       * 而这是一份**归档备份**：用户选了一张 HEIC，传上去变成一张被压过、
       * 后缀还叫 jpg 的图，是不可逆的损失，而且他几个月后才会发现。
       * 备份应用没有理由替用户省这点流量。
       */
      sizeType: ['original'],
      success: (res) => {
        const paths = (res.tempFilePaths as string[]) ?? [];
        const files = (res.tempFiles as unknown as ChooseFileLike[]) ?? [];
        const out: PickedFile[] = paths.map((path, i) => {
          // 扩展名优先按系统给的 MIME 推。原来一律填 jpg：
          // 一张 HEIC 或 PNG 会被写成 `.jpg` 传上 NAS，在群晖里就是个打不开的文件
          const fromMime = extFromMime(files[i]?.type ?? '');
          const ext = fromMime !== 'bin' ? fromMime : (options.fallbackExt ?? 'jpg');
          const name = usableNameFrom(path, i, ext);
          // H5 的 chooseImage 返回的 tempFiles 本身就是 File（也有平台给 `blob` 字段）。
          // 只保存 path（H5 上是 blob: URL）到句柄表，后续读字节时既没有 plus.io
          // 也读不到 File，任务会一直以 SOURCE_GONE 重试。和 chooseFile 的结果一样，
          // 拿得到 Blob 就把它登记成 blob 句柄并改用不可持久化的 blob: key。
          // App 端 tempFiles 是纯路径对象、没有 Blob，走原来的 path 句柄。
          const withBlob = files[i] as (ChooseFileLike & { blob?: Blob }) | undefined;
          const hostBlob = withBlob?.blob
            ?? (typeof Blob !== 'undefined' && withBlob instanceof Blob ? (withBlob as unknown as Blob) : undefined);
          const size = files[i]?.size ?? hostBlob?.size ?? 0;
          const key = hostBlob
            ? `${BLOB_KEY_PREFIX}${name}:${size}:${i}:${Date.now()}`
            : path;
          return {
            file: {
              key,
              name,
              size,
              // 这个 mtime 是**副本的**，不是照片的。真正的拍摄时间要靠
              // 「回相册索引反查」补齐（见 native-media.ts#lookupLibraryAsset），
              // 拿不到时它就只是「今天」，不算说谎但也不准
              mtime: Date.now(),
              albumName: options.albumName,
            },
            handle: hostBlob ? { kind: 'blob' as const, blob: hostBlob } : { kind: 'path' as const, path },
          };
        });
        if (!out.length) reject(new Error('没有选中任何照片'));
        else resolve(out);
      },
      fail: () => reject(new Error('已取消选择')),
    });
  });
}

// —— App 端本地目录浏览 ——

export interface LocalEntry {
  name: string;
  /** 带 file:// scheme 的完整地址，可直接作为 SourceFile.key */
  path: string;
  isDirectory: boolean;
  size: number;
  mtime: number;
}

/**
 * App 端可以浏览的目录。
 *
 * 这里必须诚实：这些是**应用自己**能读到的目录，不是手机相册/文件管理器的全部。
 * 想浏览任意目录（比如 /storage/emulated/0/DCIM）在 Android 上要走 SAF
 * （Storage Access Framework），在 iOS 上要走 UIDocumentPicker，
 * 两者都需要原生插件，属于下一个里程碑。
 *
 * 列出来的这三个是 HTML5+ 保证可读的，足够覆盖「把下载的文件、其它 App
 * 分享过来的文档备份上去」这个真实需求，也是本页面存在的理由。
 */
export const LOCAL_SCAN_ROOTS: { label: string; hint: string; path: string }[] = [
  { label: '下载', hint: '应用下载目录', path: '_downloads/' },
  { label: '应用文档', hint: '应用私有文档目录', path: '_doc/' },
  { label: '外部文档', hint: '应用外部存储目录', path: '_documents/' },
];

export function canBrowseLocal(): boolean {
  return hasPlusIo();
}

function resolveEntry(path: string): Promise<PlusEntry> {
  const io = plus?.io;
  if (!io) return Promise.reject(new Error('当前环境没有可用的文件系统，请确认运行在 App 端'));
  return callbackWithTimeout<PlusEntry>(
    (ok, fail) => io.resolveLocalFileSystemURL(path, ok, fail),
    IO_TIMEOUT_MS,
    `打开 ${path}`,
  );
}

/**
 * 取一个 entry 的元数据。
 *
 * 拿不到就退化成 0，不因此中断整次浏览 —— 这里是**列表展示**，
 * 秀不出大小顶多难看一点，没必要让整个目录打不开。
 * 上传路径上的 stat 则相反，见 readPathRange 之上的注释。
 */
function readMeta(entry: PlusEntry): Promise<{ size: number; mtime: number }> {
  if (entry.isDirectory) return Promise.resolve({ size: 0, mtime: 0 });
  return callbackWithTimeout<{ size: number; mtime: number }>(
    (ok) => {
      entry.getMetadata(
        (m) => ok({ size: m.size ?? 0, mtime: m.modificationTime?.getTime() ?? 0 }),
        () => ok({ size: 0, mtime: 0 }),
      );
    },
    IO_TIMEOUT_MS,
    `读取 ${entry.name} 的信息`,
  ).catch(() => ({ size: 0, mtime: 0 }));
}

/**
 * 列一个目录。
 *
 * readEntries 在 HTML5+ 上**一次不保证返回全部**（与 W3C FileSystem 一致，
 * 需要反复调用直到返回空数组），只调一次就当成完整列表是很常见的坑：
 * 大目录会被静默截断，而且看起来「就是这个数」，极难发现。
 * 所以这里循环读到空为止，并设一个上限防止异常情况下死循环。
 */
export async function listLocalDir(path: string): Promise<LocalEntry[]> {
  const dir = await resolveEntry(path);
  if (!dir.isDirectory) throw new Error(`${path} 不是一个目录`);

  const reader = dir.createReader();
  const raw: PlusEntry[] = [];
  for (let round = 0; round < 200; round += 1) {
    const batch = await callbackWithTimeout<PlusEntry[]>(
      (ok, fail) => reader.readEntries(ok, fail),
      BROWSE_TIMEOUT_MS,
      `列出 ${path}`,
    );
    if (!batch.length) break;
    raw.push(...batch);
  }

  const metas = await Promise.all(raw.map((e) => readMeta(e)));
  return raw
    .map((e, i) => ({
      name: e.name,
      path: e.toLocalURL(),
      isDirectory: e.isDirectory,
      size: metas[i].size,
      mtime: metas[i].mtime || Date.now(),
    }))
    // 目录排前面，同类按名字排。和前端的目录选择器保持同一套排序直觉
    .sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
}

/**
 * 平台判定，供页面决定显示哪套交互。
 *
 * 不用条件编译（`// #ifdef H5`）的原因：那套注释指令在普通 TS 里是死代码，
 * 类型检查、单测都会碰到不可达分支。运行时判定更实在，
 * 而且能覆盖「H5 里嵌在 App WebView 中」这种边界情况。
 */
export const PLATFORM = {
  /** 是否 App 端（有 plus 运行时） */
  get isApp(): boolean {
    if (hasPlusIo()) return true;
    // uniPlatform 在 App 端返回 'app' / 'app-plus'
    try {
      const info = uni.getSystemInfoSync() as { uniPlatform?: string };
      return info.uniPlatform === 'app' || info.uniPlatform === 'app-plus';
    } catch {
      return false;
    }
  },
  get name(): string {
    try {
      const info = uni.getSystemInfoSync() as { uniPlatform?: string; system?: string };
      return `${info.uniPlatform ?? 'unknown'} ${info.system ?? ''}`.trim();
    } catch {
      return 'unknown';
    }
  },
};
