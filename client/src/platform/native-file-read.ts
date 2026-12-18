import type { ByteRange } from '../core/source';
import { createYielder } from '../shared/yield';

/**
 * 原生反射直读本地文件 —— 「WebView 读不动」时的兜底路径。
 *
 * ## 为什么需要它
 *
 * App 端读沙盒里一个文件的字节，常规做法是：
 *   `plus.io.resolveLocalFileSystemURL` → `entry.file()` → `file.slice()` → `FileReader`
 *
 * 这条路在多数设备上没问题，但它有一个致命的失败模式：
 * plus 的 `File` 是**原生实现的伪 Blob**，某些 ROM 上 WebView 的 `FileReader`
 * 对它既不触发 `onload` 也不触发 `onerror`。读操作于是永久挂在那里，
 * 界面上表现为「进度 0%、不报错、不失败」——用户看到的正是「传输没反应」。
 *
 * 超时能把它变成一条错误（见 shared/timeout.ts），但错误本身不解决问题：
 * 用户重试一次还是挂。所以还需要一条**绕开 FileReader 的读法**。
 *
 * Java 的 `FileInputStream` / Objective-C 的 `NSFileHandle` 都是同步 API，
 * 由 plus 反射调用时不存在「回调不触发」这个类别的问题，因此适合兜底。
 *
 * ## 为什么单独一个文件
 *
 * 这里的代码**只能在真机上验证**，Node 里一行都跑不了（plus.android 不存在）。
 * 把它隔离出来，真机出问题时排查范围就是这一个文件里的几个反射调用，
 * 而不是「整个读取链路」。这与 native-media / native-dir 的做法一致。
 */

interface PlusAndroidLike {
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  newObject(...args: unknown[]): unknown;
}

interface PlusIosLike {
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
}

declare const plus:
  | undefined
  | {
      os?: { name?: string };
      android?: PlusAndroidLike;
      ios?: PlusIosLike;
    };

export type NativePlatform = 'android' | 'ios' | 'none';

export function nativePlatform(): NativePlatform {
  if (typeof plus === 'undefined' || !plus) return 'none';
  const n = String(plus.os?.name ?? '').toLowerCase();
  if (n === 'android') return 'android';
  if (n === 'ios') return 'ios';
  return 'none';
}

/**
 * `file:///storage/emulated/0/a.jpg` → `/storage/emulated/0/a.jpg`
 *
 * 原生文件 API 只认裸路径。`toLocalURL()` 给的地址还会对中文、空格做
 * percent-encode，所以必须解码 —— 但解码要容错：路径里真的含 `%`
 * 时 `decodeURIComponent` 会抛，这时保持原样比整条读失败要好。
 */
export function toNativePath(input: string): string {
  const s = String(input ?? '').trim();
  if (!/^file:\/\//i.test(s)) return s;
  let rest = s.replace(/^file:\/\//i, '');
  // `file://localhost/a/b` 的主机段要丢掉，`file:///a/b` 剥掉 scheme 后本来就以 / 开头
  if (!rest.startsWith('/')) {
    const slash = rest.indexOf('/');
    rest = slash >= 0 ? rest.slice(slash) : `/${rest}`;
  }
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

/**
 * `byte` 的 Class 对象（也就是 `Byte.TYPE`）。
 *
 * 三条路线，从最便宜到最可靠：
 *  ① `importClass('java.lang.Byte').TYPE` —— 静态字段属性访问，正常路径
 *  ② `invoke(Byte, 'TYPE')` —— 个别运行时把 importClass 的返回值做成不可枚举代理
 *  ③ 从一个**真实存在的** `byte[]` 上反推：`"x".getBytes().getClass().getComponentType()`
 *
 * 第三条为什么要留着：①②都建立在「能在类对象上取到静态字段」这个前提上，
 * 而这个前提一旦不成立，`newInstance(undefined, n)` **不会抛错** —— 它会给出一个
 * 长度看着对、但内容读不出来的数组，症状是「读回来的字节全是 0」，一声不响。
 * ③ 完全不依赖那个前提：它先问一个真实对象要 `byte[]`，再问这个 `byte[]` 要组件类型。
 * 一旦①②失效，这是唯一还能自救的路。
 */
function byteComponentType(a: PlusAndroidLike): unknown {
  let Byte: Record<string, unknown> | null = null;
  try {
    Byte = a.importClass('java.lang.Byte') as Record<string, unknown> | null;
  } catch {
    Byte = null;
  }
  if (Byte) {
    const direct = Byte.TYPE;
    if (direct !== undefined && direct !== null) return direct;
    try {
      const viaInvoke = a.invoke(Byte, 'TYPE');
      if (viaInvoke !== undefined && viaInvoke !== null) return viaInvoke;
    } catch {
      /* 试下一条 */
    }
  }
  try {
    const probe = newJavaObject(a, 'java.lang.String', 'x');
    const bytes = a.invoke(probe, 'getBytes');
    const component = a.invoke(a.invoke(bytes, 'getClass'), 'getComponentType');
    if (component !== undefined && component !== null) return component;
  } catch {
    /* 三条都不行，交给调用方去炸 */
  }
  return undefined;
}

/**
 * `java.lang.reflect.Array.newInstance(Class, int)`。
 *
 * 静态方法在 plus.android 里同样有「importClass 之后直接当属性调」与
 * `invoke(类, 方法名, …)` 两种写法，不同宿主支持哪一种并不一致 ——
 * 与下面 base64 那条路线是同一个道理，两种都试。
 */
function newJavaArray(a: PlusAndroidLike, component: unknown, length: number): unknown {
  const arrayCls = a.importClass('java.lang.reflect.Array') as Record<string, unknown> & {
    newInstance?: (c: unknown, n: number) => unknown;
  };
  try {
    const fn = arrayCls?.newInstance;
    if (typeof fn === 'function') {
      const out = fn.call(arrayCls, component, length);
      if (out !== undefined && out !== null) return out;
    }
  } catch {
    /* 试下一条 */
  }
  return a.invoke(arrayCls, 'newInstance', component, length);
}

/**
 * 造一个 Java `byte[]`。
 *
 * 导出给 native-media / native-dir 复用：三个文件都要造 byte[]，
 * 同一个坑没必要踩三遍（原来那两处写的就是 `invoke(Byte, 'TYPE')` 版本，
 * 而 invoke 是**调方法**的，拿它取静态字段只会拿到 undefined）。
 */
export function javaByteArray(a: PlusAndroidLike, length: number): unknown {
  return newJavaArray(a, byteComponentType(a), length);
}

/** `newObject` 既接受类名字符串也接受 importClass 的结果，两种都试一遍 */
function newJavaObject(a: PlusAndroidLike, className: string, ...args: unknown[]): unknown {
  try {
    return a.newObject(className, ...args);
  } catch {
    return a.newObject(a.importClass(className), ...args);
  }
}

// ———————————————————————————— 原生字节回传 ————————————————————————————

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 字符码 → 6 bit 值。查表比 indexOf 快一个量级，而这里要被调用几百万次 */
const B64_VALUE = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i += 1) t[B64_ALPHABET.charCodeAt(i)] = i;
  return t;
})();

/**
 * base64 → 字节。纯函数，不依赖 `atob` / `Buffer`：
 * 前者在 App 的 WebView 里有没有要看运行时，后者在真机上根本不存在。
 * 忽略空白与 `=`（Android 的 NO_WRAP 不折行，但别处可能加换行）。
 */
export function base64ToBytes(input: string): Uint8Array {
  const s = String(input ?? '');
  let keep = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 128 && B64_VALUE[c] >= 0) keep += 1;
  }
  const out = new Uint8Array(Math.floor((keep * 6) / 8));
  let acc = 0;
  let bits = 0;
  let k = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 128) continue;
    const v = B64_VALUE[c];
    if (v < 0) continue;
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[k] = (acc >> bits) & 0xff;
      k += 1;
    }
  }
  return k === out.length ? out : out.slice(0, k);
}

/**
 * 路线一：`android.util.Base64.encodeToString(buf, NO_WRAP)`。
 *
 * 静态方法在 plus.android 里有两种写法 —— 「importClass 之后直接当属性调」
 * 与 `invoke(类, 方法名, …)`，不同宿主支持哪一种并不一致，所以两种都试一遍。
 * 都拿不到就交给路线二。
 *
 * 所有快路线共用一条把关规则：**解出来的长度必须等于请求长度**，
 * 不符就当这条路走不通 —— 宁可退回慢路径，也绝不交出可能错位的字节。
 */
function viaAndroidBase64(a: PlusAndroidLike, buf: unknown, length: number): Uint8Array | null {
  let B64: Record<string, unknown> | null = null;
  let text = '';
  try {
    B64 = a.importClass('android.util.Base64') as Record<string, unknown> | null;
    if (!B64) return null;
    // plus.android 里静态方法有两种写法：`invoke(类, 方法名, …)` 与
    // 「importClass 之后直接当属性调」。不同宿主支持哪一种并不一致，
    // 所以两种都试 —— 反正失败会落到下一条路线，代价只是多一次调用。
    const fn = B64.encodeToString as ((b: unknown, flags: number) => unknown) | undefined;
    text = typeof fn === 'function' ? String(fn.call(B64, buf, 2)) : '';
  } catch {
    text = '';
  }
  if (!text) {
    try {
      text = String(a.invoke(B64 as unknown, 'encodeToString', buf, 2));
    } catch {
      text = '';
    }
  }
  if (!text) return null;
  const bytes = base64ToBytes(text);
  return bytes.length === length ? bytes : null;
}

/**
 * 路线二：`new String(buf, "ISO-8859-1")`。
 *
 * 只用到**构造器**，而构造器是 plus.android 里最稳的一类调用（同一个宿主里
 * `new Intent(...)` 已经在用了）。ISO-8859-1 把 0–255 一对一映射到字符码，
 * 所以拿回来直接 `charCodeAt` 就是字节值，不需要解码表。
 *
 * 个别宿主在跨语言传字符串时走 UTF-8，高位字节会膨胀成两个字符 ——
 * 长度校验会立刻发现并退回慢路径。宁可慢，也不能把错位的字节送去算哈希。
 */
function viaLatin1String(a: PlusAndroidLike, buf: unknown, length: number): Uint8Array | null {
  try {
    const text = String(a.newObject('java.lang.String', buf, 'ISO-8859-1'));
    if (text.length !== length) return null;
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  } catch {
    return null;
  }
}

/**
 * Java `byte[]` → Uint8Array。**这是整个原生读取链路里最贵、也最容易写错的一环。**
 *
 * 直觉写法是按索引逐字节取（`buf[i]`），但 plus.android 交出来的是宿主代理对象，
 * **每一次下标访问都是一次 JS↔Java 桥调用**。于是成本是 O(字节数) 次桥调用：
 * 算一次快指纹（首尾各 64 KB）要 13 万次，4 MB 分片要 419 万次。
 *
 * 更致命的是这段循环是**同步**的。JS 线程被占满时所有定时器都轮不到执行 ——
 * 所以 shared/timeout.ts 那套超时围栏在这里一次都触发不了。用户的观感就是
 * 「进度 0%、不报错、不失败、不重试，连点取消都没反应」，而日志里一行都没有。
 *
 * 所以正常路径改成**一次桥调用搬回整块**（体积膨胀 1/3 左右），
 * 桥调用次数从 419 万降到 1。两条快速路线都失败时才退回逐字节读法 ——
 * 慢，但至少是对的，不该为了快在异常路径上给出错的数据。
 */
export function javaBytesToUint8(a: PlusAndroidLike, buf: unknown, length: number): Uint8Array {
  if (length <= 0) return new Uint8Array(0);
  const bulk = viaAndroidBase64(a, buf, length) ?? viaLatin1String(a, buf, length);
  return bulk ?? copyJavaBytesSlow(buf, length);
}

/** 兜底：逐字节过桥。只有在一桥搬回那条路不可用时才会走到 */
function copyJavaBytesSlow(buf: unknown, length: number): Uint8Array {
  const view = buf as { [index: number]: number };
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = Number(view[i]) & 0xff;
  return out;
}

/** 相册备份允许异步过桥。批量转换失效时，避免对宿主代理连续做几万次同步访问。 */
export async function javaBytesToUint8Async(a: PlusAndroidLike, buf: unknown, length: number): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0);
  const bulk = viaAndroidBase64(a, buf, length) ?? viaLatin1String(a, buf, length);
  if (bulk) return bulk;
  const view = buf as { [index: number]: number };
  const out = new Uint8Array(length);
  const yielder = createYielder(12);
  for (let i = 0; i < length; i += 1) {
    if (i % 128 === 0) await yielder.maybeYield();
    const value = view[i];
    if (!Number.isFinite(value)) throw new Error(`相册字节读取失败，位置 ${i}`);
    out[i] = value & 0xff;
  }
  return out;
}

type ByteDecoder<T> = (a: PlusAndroidLike, buf: unknown, length: number) => T;

// ———————————————————— 「Java 侧分配」的两条读法 ————————————————————

/**
 * 一段字节是不是「长度对、内容却没有」。
 *
 * 这是整条原生读取链路上**唯一一种不报错的失败**：长度校验、哈希、分片、
 * 合并全能通过，最后 NAS 上落一个大小正确、内容全是 0x00 的文件，
 * 而界面从头到尾说的是「上传成功」。真机上已经出过一次，代价是用户以为
 * 自己的资料备份好了。
 *
 * 判据取「前 16 字节全 0」而不是「整块全 0」：真实媒体文件无论什么格式，
 * 开头必然有结构（JPEG 的 FF D8 FF、PNG 的 89 50 4E 47、MP4 的 ftyp…），
 * 一个字节都不带 0 开头是不可能的。反过来，只看前 16 字节也够抓住症状，
 * 不会因为「末尾恰好有一段 0」而误伤。
 */
export function looksLikeZeroFill(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const n = Math.min(bytes.length, 16);
  for (let i = 0; i < n; i += 1) if (bytes[i] !== 0) return false;
  return true;
}

/**
 * 路线一：**让 Java 自己分配内存**，我们只负责读回来。
 *
 * ## 为什么必须有这一条
 *
 * 下面那条 `readStreamRange` 的形状是「JS 先造一个数组，递进去让 Java 往里写」。
 * 这个形状在 plus.android 上有一个致命前提：跨语言传数组参数时**不能是复制语义**。
 * 一旦宿主把它复制成一份临时数组，Java 就把数据写进了那份马上被丢弃的副本 ——
 * `read()` 的**返回值是真的**（所以「读短了」那条自检不会响），我们手里那块内存
 * 却一个字节都没变，于是全长度的 0x00 一路通过所有校验。
 *
 * 真机实测的现象就是这样：读 130271 字节，拿到 130271 个 0；客户端算出的
 * sha256 等于「全零的哈希」；服务端回算一致，于是校验**通过**、文件落盘损坏。
 *
 * `ByteBuffer.allocate()` 由 Java 分配、`array()` 由 Java 交回，全程没有「让
 * Java 往调用方的对象里写」这一步，因此不受上面那条语义的影响。
 *
 * ## 为什么同时用 FileChannel 而不是 InputStream
 *
 * `FileChannel.position(long)` 一次到位，不用像 `skip()` 那样循环补齐（skip 允许少跳，
 * 而「跳少了」会让后续读出的字节整体错位 —— 长度仍然对，内容却是别的片段）。
 * 顺带也拿到了 `read(ByteBuffer)` 这个「写进 Java 自己的对象」的方法。
 */
export function readChannelRange(
  a: PlusAndroidLike,
  channel: unknown,
  offset: number,
  length: number,
): Uint8Array | null {
  return decodeChannelRange(a, channel, offset, length, javaBytesToUint8);
}

// Android 8+ 可直接把 ByteBuffer 编成 ASCII。避免先将 byte[] 序列化到 JS，
// 再把 13 万个数字传回 Java 做 Base64。旧系统或桥不支持时保留原有回读路径。
const codecs = new WeakMap<PlusAndroidLike, { encoder: unknown; ascii: unknown } | null>();
function channelBase64(a: PlusAndroidLike, buf: unknown, length: number): Uint8Array | null {
  try {
    if (!codecs.has(a)) {
      const encoder = a.invoke('java.util.Base64', 'getEncoder');
      const ascii = a.invoke('java.nio.charset.Charset', 'forName', 'US-ASCII');
      codecs.set(a, encoder && ascii ? { encoder, ascii } : null);
    }
    const codec = codecs.get(a);
    if (!codec) return null;
    a.invoke(buf, 'flip');
    const encoded = a.invoke(codec.encoder, 'encode', buf);
    const chars = a.invoke(codec.ascii, 'decode', encoded);
    const text = a.invoke(chars, 'toString');
    if (typeof text === 'string' && text.length === 4 * Math.ceil(length / 3)) {
      const bytes = base64ToBytes(text);
      if (bytes.length === length) return bytes;
    }
  } catch { /* 旧系统、桥未实现此重载等，都回退到 byte[]。 */ }
  codecs.set(a, null);
  return null;
}

export function decodeChannelRange<T>(
  a: PlusAndroidLike, channel: unknown, offset: number, length: number, decode: ByteDecoder<T>,
): T | null {
  if (length <= 0) return decode(a, null, 0);
  try {
    if (offset > 0) a.invoke(channel, 'position', offset);

    const buf = allocateByteBuffer(a, length);
    if (!buf) return null;

    let read = 0;
    while (read < length) {
      const n = Number(a.invoke(channel, 'read', buf));
      if (!n || n < 0) break;
      read += n;
    }
    if (read !== length) return null;

    if (decode === javaBytesToUint8Async && length >= 4096) {
      const bytes = channelBase64(a, buf, length);
      if (bytes) return Promise.resolve(bytes) as T;
    }
    return decode(a, a.invoke(buf, 'array'), length);
  } catch {
    return null;
  }
}

/**
 * `ByteBuffer.allocate(int)` 是静态方法，所以两条路都试：
 * importClass 之后当属性调、以及 `invoke(类, 方法名, …)`。
 * 与 base64 / Array.newInstance 那两处保持同一套写法，不另立规矩。
 */
function allocateByteBuffer(a: PlusAndroidLike, length: number): unknown {
  let cls: Record<string, unknown> | null = null;
  try {
    cls = a.importClass('java.nio.ByteBuffer') as Record<string, unknown> | null;
  } catch {
    cls = null;
  }
  const fn = cls?.allocate as ((n: number) => unknown) | undefined;
  if (typeof fn === 'function') {
    try {
      const out = fn.call(cls, length);
      if (out !== undefined && out !== null) return out;
    } catch {
      /* 试下一条 */
    }
  }
  try {
    return a.invoke(cls ?? 'java.nio.ByteBuffer', 'allocate', length);
  } catch {
    return null;
  }
}

/**
 * 路线二：JS 侧造数组、交给 Java 填 —— 兜底用。
 *
 * 保留它是因为路线一依赖 `openFileDescriptor` + `getChannel()` 这条更长的对象链，
 * 个别宿主可能哪一环取不到。两条都在、且都做长度校验，才符合「不报错的失败
 * 必须留两条以上」这条规矩。**但首选永远是路线一。**
 */
export function readStreamRange(
  a: PlusAndroidLike,
  stream: unknown,
  offset: number,
  length: number,
): Uint8Array | null {
  return decodeStreamRange(a, stream, offset, length, javaBytesToUint8);
}

export function decodeStreamRange<T>(
  a: PlusAndroidLike, stream: unknown, offset: number, length: number, decode: ByteDecoder<T>,
): T | null {
  if (length <= 0) return decode(a, null, 0);
  try {
    if (offset > 0) {
      let left = offset;
      while (left > 0) {
        const skipped = Number(a.invoke(stream, 'skip', left));
        if (!skipped || skipped <= 0) break;
        left -= skipped;
      }
      if (left > 0) return null; // 跳不到位就别读了 —— 读出来的是错位的字节，而长度会是对的
    }

    const buf = javaByteArray(a, length);
    let read = 0;
    while (read < length) {
      const n = Number(a.invoke(stream, 'read', buf, read, length - read));
      if (!n || n < 0) break;
      read += n;
    }
    if (read !== length) return null;

    return decode(a, buf, length);
  } catch {
    return null;
  }
}

/**
 * iOS：`NSData` → Uint8Array。
 *
 * 同样的坑：`data.bytes` 是裸指针，plus.ios 把它包成可按索引取值的宿主对象，
 * 取一个字节过一次桥。[data base64EncodedStringWithOptions:0] 则是一次调用，
 * 与 Android 侧保持同一套策略。
 */
export function iosDataToUint8(i: PlusIosLike, data: unknown, length: number): Uint8Array {
  if (length <= 0) return new Uint8Array(0);
  try {
    const text = String(i.invoke(data, 'base64EncodedStringWithOptions:', 0));
    if (text) {
      const bytes = base64ToBytes(text);
      if (bytes.length === length) return bytes;
    }
  } catch {
    /* 这个运行时不给 base64 方法，退到逐字节 */
  }
  let bytes: { [index: number]: number } | null = null;
  try {
    bytes = i.invoke(data, 'bytes') as { [index: number]: number };
  } catch {
    bytes = null;
  }
  const out = new Uint8Array(length);
  if (bytes && bytes[0] !== undefined) {
    for (let k = 0; k < length; k += 1) out[k] = Number(bytes[k]) & 0xff;
    return out;
  }
  for (let k = 0; k < length; k += 1) {
    out[k] = Number(i.invoke(data, 'byteAtIndex', k)) & 0xff;
  }
  return out;
}

function readAndroid(path: string, range: ByteRange): Uint8Array {
  const a = plus?.android;
  if (!a) throw new Error('Android 运行时不可用');
  const fis = newJavaObject(a, 'java.io.FileInputStream', path);
  try {
    // 首选「Java 侧分配」那条：它用 Channel.position 一次定位到位，
    // 而 skip() 允许少跳、循环补齐写得再小心也是在错位的边缘上走。
    let channel: unknown = null;
    try {
      channel = a.invoke(fis, 'getChannel');
    } catch {
      channel = null;
    }
    const viaChannel = channel ? readChannelRange(a, channel, range.start, range.length) : null;
    if (viaChannel) return viaChannel;

    // 兜底那条走 InputStream（内部自带 skip 循环，跳不到位会返回 null 而不是错位数据）
    const viaStream = readStreamRange(a, fis, range.start, range.length);
    if (viaStream) return viaStream;

    throw new Error(
      `原生读取失败：${path} 期望 ${range.length}（偏移 ${range.start}）—— 通道与流两条路都没能拿到字节`,
    );
  } finally {
    try {
      a.invoke(fis, 'close');
    } catch {
      /* 关不掉就交给 GC */
    }
  }
}

function readIos(path: string, range: ByteRange): Uint8Array {
  const i = plus?.ios;
  if (!i) throw new Error('iOS 运行时不可用');
  const fh = i.invoke(i.importClass('NSFileHandle'), 'fileHandleForReadingAtPath', path);
  if (!fh) throw new Error(`无法打开 ${path}（可能已被移除）`);
  try {
    i.invoke(fh, 'seekToFileOffset', range.start);
    const data = i.invoke(fh, 'readDataOfLength', range.length);
    const got = Number(i.invoke(data, 'length'));
    if (got !== range.length) {
      throw new Error(`原生读取不足：${path} 期望 ${range.length}（偏移 ${range.start}），实得 ${got}`);
    }
    return iosDataToUint8(i, data, range.length);
  } finally {
    try {
      i.invoke(fh, 'closeFile');
    } catch {
      /* ignore */
    }
  }
}

/**
 * 用原生 API 直接读一段字节（同步，不经过 FileReader）。
 * 平台不支持时抛错，由调用方决定是否回落。
 */
export function readRangeNative(path: string, range: ByteRange): Uint8Array {
  const platform = nativePlatform();
  const plain = toNativePath(path);
  if (platform === 'android') return readAndroid(plain, range);
  if (platform === 'ios') return readIos(plain, range);
  throw new Error('当前环境没有原生文件读取能力');
}

/** 原生读是否可用。用来决定「先试 FileReader 还是直接走原生」 */
export function canReadNative(): boolean {
  return nativePlatform() !== 'none';
}
