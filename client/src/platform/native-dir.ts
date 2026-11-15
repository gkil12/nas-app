import type { ByteRange, SourceAdapter, SourceFile } from '../core/source';
import { iosDataToUint8, javaByteArray, javaBytesToUint8 } from './native-file-read';

/**
 * 原生目录桥（Android SAF / iOS UIDocumentPicker）—— 边界表第 2 项。
 *
 * 要解决的是一件 uni-app 本身做不到的事：**让用户授权任意一个目录，并长期读它**。
 *
 *   · `uni.chooseFile` 在 App 端不存在（只有 H5 / 小程序有）；
 *   · `uni.chooseImage` 只能选相册里的图，选不了 PDF、选不了整个目录；
 *   · `plus.io` 只能读应用自己的沙盒（`_doc/`、`_downloads/`），
 *     读 `/storage/emulated/0/DCIM` 需要申请「所有文件访问权限」，
 *     而那个权限在应用商店审核里几乎必被驳回。
 *
 * 正路是让系统把「某个目录的访问权」单独授给应用：
 *   · Android → Storage Access Framework，用户选一次，拿到一个可持久化的 tree uri；
 *   · iOS     → UIDocumentPickerViewController，用户选一次，拿到一个安全作用域 URL。
 *
 * ── 这一层为什么必须和 MediaScanner 分开 ──
 * 相册是「系统已经知道有哪些内容，你只要列举」；目录是「用户临时指定一个位置，
 * 由你自己去遍历」。前者的标识是系统资产 id，后者是文档 id / 文件 URL，
 * 两者没有任何可复用的形状。硬揉在一起只会让两边都变难改。
 *
 * ── 一个必须说清楚的限制 ──
 * 本文件里 Android / iOS 两套实现**只能在真机上验证**。Node 里跑不了 plus.android。
 * 所以这里刻意把「可在 Node 里测的纯逻辑」（路径拆分、条目归一、目录优先排序、
 * 扩展名推断）与「只能上真机的反射调用」分开写：前者导出、有单测，
 * 后者单独成块，真机出问题时排查范围能缩到几个反射调用上。
 */

// ———————————————————————————— 可单测的纯逻辑 ————————————————————————————

export interface DirHandle {
  /** 不透明标识。Android 是 `content://…/tree/…`，iOS 是安全作用域 URL */
  id: string;
  /** 展示给用户的名字，通常就是共享/目录名 */
  name: string;
  platform: 'android' | 'ios';
  /** 是否已取得持久化授权（Android 需要 takePersistableUriPermission） */
  persisted?: boolean;
}

export interface DirEntry {
  /** 回喂给 readFile / list 的标识：Android 是 documentId，iOS 是子路径 */
  id: string;
  name: string;
  isDirectory: boolean;
  /** 目录为 0 —— 系统对目录通常不给大小，别假装知道 */
  size: number;
  mtime: number;
  /** 系统给的 MIME。目录是 `vnd.android.document/directory` */
  mimeType?: string;
}

/** URI 去掉结尾斜杠；`content://x/tree/a%2Fb/` 这种末尾带斜杠的很常见 */
export function normalizeUri(uri: string): string {
  const s = String(uri ?? '').trim();
  let end = s.length;
  while (end > 0 && (s[end - 1] === '/' || s[end - 1] === '\\')) end -= 1;
  return s.slice(0, end);
}

/**
 * 从 tree uri 里取出它的 documentId。
 *
 * Android 的 tree uri 形如 `content://com.android.externalstorage.documents/tree/primary%3ADCIM`，
 * 而 `DocumentsContract.getTreeDocumentId()` 是原生方法，在 Node 里测不了。
 * 这里实现一份等价逻辑，既能在测试里钉住，也能在原生方法不可用时兜底。
 */
export function treeDocumentIdOf(treeUri: string): string {
  const uri = normalizeUri(treeUri);
  const at = uri.lastIndexOf('/tree/');
  if (at < 0) return '';
  return decodeURIComponent(uri.slice(at + '/tree/'.length));
}

/** 用 tree uri 与 documentId 拼出「某个文档」的 uri，等价于 DocumentsContract.buildDocumentUriUsingTree */
export function documentUriOf(treeUri: string, documentId: string): string {
  const base = normalizeUri(treeUri);
  const at = base.lastIndexOf('/tree/');
  const authority = at < 0 ? base : base.slice(0, at);
  return `${authority}/document/${encodeURIComponent(documentId)}`;
}

/** 用 tree uri 与父 documentId 拼出「子列表」的 uri，等价于 buildChildDocumentsUriUsingTree */
export function childrenUriOf(treeUri: string, parentDocumentId: string): string {
  const base = normalizeUri(treeUri);
  const at = base.lastIndexOf('/tree/');
  const authority = at < 0 ? base : base.slice(0, at);
  return `${authority}/tree/${encodeURIComponent(parentDocumentId)}/children`;
}

/** 把子路径切成分段，丢掉空段与 `.`，遇到 `..` 直接拒绝（不能越出用户授权的那棵树） */
export function splitSubPath(subPath: string): string[] {
  const parts = String(subPath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) throw new Error('目录浏览不能越出已授权的目录');
  return parts;
}

/** 目录名的展示裁剪：SAF 的 displayName 偶尔会带控制字符 */
export function cleanName(name: string): string {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
}

/**
 * 归一化系统给的一行。
 *
 * 导出成独立函数的原因和 `extractAndroidRow` 一样：时间与大小的单位、目录的判定，
 * 是这一层最容易静默出错的地方 —— 错误不会抛，只会让界面上每个目录都显示成 0 字节。
 */
export function normalizeDirRow(raw: {
  id?: string;
  name?: string;
  size?: number | string;
  mtime?: number | string;
  mimeType?: string;
  isDirectory?: boolean;
}): DirEntry | null {
  const id = String(raw.id ?? '').trim();
  const mimeType = raw.mimeType ? String(raw.mimeType) : undefined;
  // 目录判定优先用 MIME：SAF 对目录不给 size 也不给 lastModified，
  // 靠 size===0 判会把「真的空文件」误判成目录
  const isDirectory = raw.isDirectory ?? mimeType === 'vnd.android.document/directory';
  const name = cleanName(raw.name ?? '') || id.split('/').pop() || '(未命名)';

  const sizeNum = Number(raw.size);
  const timeNum = Number(raw.mtime);
  return {
    id,
    name,
    isDirectory,
    // 系统的 SIZE 列对目录可能是 null，Number(null) 是 0，正好
    size: isDirectory || !Number.isFinite(sizeNum) ? 0 : Math.max(0, sizeNum),
    mtime: Number.isFinite(timeNum) && timeNum > 0 ? timeNum : 0,
    mimeType,
  };
}

/** 目录在前，同类按名字。和 App 里其它列表保持同一套排序直觉 */
export function sortDirEntries(entries: readonly DirEntry[]): DirEntry[] {
  return [...entries].sort((a, b) =>
    a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name, 'zh') : a.isDirectory ? -1 : 1,
  );
}

/** 从一堆条目里挑出可直接上传的文件（目录要用户再点进去，不能当成文件传） */
export function pickUploadable(entries: readonly DirEntry[], exts?: readonly string[]): DirEntry[] {
  const allow = exts?.length ? new Set(exts.map((e) => e.toLowerCase().replace(/^\./, ''))) : null;
  return entries.filter((e) => {
    if (e.isDirectory) return false;
    if (!allow) return true;
    const dot = e.name.lastIndexOf('.');
    const ext = dot > 0 ? e.name.slice(dot + 1).toLowerCase() : '';
    return allow.has(ext);
  });
}

// ———————————————————————————— 桥接口 ————————————————————————————

export interface DirBridgeCapabilities {
  pick: boolean;
  /** 能列子目录（只能选文件、不能浏览的话为 false） */
  browse: boolean;
  /** 能持久化授权，重启后不用重选 */
  persist: boolean;
  note: string;
}

export interface DirectoryBridge {
  readonly platform: 'android' | 'ios' | 'unsupported';
  capabilities(): DirBridgeCapabilities;
  /** 让用户选一个目录。返回 null 表示用户取消（取消不是错误） */
  pickDirectory(): Promise<DirHandle | null>;
  /** 列子项。parentId 为空串表示列根 */
  list(handle: DirHandle, parentId: string): Promise<DirEntry[]>;
  readFile(handle: DirHandle, documentId: string, offset: number, length: number): Promise<Uint8Array>;
  statFile(handle: DirHandle, documentId: string): Promise<{ size: number; mtime: number } | null>;
  release(): void;
}

export function unsupportedDirBridge(note: string): DirectoryBridge {
  // 返回 `never` 是为了让 `return fail()` 直接满足各方法的返回类型 ——
  // 写成 `async () => { fail(); }` 会被推成 Promise<void>，与接口对不上
  const fail = (): never => {
    throw new Error(note);
  };
  return {
    platform: 'unsupported',
    capabilities: () => ({ pick: false, browse: false, persist: false, note }),
    async pickDirectory(): Promise<DirHandle | null> {
      return fail();
    },
    async list(): Promise<DirEntry[]> {
      return fail();
    },
    async readFile(): Promise<Uint8Array> {
      return fail();
    },
    statFile: async () => null,
    release: () => undefined,
  };
}

// ———————————————————————————— 反射调用的薄封装 ————————————————————————————

/** plus.android 暴露的 Java 类：能 new，也能取静态字段 */
type JavaClass = { new (...args: unknown[]): unknown };
/**
 * plus.android / plus.ios 暴露的静态字段。
 * 一律当 unknown 收 —— Java 的 int 常量在宿主里可能是 number，也可能是字符串，
 * 甚至可能整个字段不存在（不同 ROM 的 Intent 常量并不完全相同）。
 */
type JavaStatics = Record<string, unknown>;

interface PlusAndroid {
  runtimeMainActivity(): unknown;
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  /** `newObject(类, …构造参数)`。注意它本身是函数，不写 `new` */
  newObject(...args: unknown[]): unknown;
}

interface PlusIos {
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  implements(name: string, methods: Record<string, (...args: never[]) => unknown>): unknown;
  newObject(...args: unknown[]): unknown;
  deleteObject?(obj: unknown): void;
}

declare const plus:
  | undefined
  | {
      os: { name: string };
      android?: PlusAndroid;
      ios?: PlusIos;
    };

const runtimeOs = (): 'android' | 'ios' | 'none' => {
  if (typeof plus === 'undefined' || !plus) return 'none';
  const n = String(plus.os?.name ?? '').toLowerCase();
  if (n === 'android') return 'android';
  if (n === 'ios') return 'ios';
  return 'none';
};

// ———————————————————————————— Android：Storage Access Framework ————————————————————————————

/** SAF 查询用到的列名。写成常量是为了只有一处会拼错 */
const SAF = {
  docId: '_id',
  displayName: 'display_name',
  mimeType: 'mime_type',
  size: '_size',
  lastModified: 'last_modified',
  dir: 'vnd.android.document/directory',
};

/** 从一个「类对象」上取整型静态常量。取不到就返回兜底值，绝不让 undefined 流下去 */
export function intentFlagOf(statics: JavaStatics | undefined, name: string, fallback: number): number {
  const v = Number(statics?.[name]);
  return Number.isFinite(v) && v !== 0 ? v : fallback;
}

/**
 * 从一个「类对象」上取字符串静态常量。
 *
 * 与 flag 同理，而且后果更严重：`ACTION_OPEN_DOCUMENT_TREE` 取不到的话，
 * `new Intent(undefined)` 造出来的 Intent 没有 action，`startActivityForResult`
 * 会直接抛 ActivityNotFoundException —— 用户点「选择目录」时**什么都不发生**，
 * 或者只弹一句「没有应用可执行此操作」，让人以为是系统的问题。
 * 这个字面值从 API 21 起就没变过，兜底没有任何风险。
 */
export function intentActionOf(statics: JavaStatics | undefined, name: string, fallback: string): string {
  const v = statics?.[name];
  if (v === undefined || v === null) return fallback;
  return String(v) || fallback;
}

/** `ACTION_OPEN_DOCUMENT_TREE` 的字面值。API 21 至今未变 */
export const ACTION_OPEN_DOCUMENT_TREE = 'android.intent.action.OPEN_DOCUMENT_TREE';

/** 三个权限 flag 的字面值（Android 公开 API 里长期稳定） */
export const FLAG_GRANT_READ_URI_PERMISSION = 0x00000001;
export const FLAG_GRANT_WRITE_URI_PERMISSION = 0x00000002;
export const FLAG_GRANT_PERSISTABLE_URI_PERMISSION = 0x00000040;

function createAndroidDirBridge(): DirectoryBridge {
  const pa = (): PlusAndroid => {
    if (!plus?.android) throw new Error('Android 运行时不可用');
    return plus.android;
  };

  /** 懒加载的类引用。importClass 不便宜，列表滚动时每帧调用会明显卡 */
  let refs: {
    activity: unknown;
    Intent: JavaClass & JavaStatics;
    Uri: { parse(uri: string): unknown };
    DocumentsContract: {
      buildChildDocumentsUriUsingTree(tree: unknown, docId: string): unknown;
      buildDocumentUriUsingTree(tree: unknown, docId: string): unknown;
      getTreeDocumentId(tree: unknown): string;
    };
  } | null = null;

  function ensureRefs(): NonNullable<typeof refs> {
    if (refs) return refs;
    const a = pa();
    refs = {
      activity: a.runtimeMainActivity(),
      Intent: a.importClass('android.content.Intent') as JavaClass & JavaStatics,
      Uri: a.importClass('android.net.Uri') as { parse(uri: string): unknown },
      DocumentsContract: a.importClass('android.provider.DocumentsContract') as NonNullable<typeof refs>['DocumentsContract'],
    };
    return refs;
  }

  /** 打开系统的目录选择器。用户取消时 onActivityResult 的 resultCode 不是 RESULT_OK */
  function openTreePicker(): Promise<unknown | null> {
    const a = pa();
    const r = ensureRefs();
    return new Promise((resolve, reject) => {
      const intent = a.newObject(
        r.Intent,
        intentActionOf(r.Intent, 'ACTION_OPEN_DOCUMENT_TREE', ACTION_OPEN_DOCUMENT_TREE),
      ) as Record<string, unknown>;
      // 顺便要写入权限：将来要支持「把 NAS 上的文件拉回手机」时不用再改这里
      a.invoke(
        intent,
        'addFlags',
        intentFlagOf(r.Intent, 'FLAG_GRANT_READ_URI_PERMISSION', FLAG_GRANT_READ_URI_PERMISSION) |
          intentFlagOf(r.Intent, 'FLAG_GRANT_WRITE_URI_PERMISSION', FLAG_GRANT_WRITE_URI_PERMISSION) |
          intentFlagOf(r.Intent, 'FLAG_GRANT_PERSISTABLE_URI_PERMISSION', FLAG_GRANT_PERSISTABLE_URI_PERMISSION),
      );

      const activity = r.activity as Record<string, unknown> & {
        onActivityResult?: unknown;
        startActivityForResult(intent: unknown, code: number): void;
      };
      const REQUEST = 0x4e41; // 'NA'，随便取一个不与宿主页面冲突的值

      // HTML5+ 里拿 startActivityForResult 结果的唯一方式是替换主 Activity 的这个回调
      activity.onActivityResult = (requestCode: number, resultCode: number, data: unknown): void => {
        if (requestCode !== REQUEST) return;
        activity.onActivityResult = undefined;
        const RESULT_OK = -1;
        if (resultCode !== RESULT_OK || !data) {
          // 用户按了返回。这不是错误，交给调用方显示「已取消」
          resolve(null);
          return;
        }
        try {
          const uri = a.invoke(data, 'getData');
          if (!uri) {
            resolve(null);
            return;
          }
          // 授权默认只活到进程结束，取持久化权限后重启仍可用
          try {
            a.invoke(
              a.invoke(activity, 'getContentResolver'),
              'takePersistableUriPermission',
              uri,
              intentFlagOf(r.Intent, 'FLAG_GRANT_READ_URI_PERMISSION', FLAG_GRANT_READ_URI_PERMISSION),
            );
          } catch {
            // 个别 ROM 不支持持久化，退化成「本次会话有效」，不该因此让整个选择失败
          }
          resolve(uri);
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      };

      try {
        activity.startActivityForResult(intent, REQUEST);
      } catch (e) {
        activity.onActivityResult = undefined;
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** 一行的 Cursor 读取。列可能不存在（不同 ROM 的 SAF 实现有差异），所以全部走容错取法 */
  function readRow(cursor: unknown, row: number): DirEntry | null {
    const a = pa();
    const getString = (col: string): string | undefined => {
      try {
        return a.invoke(cursor, 'getString', a.invoke(cursor, 'getColumnIndex', col)) as string | undefined;
      } catch {
        return undefined;
      }
    };
    const getLong = (col: string): number | undefined => {
      try {
        const v = a.invoke(cursor, 'getLong', a.invoke(cursor, 'getColumnIndex', col));
        return typeof v === 'number' ? v : undefined;
      } catch {
        return undefined;
      }
    };
    try {
      a.invoke(cursor, 'moveToPosition', row);
    } catch {
      return null;
    }
    return normalizeDirRow({
      id: getString(SAF.docId),
      name: getString(SAF.displayName),
      mimeType: getString(SAF.mimeType),
      size: getLong(SAF.size),
      // SAF 的 last_modified 是**毫秒**（与 MediaStore 的秒不同，这里踩过）
      mtime: getLong(SAF.lastModified),
    });
  }

  function queryChildren(treeUri: unknown, parentId: string): DirEntry[] {
    const a = pa();
    const r = ensureRefs();
    const uri = r.DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId);
    const resolver = a.invoke(r.activity, 'getContentResolver');
    const projection = [SAF.docId, SAF.displayName, SAF.mimeType, SAF.size, SAF.lastModified];
    const cursor = a.invoke(resolver, 'query', uri, projection, null, null, null) as {
      getCount(): number;
      close(): void;
    } | null;
    if (!cursor) return [];
    const out: DirEntry[] = [];
    try {
      const n = Number(cursor.getCount());
      for (let i = 0; i < n; i += 1) {
        const row = readRow(cursor, i);
        if (row) out.push(row);
      }
    } finally {
      // Cursor 不关会稳定泄漏，几十次浏览后 Activity 就会 OOM
      try {
        cursor.close();
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  return {
    platform: 'android',
    capabilities: () => ({
      pick: true,
      browse: true,
      persist: true,
      note: '通过系统「选择目录」授权。Android 11 起会提示「仅允许访问所选目录」，这是预期行为。',
    }),

    async pickDirectory(): Promise<DirHandle | null> {
      const uri = await openTreePicker();
      if (!uri) return null;
      const treeUri = normalizeUri(String(pa().invoke(uri, 'toString')));
      let docId = '';
      try {
        docId = ensureRefs().DocumentsContract.getTreeDocumentId(uri);
      } catch {
        docId = treeDocumentIdOf(treeUri);
      }
      // 名字取根 documentId 的末段：`primary:DCIM` → `DCIM`
      const leaf = docId.split(':').pop() || docId;
      return { id: treeUri, name: cleanName(leaf) || '已选目录', platform: 'android', persisted: true };
    },

    async list(handle: DirHandle, parentId: string): Promise<DirEntry[]> {
      const selected = pa().invoke(ensureRefs().Uri, 'parse', handle.id);
      const root = parentId || ensureRefs().DocumentsContract.getTreeDocumentId(selected) || treeDocumentIdOf(handle.id);
      return sortDirEntries(queryChildren(selected, root));
    },

    async readFile(handle: DirHandle, documentId: string, offset: number, length: number): Promise<Uint8Array> {
      const a = pa();
      const r = ensureRefs();
      const selected = a.invoke(r.Uri, 'parse', handle.id);
      const uri = r.DocumentsContract.buildDocumentUriUsingTree(selected, documentId);
      const stream = a.invoke(a.invoke(r.activity, 'getContentResolver'), 'openInputStream', uri) as {
        read(buf: unknown, off: number, len: number): number;
        skip(n: number): number;
        close(): void;
      } | null;
      if (!stream) throw new Error('无法打开该文件（可能已被移除或被系统收回了授权）');

      try {
        // 顺序读的流只能靠 skip 前进。skip 可能少跳，循环补齐
        let skipped = 0;
        while (skipped < offset) {
          const n = Number(stream.skip(offset - skipped));
          if (!n || n < 0) break;
          skipped += n;
        }
        if (skipped !== offset) throw new Error(`无法定位到偏移 ${offset}`);

        const buf = javaByteArray(a, length);
        let read = 0;
        while (read < length) {
          const n = Number(stream.read(buf, read, length - read));
          if (!n || n < 0) break;
          read += n;
        }
        if (read !== length) throw new Error(`读取不足：期望 ${length} 字节，实得 ${read}`);
        return javaBytesToUint8(a, buf, length);
      } finally {
        try {
          stream.close();
        } catch {
          /* ignore */
        }
      }
    },

    /**
     * 查单个 document 的大小与修改时间。
     *
     * 这个方法是**必须实现的**，不能像早先那样直接返回 null。
     * 上传内核在开传之前会调一次 `stat` 确认源还在，而 `null` 的含义被
     * 内核解读为「源已消失」—— 于是每个从 SAF 目录选的文件都会在开传那一刻
     * 被判成「源文件已不存在」，明明文件就在那里。调用方没有别的途径补上
     * 这个信息，所以这里必须真的去查。
     */
    async statFile(handle: DirHandle, documentId: string): Promise<{ size: number; mtime: number } | null> {
      const a = pa();
      const r = ensureRefs();
      const selected = a.invoke(r.Uri, 'parse', handle.id);
      const uri = r.DocumentsContract.buildDocumentUriUsingTree(selected, documentId);
      const resolver = a.invoke(r.activity, 'getContentResolver');
      const cursor = a.invoke(resolver, 'query', uri, [SAF.size, SAF.lastModified], null, null, null) as {
        moveToFirst(): boolean;
        close(): void;
      } | null;
      if (!cursor) return null;
      try {
        if (!Number(a.invoke(cursor, 'moveToFirst'))) return null;
        const row = readRow(cursor, 0);
        if (!row) return null;
        return { size: row.size, mtime: row.mtime || Date.now() };
      } catch {
        return null;
      } finally {
        try {
          cursor.close();
        } catch {
          /* ignore */
        }
      }
    },

    release(): void {
      refs = null;
    },
  };
}

// ———————————————————————————— iOS：UIDocumentPickerViewController ————————————————————————————

function createIosDirBridge(): DirectoryBridge {
  const pi = (): PlusIos => {
    if (!plus?.ios) throw new Error('iOS 运行时不可用');
    return plus.ios;
  };

  /** 每个已授权目录保留一份 security-scoped 状态，读文件时要重新 start 一次 */
  const scoped = new Set<string>();

  return {
    platform: 'ios',
    capabilities: () => ({
      pick: true,
      browse: true,
      persist: true,
      note: '通过「文件」App 选择目录。选中的是整个文件夹，其下所有内容都可读。',
    }),

    pickDirectory(): Promise<DirHandle | null> {
      const i = pi();
      return new Promise((resolve, reject) => {
        try {
          const UIDocumentPicker = i.importClass('UIDocumentPickerViewController') as {
            alloc(): unknown;
          } & Record<string, unknown>;
          const UTTypes = i.importClass('UTType');

          const folderType = i.invoke(UTTypes, 'typeWithIdentifier', 'public.folder');
          const picker = i.invoke(
            i.invoke(UIDocumentPicker, 'alloc'),
            'initForOpeningContentTypes',
            i.invoke(i.importClass('NSArray'), 'arrayWithObject', folderType),
          ) as Record<string, unknown>;

          // 必须持有 delegate 的引用：Objective-C 的 delegate 是 weak，
          // 局部变量一被回收就会在用户点选时崩
          const delegate = i.implements('UIDocumentPickerDelegate', {
            documentPickerDidPickDocumentsAtURLs: (_picker: unknown, urls: unknown) => {
              const first = i.invoke(urls, 'firstObject');
              if (!first) {
                resolve(null);
                return;
              }
              const url = String(i.invoke(first, 'absoluteString'));
              const name = String(i.invoke(i.invoke(first, 'lastPathComponent'), 'description'));
              scoped.add(url);
              resolve({ id: url, name: cleanName(name) || '已选目录', platform: 'ios', persisted: true });
            },
            documentPickerWasCancelled: () => resolve(null),
          });
          i.invoke(picker, 'setDelegate', delegate);

          const root = i.invoke(i.importClass('UIApplication'), 'sharedApplication');
          const top = i.invoke(root, 'keyWindow');
          const vc = i.invoke(top, 'rootViewController');
          i.invoke(vc, 'presentViewController', picker, true, null);
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },

    async list(handle: DirHandle, parentId: string): Promise<DirEntry[]> {
      const i = pi();
      const fs = i.importClass('NSFileManager');
      const manager = i.invoke(fs, 'defaultManager');
      const url = i.invoke(i.importClass('NSURL'), 'URLWithString', handle.id);
      const base = String(i.invoke(url, 'path'));
      const segments = splitSubPath(parentId);
      const dir = [base, ...segments].join('/');

      const names = i.invoke(manager, 'contentsOfDirectoryAtPath', dir, null) as {
        count(): number;
        objectAtIndex(idx: number): unknown;
      };
      const n = Number(i.invoke(names, 'count'));
      const out: DirEntry[] = [];
      for (let k = 0; k < n; k += 1) {
        const name = String(i.invoke(names, 'objectAtIndex', k));
        const full = `${dir}/${name}`;
        const attrs = i.invoke(manager, 'attributesOfItemAtPath', full, null);
        const type = String(i.invoke(attrs, 'objectForKey', 'NSFileType'));
        const isDir = type === 'NSFileTypeDirectory';
        const sizeRaw = i.invoke(attrs, 'objectForKey', 'NSFileSize');
        const dateRaw = i.invoke(attrs, 'objectForKey', 'NSFileModificationDate');
        const row = normalizeDirRow({
          id: [...segments, name].join('/'),
          name,
          isDirectory: isDir,
          size: Number(i.invoke(sizeRaw, 'longLongValue')),
          // NSDate 是秒，要乘 1000 —— 与 Android 侧的毫秒对齐
          mtime: Number(i.invoke(dateRaw, 'timeIntervalSince1970')) * 1000,
        });
        if (row) out.push(row);
      }
      return sortDirEntries(out);
    },

    async readFile(handle: DirHandle, documentId: string, offset: number, length: number): Promise<Uint8Array> {
      const i = pi();
      const fs = i.importClass('NSFileManager');
      const manager = i.invoke(fs, 'defaultManager');
      const urlCls = i.importClass('NSURL');
      const url = i.invoke(urlCls, 'URLWithString', handle.id);
      const base = String(i.invoke(url, 'path'));
      const full = [base, ...splitSubPath(documentId)].join('/');

      // 沙盒外（iCloud / 「文件」App）的文件必须先 start 安全作用域，否则读出来是空
      const scopedUrl = i.invoke(urlCls, 'fileURLWithPath', full);
      try {
        i.invoke(scopedUrl, 'startAccessingSecurityScopedResource');
      } catch {
        /* 沙盒内文件不需要，忽略 */
      }

      const handleObj = i.invoke(manager, 'fileHandleForReadingAtPath', full);
      if (!handleObj) throw new Error('无法打开该文件（可能已被移除）');
      try {
        i.invoke(handleObj, 'seekToFileOffset', offset);
        const data = i.invoke(handleObj, 'readDataOfLength', length) as {
          length(): number;
        };
        const got = Number(i.invoke(data, 'length'));
        if (got !== length) throw new Error(`读取不足：期望 ${length} 字节，实得 ${got}`);
        return iosDataToUint8(i, data, length);
      } finally {
        try {
          i.invoke(handleObj, 'closeFile');
          i.invoke(scopedUrl, 'stopAccessingSecurityScopedResource');
        } catch {
          /* ignore */
        }
      }
    },

    async statFile(handle: DirHandle, documentId: string): Promise<{ size: number; mtime: number } | null> {
      const i = pi();
      const manager = i.invoke(i.importClass('NSFileManager'), 'defaultManager');
      const base = String(i.invoke(i.invoke(i.importClass('NSURL'), 'URLWithString', handle.id), 'path'));
      const full = [base, ...splitSubPath(documentId)].join('/');
      const attrs = i.invoke(manager, 'attributesOfItemAtPath', full, null);
      if (!attrs) return null;
      const size = Number(i.invoke(i.invoke(attrs, 'objectForKey', 'NSFileSize'), 'longLongValue'));
      const date = i.invoke(attrs, 'objectForKey', 'NSFileModificationDate');
      return { size, mtime: Number(i.invoke(date, 'timeIntervalSince1970')) * 1000 };
    },

    release(): void {
      scoped.clear();
    },
  };
}

/** 选一个可用的桥。都不是则返回一个「明确说自己不可用」的桥 */
export function selectDirectoryBridge(): DirectoryBridge {
  const os = runtimeOs();
  if (os === 'android') return createAndroidDirBridge();
  if (os === 'ios') return createIosDirBridge();
  return unsupportedDirBridge(
    '浏览任意目录需要 SAF（Android）或「文件」App（iOS）的系统授权，网页版没有这个能力。',
  );
}

// ———————————————————————————— 接进传输内核 ————————————————————————————

/**
 * 把「已授权目录 + 选中条目」包成一个 SourceAdapter。
 *
 * 有了它，上传内核（分片、断点续传、秒传、并发重试）**一行都不用改** ——
 * 内核只认 `readRange`/`stat` 这两个方法，不管字节是从 blob、沙盒文件、
 * MediaStore 还是 SAF 来的。这也是当初把内核写成依赖注入的直接回报。
 */
export function createDirectorySource(
  bridge: DirectoryBridge,
  handle: DirHandle,
  files: readonly { file: SourceFile; documentId: string }[],
): SourceAdapter {
  const byKey = new Map(files.map((f) => [f.file.key, { documentId: f.documentId, size: f.file.size, mtime: f.file.mtime }]));
  return {
    name: `dir:${bridge.platform}`,
    async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      const entry = byKey.get(file.key);
      if (!entry) throw new Error(`这个来源里没有 ${file.name}`);
      return bridge.readFile(handle, entry.documentId, range.start, range.length);
    },
    async stat(file: SourceFile): Promise<{ size: number; mtime: number } | null> {
      const entry = byKey.get(file.key);
      if (!entry) return null;
      const fresh = await bridge.statFile(handle, entry.documentId).catch(() => null);
      // 系统查不到大小的情况是真实存在的：云盘类 provider（Google Drive、
      // 各家网盘）对未下载的文件不给 `_size`。这时退回**入队时从目录列表
      // 读到的值**，而不是返回 null。
      //
      // 差别很关键：null 会被内核翻译成「源文件已不存在」并中止上传，
      // 而文件明明就在那里 —— 用户拿到的是一句把人带偏的结论。
      if (fresh && fresh.size > 0) return fresh;
      if (entry.size > 0) return { size: entry.size, mtime: entry.mtime || file.mtime };
      return fresh;
    },
  };
}
