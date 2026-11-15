import { Sha256, toHex } from './sha256';
import { gcmDecrypt, gcmEncrypt } from './aes';
import { utf8Bytes } from './utf8';
import type { ByteRange, SourceAdapter, SourceFile, SourceStat } from '../core/source';

/**
 * 应用层加密（M7）—— 让 NAS 上躺着的是密文，密钥只在手机上。
 *
 * 这一层与传输层完全解耦：它实现成 `SourceAdapter` 的**装饰器**，
 * 上传内核看到的只是「另一个 size 更大、readRange 返回密文的源」。
 * 于是断点续传、秒传、并发、重试全都不用改一行 —— 这正是当初把
 * 「从哪儿读字节」抽成接口的回报。
 *
 * ## 信封格式（NSN1）
 *
 * ```
 * 0   4   magic  'NSN1'
 * 4   1   version
 * 5   1   flags
 * 6   4   plainChunkSize（大端 u32）
 * 10  2   保留
 * 12  8   plainSize（大端 u64）—— 明文总长度
 * 20  16  fileSalt —— 每个文件随机
 * 36  12  baseIv   —— 每个文件随机
 * ```
 * 之后是若干个帧：
 * ```
 * 4 字节密文长度（大端 u32） | 密文 … | 16 字节 GCM 认证标签
 * ```
 *
 * 头部**明文存放 plainSize**，而不是让解密端从密文长度反推：
 * 反推要解一个带取整的方程（帧数 = ceil(明文/每帧明文)），能解，
 * 但任何一次算法微调都会让历史文件的解密静默错位。写进头部就没有这个问题。
 *
 * ## 三个刻意的设计
 *
 * **① 分帧而不是整体加密。**
 * GCM 要求整份数据进内存才能算出唯一的认证标签，而本产品的核心场景是 4 GB 视频。
 * 所以按 1 MB 分帧，每帧独立认证，内存占用恒定。
 *
 * **② 每帧的 IV 由 baseIv + 帧序号导出，不是随机的。**
 * GCM 下同一个 (key, iv) 复用一次就会彻底泄露明文差异，而且**不会报错**。
 * 用「随机 baseIv + 单调帧号」保证唯一性，比每帧取随机数更可靠 ——
 * 后者在几十万个文件的规模下，生日碰撞已经不是纯理论问题了。
 *
 * **③ header 与帧序号一起作为 AAD。**
 * 少了它，攻击者可以把 A 文件的前半段与 B 文件的后半段拼起来；
 * GCM 会逐帧验签通过，用户却拿到一个「既不是 A 也不是 B」的东西。
 * 绑定 AAD 之后，任何拼接、重排、截断都会让验签失败。
 *
 * ## 两个引擎
 *
 * 有 `crypto.subtle` 时用原生（快 5～10 倍），没有时回退到纯 JS 的 `aes.ts`。
 * 两条路径产出**完全一致**的密文（都是标准 AES-256-GCM），
 * 所以「同一份数据在 H5 加密、在 App 解密」不会出问题。
 */

export const MAGIC = 'NSN1';
export const VERSION = 1;
export const HEADER_LEN = 48;
/** 每帧明文大小 */
export const PLAIN_CHUNK = 1024 * 1024;
/** 每帧额外开销：4 字节长度 + 16 字节认证标签 */
const FRAME_OVERHEAD = 20;
/** PBKDF2 迭代次数。原生实现下约 100 ms，纯 JS 下约 1 s（只在中途算一次） */
export const PBKDF2_ITERATIONS = 210_000;
export const SALT_LEN = 16;
export const IV_LEN = 12;
export const TAG_LEN = 16;

/** 密钥派生用的固定上下文串。它不保密，只是把「本用途的密钥」与其它用途区分开 */
const FILE_KEY_INFO = 'nas-sync/file/v1';

export type Engine = 'auto' | 'native' | 'js';

// ———————————————————————————— 随机数 ————————————————————————————

export function randomBytes(n: number): Uint8Array {
  const c = globalThis.crypto as Crypto | undefined;
  if (!c || typeof c.getRandomValues !== 'function') {
    // getRandomValues 在非安全上下文里也有；真拿不到说明环境异常，
    // 这时候用 Math.random 兜底会造出「看起来能用、其实可预测」的密钥 —— 宁可炸
    throw new Error('当前环境没有可用的安全随机数源（crypto.getRandomValues），无法启用加密');
  }
  const out = new Uint8Array(n);
  c.getRandomValues(out);
  return out;
}

// ———————————————————————————— 原生能力探测 ————————————————————————————

interface SubtleLike {
  importKey(format: string, keyData: ArrayBufferView | ArrayBuffer, algorithm: unknown, extractable: boolean, usages: string[]): Promise<unknown>;
  deriveBits(algorithm: unknown, baseKey: unknown, length: number): Promise<ArrayBuffer>;
  encrypt(algorithm: unknown, key: unknown, data: ArrayBufferView): Promise<ArrayBuffer>;
  decrypt(algorithm: unknown, key: unknown, data: ArrayBufferView): Promise<ArrayBuffer>;
  sign(algorithm: unknown, key: unknown, data: ArrayBufferView): Promise<ArrayBuffer>;
}

let nativeProbe: SubtleLike | null | undefined;

/** 探测一次并缓存。App 端 WebView 在 file:// 下这里会拿到 undefined */
export function nativeSubtle(): SubtleLike | null {
  if (nativeProbe !== undefined) return nativeProbe;
  const c = globalThis.crypto as Crypto | undefined;
  const s = c && (c as { subtle?: unknown }).subtle;
  nativeProbe = s && typeof (s as SubtleLike).encrypt === 'function' ? (s as unknown as SubtleLike) : null;
  return nativeProbe;
}

/** 当前实际会走哪条路径。UI 上要显示出来，不能只写「已加密」而不说清实现 */
export function engineInUse(engine: Engine = 'auto'): 'native' | 'js' {
  if (engine === 'js') return 'js';
  if (engine === 'native') {
    if (!nativeSubtle()) throw new Error('当前环境不支持原生 WebCrypto，无法强制使用原生实现');
    return 'native';
  }
  return nativeSubtle() ? 'native' : 'js';
}

// ———————————————————————————— 纯 JS 的 HMAC / PBKDF2 ————————————————————————————

function hmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const k = key.length > 64 ? new Sha256().update(key).digest() : key;
  const pad = new Uint8Array(64);
  pad.set(k);

  const inner = new Uint8Array(64 + msg.length);
  for (let i = 0; i < 64; i += 1) inner[i] = pad[i] ^ 0x36;
  inner.set(msg, 64);
  const ih = new Sha256().update(inner).digest();

  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i += 1) outer[i] = pad[i] ^ 0x5c;
  outer.set(ih, 64);
  return new Sha256().update(outer).digest();
}

function pbkdf2Js(password: Uint8Array, salt: Uint8Array, iterations: number, dkLen: number): Uint8Array {
  const out = new Uint8Array(dkLen);
  const blocks = Math.ceil(dkLen / 32);
  for (let i = 1; i <= blocks; i += 1) {
    const msg = new Uint8Array(salt.length + 4);
    msg.set(salt);
    msg[salt.length] = (i >>> 24) & 0xff;
    msg[salt.length + 1] = (i >>> 16) & 0xff;
    msg[salt.length + 2] = (i >>> 8) & 0xff;
    msg[salt.length + 3] = i & 0xff;

    let u = hmacSha256(password, msg);
    const acc = Uint8Array.from(u);
    for (let c = 1; c < iterations; c += 1) {
      u = hmacSha256(password, u);
      for (let j = 0; j < 32; j += 1) acc[j] ^= u[j];
    }
    out.set(acc.subarray(0, Math.min(32, dkLen - (i - 1) * 32)), (i - 1) * 32);
  }
  return out;
}

/**
 * 口令 → 字节。
 *
 * 用 shared/utf8 那份，不要在这里再写一个：原来这里的兜底是
 * `charCodeAt(i) & 0xff`，对非 ASCII **是错的** —— 一个中文口令在
 * 没有 TextEncoder 的环境里会被编成别的字节，派生出的密钥与有 TextEncoder 时不同。
 * 中文口令 + App 端，这两个条件凑齐时症状是「密码没错但解不开」。
 */
const utf8 = (s: string): Uint8Array => utf8Bytes(s);

// ———————————————————————————— 密钥派生 ————————————————————————————

/**
 * 从口令派生主密钥。这是整条链路里唯一「慢」的一步，也是刻意的慢：
 * 用户口令的熵远低于随机密钥，唯一的防线就是拉高试错成本。
 *
 * 结果缓存在调用方（`Sentinel`），不要每次上传都重算 —— 210k 次迭代不是免费的。
 */
export async function deriveMasterKey(
  password: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
  engine: Engine = 'auto',
): Promise<Uint8Array> {
  if (!password) throw new Error('口令不能为空');
  if (salt.length !== SALT_LEN) throw new Error(`盐必须是 ${SALT_LEN} 字节`);

  if (engineInUse(engine) === 'native') {
    const s = nativeSubtle()!;
    const base = await s.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await s.deriveBits(
      { name: 'PBKDF2', salt: salt as unknown as ArrayBufferView, iterations, hash: 'SHA-256' },
      base,
      256,
    );
    return new Uint8Array(bits);
  }
  return pbkdf2Js(utf8(password), salt, iterations, 32);
}

/**
 * 由主密钥派生**本文件**的密钥。
 *
 * 用 HMAC 而不是 PBKDF2：主密钥已经是 256 位随机（有熵），
 * 这里要的是「域分离」而不是「抗暴力破解」，再跑 21 万次迭代纯属浪费。
 * 做法等价于 HKDF 的 Extract 步骤（输出长度恰好等于 sha256 摘要长度，
 * 所以不需要 Expand）。
 */
export function deriveFileKey(masterKeyBytes: Uint8Array, fileSalt: Uint8Array): Uint8Array {
  const msg = new Uint8Array(FILE_KEY_INFO.length + fileSalt.length);
  msg.set(utf8(FILE_KEY_INFO), 0);
  msg.set(fileSalt, FILE_KEY_INFO.length);
  return hmacSha256(masterKeyBytes, msg);
}

// ———————————————————————————— 信封 ————————————————————————————

export function buildHeader(
  plainChunkSize: number,
  fileSalt: Uint8Array,
  baseIv: Uint8Array,
  plainSize: number,
  engine: Engine = 'auto',
): Uint8Array {
  if (fileSalt.length !== SALT_LEN) throw new Error(`fileSalt 必须是 ${SALT_LEN} 字节`);
  if (baseIv.length !== IV_LEN) throw new Error(`baseIv 必须是 ${IV_LEN} 字节`);
  if (!Number.isInteger(plainSize) || plainSize < 0) throw new Error(`plainSize 非法：${plainSize}`);

  const h = new Uint8Array(HEADER_LEN);
  for (let i = 0; i < 4; i += 1) h[i] = MAGIC.charCodeAt(i);
  h[4] = VERSION;
  // flags bit0 = 加密。留一位给将来的算法升级
  h[5] = 1 | (engineInUse(engine) === 'native' ? 0x80 : 0x00);
  h[6] = (plainChunkSize >>> 24) & 0xff;
  h[7] = (plainChunkSize >>> 16) & 0xff;
  h[8] = (plainChunkSize >>> 8) & 0xff;
  h[9] = plainChunkSize & 0xff;
  h[10] = 0;
  h[11] = 0;
  writeU64(h, 12, plainSize);
  h.set(fileSalt, 20);
  h.set(baseIv, 36);
  return h;
}

/** 大端 64 位写入。JS 位运算只有 32 位，高位用除法取 */
function writeU64(out: Uint8Array, offset: number, value: number): void {
  const hi = Math.floor(value / 4294967296);
  const lo = value >>> 0;
  out[offset] = (hi >>> 24) & 0xff;
  out[offset + 1] = (hi >>> 16) & 0xff;
  out[offset + 2] = (hi >>> 8) & 0xff;
  out[offset + 3] = hi & 0xff;
  out[offset + 4] = (lo >>> 24) & 0xff;
  out[offset + 5] = (lo >>> 16) & 0xff;
  out[offset + 6] = (lo >>> 8) & 0xff;
  out[offset + 7] = lo & 0xff;
}

function readU64(bytes: Uint8Array, offset: number): number {
  const hi = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  const lo = ((bytes[offset + 4] << 24) | (bytes[offset + 5] << 16) | (bytes[offset + 6] << 8) | bytes[offset + 7]) >>> 0;
  return hi * 4294967296 + lo;
}

export interface EnvelopeHeader {
  version: number;
  plainChunkSize: number;
  /** 明文总长度。密文长度由它推出，不需要反算 */
  plainSize: number;
  fileSalt: Uint8Array;
  baseIv: Uint8Array;
}

export function parseHeader(bytes: Uint8Array): EnvelopeHeader {
  if (bytes.length < HEADER_LEN) throw new Error('不是加密文件：头部不完整');
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== MAGIC.charCodeAt(i)) throw new Error('不是本应用加密过的文件（magic 不匹配）');
  }
  const version = bytes[4];
  if (version !== VERSION) throw new Error(`不支持的加密信封版本：${version}`);
  const plainChunkSize = ((bytes[6] << 24) | (bytes[7] << 16) | (bytes[8] << 8) | bytes[9]) >>> 0;
  if (plainChunkSize <= 0) throw new Error('加密信封里的分片大小非法');
  return {
    version,
    plainChunkSize,
    plainSize: readU64(bytes, 12),
    fileSalt: bytes.slice(20, 36),
    baseIv: bytes.slice(36, 48),
  };
}

/** 明文字节数 → 加密后的字节数。上传前必须知道它，因为服务端按这个长度分片 */
export function encryptedSize(plainSize: number, plainChunkSize = PLAIN_CHUNK): number {
  const frames = Math.max(1, Math.ceil(plainSize / plainChunkSize));
  return HEADER_LEN + frames * FRAME_OVERHEAD + plainSize;
}

/** 第 i 帧在密文里的起始偏移 */
export function frameStart(index: number, plainSize: number, plainChunkSize = PLAIN_CHUNK): number {
  return HEADER_LEN + index * FRAME_OVERHEAD + Math.min(index * plainChunkSize, plainSize);
}

/** 第 i 帧承载的明文字节数 */
export function framePlainLen(index: number, plainSize: number, plainChunkSize = PLAIN_CHUNK): number {
  if (plainSize === 0) return 0;
  return Math.max(0, Math.min(plainChunkSize, plainSize - index * plainChunkSize));
}

export function frameCount(plainSize: number, plainChunkSize = PLAIN_CHUNK): number {
  return Math.max(1, Math.ceil(plainSize / plainChunkSize));
}

/**
 * 密文偏移落在第几帧。
 * 帧长几乎都相等，所以先按平均长度猜一个下标再小幅修正 ——
 * 二分也能做，但这里的偏差从来不会超过 1。
 */
export function frameIndexAt(offset: number, plainSize: number, plainChunkSize = PLAIN_CHUNK): number {
  const total = frameCount(plainSize, plainChunkSize);
  let i = Math.floor((offset - HEADER_LEN) / (plainChunkSize + FRAME_OVERHEAD));
  if (!Number.isFinite(i) || i < 0) i = 0;
  if (i > total - 1) i = total - 1;
  while (i > 0 && frameStart(i, plainSize, plainChunkSize) > offset) i -= 1;
  while (i + 1 < total && frameStart(i + 1, plainSize, plainChunkSize) <= offset) i += 1;
  return i;
}

/** 每帧的 IV：baseIv 的前 8 字节 + 帧序号（大端 u32） */
export function frameIv(baseIv: Uint8Array, index: number): Uint8Array {
  const iv = new Uint8Array(IV_LEN);
  iv.set(baseIv.subarray(0, 8), 0);
  iv[8] = (index >>> 24) & 0xff;
  iv[9] = (index >>> 16) & 0xff;
  iv[10] = (index >>> 8) & 0xff;
  iv[11] = index & 0xff;
  return iv;
}

/** 帧的 AAD = 头部 + 帧序号。绑死两者，拼接/重排/截断都会验签失败 */
function frameAad(header: Uint8Array, index: number): Uint8Array {
  const aad = new Uint8Array(header.length + 4);
  aad.set(header, 0);
  aad[header.length] = (index >>> 24) & 0xff;
  aad[header.length + 1] = (index >>> 16) & 0xff;
  aad[header.length + 2] = (index >>> 8) & 0xff;
  aad[header.length + 3] = index & 0xff;
  return aad;
}

/** 底层加解密。engine 决定走原生还是纯 JS */
export async function sealRaw(
  engine: Engine,
  key: Uint8Array,
  iv: Uint8Array,
  plain: Uint8Array,
  aad: Uint8Array,
): Promise<{ ciphertext: Uint8Array; tag: Uint8Array }> {
  if (engineInUse(engine) === 'native') {
    const s = nativeSubtle()!;
    const k = await s.importKey('raw', key as unknown as ArrayBufferView, { name: 'AES-GCM' }, false, ['encrypt']);
    const buf = await s.encrypt(
      { name: 'AES-GCM', iv: iv as unknown as ArrayBufferView, additionalData: aad as unknown as ArrayBufferView, tagLength: 128 },
      k,
      plain as unknown as ArrayBufferView,
    );
    const all = new Uint8Array(buf);
    return { ciphertext: all.slice(0, all.length - TAG_LEN), tag: all.slice(all.length - TAG_LEN) };
  }
  return gcmEncrypt(key, iv, plain, aad);
}

export async function openRaw(
  engine: Engine,
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array | null> {
  if (engineInUse(engine) === 'native') {
    const s = nativeSubtle()!;
    const k = await s.importKey('raw', key as unknown as ArrayBufferView, { name: 'AES-GCM' }, false, ['decrypt']);
    const joined = new Uint8Array(ciphertext.length + tag.length);
    joined.set(ciphertext, 0);
    joined.set(tag, ciphertext.length);
    try {
      const buf = await s.decrypt(
        { name: 'AES-GCM', iv: iv as unknown as ArrayBufferView, additionalData: aad as unknown as ArrayBufferView, tagLength: 128 },
        k,
        joined as unknown as ArrayBufferView,
      );
      return new Uint8Array(buf);
    } catch {
      // 原生解密失败只有一种原因：验签不过。与纯 JS 路径的 null 语义对齐
      return null;
    }
  }
  return gcmDecrypt(key, iv, ciphertext, tag, aad);
}

export async function sealFrame(
  engine: Engine,
  key: Uint8Array,
  header: Uint8Array,
  baseIv: Uint8Array,
  index: number,
  plain: Uint8Array,
): Promise<Uint8Array> {
  const { ciphertext, tag } = await sealRaw(engine, key, frameIv(baseIv, index), plain, frameAad(header, index));
  const out = new Uint8Array(4 + ciphertext.length + tag.length);
  out[0] = (ciphertext.length >>> 24) & 0xff;
  out[1] = (ciphertext.length >>> 16) & 0xff;
  out[2] = (ciphertext.length >>> 8) & 0xff;
  out[3] = ciphertext.length & 0xff;
  out.set(ciphertext, 4);
  out.set(tag, 4 + ciphertext.length);
  return out;
}

export async function openFrame(
  engine: Engine,
  key: Uint8Array,
  header: Uint8Array,
  baseIv: Uint8Array,
  index: number,
  frame: Uint8Array,
): Promise<Uint8Array | null> {
  if (frame.length < 4 + TAG_LEN) return null;
  const len = (frame[0] << 24) | (frame[1] << 16) | (frame[2] << 8) | frame[3];
  if (len < 0 || 4 + len + TAG_LEN !== frame.length) return null;
  return openRaw(engine, key, frameIv(baseIv, index), frame.subarray(4, 4 + len), frame.subarray(4 + len), frameAad(header, index));
}

// ———————————————————————————— 源适配器装饰器 ————————————————————————————

export interface EncryptedSourceOptions {
  /**
   * 主密钥（`deriveMasterKey` 的输出）。
   *
   * 传主密钥而不是「已经派生好的文件密钥」，是因为文件盐在构造时随机生成，
   * 调用方不可能提前知道 —— 而盐本来就写在头部里，解密端读出来即可。
   * 于是「解密需要的东西」恰好只有主密钥 + 密文本身，不用额外存任何 sidecar。
   */
  masterKey: Uint8Array;
  /** 明文字节数。构造时就要知道，因为密文长度由它决定 */
  plainSize: number;
  engine?: Engine;
  plainChunkSize?: number;
}

/**
 * 把任意 `SourceAdapter` 变成「读出来是密文」的源。
 *
 * `cipherSize` 是**密文**长度 —— 上传内核据此分片，服务端看到的也是密文长度。
 * 文件名是否也改（加 `.nsn` 后缀）由调用方决定，本层只管字节。
 *
 * 头部与 baseIv 在构造时生成一次，整个生命周期内不变：
 * 它们参与每帧的 AAD，中途变化会让所有已上传的分片验签失败。
 */
export class EncryptedSource implements SourceAdapter {
  readonly name: string;
  private readonly inner: SourceAdapter;
  private readonly fileKey: Uint8Array;
  private readonly engine: Engine;
  private readonly plainChunkSize: number;
  private readonly _plainSize: number;
  private readonly header: Uint8Array;
  private readonly baseIv: Uint8Array;
  private readonly fileSalt: Uint8Array;

  constructor(inner: SourceAdapter, options: EncryptedSourceOptions) {
    if (options.plainSize < 0) throw new Error('plainSize 不能为负');
    if (options.masterKey.length !== 32) throw new Error('masterKey 必须是 32 字节');
    this.inner = inner;
    this.engine = options.engine ?? 'auto';
    this.plainChunkSize = options.plainChunkSize ?? PLAIN_CHUNK;
    this._plainSize = options.plainSize;

    this.fileSalt = randomBytes(SALT_LEN);
    this.baseIv = randomBytes(IV_LEN);
    this.fileKey = deriveFileKey(options.masterKey, this.fileSalt);
    this.header = buildHeader(this.plainChunkSize, this.fileSalt, this.baseIv, this._plainSize, this.engine);
    this.name = `${inner.name}+${MAGIC}`;
  }

  /** 明文字节数 */
  get plainSize(): number {
    return this._plainSize;
  }

  /** 密文长度。上传内核读这个值 */
  get cipherSize(): number {
    return encryptedSize(this._plainSize, this.plainChunkSize);
  }

  /** 头部字节。解密端需要它来重建同样的 AAD */
  get headerBytes(): Uint8Array {
    return Uint8Array.from(this.header);
  }

  async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
    if (file.size !== this._plainSize) {
      // 源变了还接着加密上传，会得到一份「前半段是旧文件、后半段是新文件」的密文，
      // 而且每帧都能验签通过。必须在这里拦住。
      throw new Error(`源文件大小与加密时不一致：${file.size} ≠ ${this._plainSize}`);
    }
    if (range.start < 0 || range.start + range.length > this.cipherSize) {
      throw new Error(`加密源越界读取：${range.start}+${range.length} > ${this.cipherSize}`);
    }

    const out = new Uint8Array(range.length);
    const end = range.start + range.length;

    // 头部是明文（它只含盐和 IV，不含任何文件信息）
    if (range.start < HEADER_LEN) {
      const n = Math.min(end, HEADER_LEN) - range.start;
      out.set(this.header.subarray(range.start, range.start + n), 0);
    }

    let cursor = Math.max(range.start, HEADER_LEN);
    while (cursor < end) {
      const idx = frameIndexAt(cursor, this._plainSize, this.plainChunkSize);
      const fStart = frameStart(idx, this._plainSize, this.plainChunkSize);
      const fLen = framePlainLen(idx, this._plainSize, this.plainChunkSize);
      const fEnd = fStart + 4 + fLen + TAG_LEN;

      const plainBytes = await this.inner.readRange(file, { start: idx * this.plainChunkSize, length: fLen });
      const sealed = await sealFrame(this.engine, this.fileKey, this.header, this.baseIv, idx, plainBytes);

      const from = Math.max(cursor, fStart);
      const to = Math.min(end, fEnd);
      out.set(sealed.subarray(from - fStart, to - fStart), from - range.start);
      cursor = to;
    }

    return out;
  }

  async stat(file: SourceFile): Promise<SourceStat | null> {
    const st = await this.inner.stat(file);
    if (!st) return null;
    // 对外汇报密文大小：内核拿它做「源没变」的判断，而它实际要读的正是密文字节
    return { size: encryptedSize(st.size, this.plainChunkSize), mtime: st.mtime };
  }
}

/**
 * 明文整体加密（小数据用：通讯录 vCard 这类 KB 级内容）。
 * 大文件请走 `EncryptedSource` —— 它不会把整份数据塞进内存。
 */
export async function encryptBytes(
  masterKeyBytes: Uint8Array,
  plain: Uint8Array,
  engine: Engine = 'auto',
): Promise<Uint8Array> {
  const fileSalt = randomBytes(SALT_LEN);
  const baseIv = randomBytes(IV_LEN);
  const header = buildHeader(PLAIN_CHUNK, fileSalt, baseIv, plain.length, engine);
  const key = deriveFileKey(masterKeyBytes, fileSalt);

  const frames = frameCount(plain.length);
  const parts: Uint8Array[] = [header];
  for (let i = 0; i < frames; i += 1) {
    const from = i * PLAIN_CHUNK;
    const slice = plain.subarray(from, Math.min(from + PLAIN_CHUNK, plain.length));
    parts.push(await sealFrame(engine, key, header, baseIv, i, slice));
  }

  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** 解密 `encryptBytes` 产出的整份信封（含多帧） */
export async function decryptBytes(
  masterKeyBytes: Uint8Array,
  sealed: Uint8Array,
  engine: Engine = 'auto',
): Promise<Uint8Array> {
  const header = parseHeader(sealed);
  const key = deriveFileKey(masterKeyBytes, header.fileSalt);
  const rawHeader = sealed.subarray(0, HEADER_LEN);

  const frames = frameCount(header.plainSize, header.plainChunkSize);
  const out = new Uint8Array(header.plainSize);
  let cursor = HEADER_LEN;

  for (let i = 0; i < frames; i += 1) {
    const len = framePlainLen(i, header.plainSize, header.plainChunkSize);
    const frameLen = 4 + len + TAG_LEN;
    const frame = sealed.subarray(cursor, cursor + frameLen);
    if (frame.length !== frameLen) throw new Error(`加密文件不完整：第 ${i} 帧被截断`);
    const plain = await openFrame(engine, key, rawHeader, header.baseIv, i, frame);
    if (!plain) throw new Error(`解密失败：第 ${i} 帧认证不通过（数据被篡改，或口令不对）`);
    out.set(plain, i * header.plainChunkSize);
    cursor += frameLen;
  }
  return out;
}

/** 内容指纹，用于「同样的内容要不要重传」和加密后的文件名 */
export function fingerprintOf(bytes: Uint8Array): string {
  return toHex(new Sha256().update(bytes).digest());
}

/** 加密后建议的文件名后缀。解密端靠它一眼认出哪些是密文 */
export const ENC_SUFFIX = '.nsn';

/** 加密后的文件名。加后缀而不是替换后缀：`.jpg.nsn` 让人一眼知道「这是张图，但被加密了」 */
export function encryptedFileNameOf(name: string): string {
  return `${name}${ENC_SUFFIX}`;
}

/** 反过来。用于解密端判断「这个名字是不是密文」 */
export function isEncryptedName(name: string): boolean {
  return name.endsWith(ENC_SUFFIX);
}

export interface EncryptionPlan {
  /** 当前主密钥。null 表示这次不加密 */
  masterKey: Uint8Array | null;
  /** key → **明文**字节数。入队时填，读取时用来对账 */
  plainSizes: Map<string, number>;
}

/**
 * 给任意 SourceAdapter 套一层「读出来就是密文」。
 *
 * 这样上传内核（分片、断点续传、秒传、并发重试）**一行都不用改** ——
 * 它只认 readRange/stat，不关心拿到的是不是密文。
 *
 * 两个关键点：
 *  ① **每个 key 只建一个 EncryptedSource 并缓存。** 它构造时会随机生成
 *     文件盐与 baseIv，每次重建都会得到不同的密文；而断点续传会分多次读同一份文件，
 *     重建就等于「第 2 片用另一把钥匙加密」，最终拼出来的东西永远解不开。
 *  ② **stat 汇报密文大小。** 内核拿它做「源没变」的判断，也确实要传那么多字节。
 *     但 EncryptedSource 内部要用明文大小对账，所以两处刻意用了不同的值。
 */
export function createEncryptingSource<T extends SourceAdapter>(inner: T, plan: EncryptionPlan): T {
  const cache = new Map<string, EncryptedSource>();

  function wrap(key: string): EncryptedSource | null {
    if (!plan.masterKey) return null;
    const plainSize = plan.plainSizes.get(key);
    if (plainSize === undefined) return null;
    let enc = cache.get(key);
    if (!enc) {
      enc = new EncryptedSource(inner, { masterKey: plan.masterKey, plainSize });
      cache.set(key, enc);
    }
    return enc;
  }

  return {
    ...inner,
    name: `${inner.name}+${MAGIC}`,
    async readRange(file: SourceFile, range: ByteRange): Promise<Uint8Array> {
      const enc = wrap(file.key);
      if (!enc) return inner.readRange(file, range);
      // 调用方手里是密文大小，而 EncryptedSource 会用 file.size 与明文大小对账，
      // 所以先换成明文字节数的视图再交进去
      const plainSize = plan.plainSizes.get(file.key) as number;
      return enc.readRange({ ...file, size: plainSize, mtime: file.mtime }, range);
    },
    async stat(file: SourceFile): Promise<SourceStat | null> {
      const plainSize = plan.plainSizes.get(file.key);
      if (plan.masterKey && plainSize !== undefined) {
        return { size: encryptedSize(plainSize), mtime: file.mtime };
      }
      return inner.stat(file);
    },
  } as T;
}
