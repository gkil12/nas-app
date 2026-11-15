/**
 * AES-256-GCM —— 纯实现，零依赖。
 *
 * 为什么要自己写，而不是直接用 `crypto.subtle`：
 *   `crypto.subtle` 只在**安全上下文**里存在（https / localhost）。
 *   App 端的 WebView 多从 `file://` 或 `http://` 加载页面，那里 `crypto.subtle`
 *   直接是 undefined —— 于是「应用层加密」会在一部分设备上变成「看起来开了、其实没加密」。
 *   那比不提供这个开关更糟。
 *
 * 所以这里给一份纯 JS 实现兜底，`crypto.ts` 会在能用原生时优先用原生
 * （快得多），不能用时自动回退到本文件。**两者产出完全一致的密文**
 * （都是标准 AES-256-GCM），所以回退不会造成兼容问题。
 *
 * 正确性由 test/run.ts 对照 node:crypto 逐项验证：
 * NIST GCM 测试向量 + 随机密钥/IV/长度/AAD 的往返 + 篡改检测。
 *
 * 性能取舍：GHASH 用逐比特乘法，1 MB/s 量级约几十毫秒。
 * 这不是最优解（表驱动的 GHASH 能快 4~8 倍），但本实现只在「没有原生 WebCrypto」
 * 的设备上被用到，而那些设备本来也不该跑满速——先保证正确。
 */

// —— AES 基本表 ——

const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const RCON = new Uint8Array([0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

const ROUNDS = 14; // AES-256

/**
 * 密钥扩展（AES-256：Nk=8，Nr=14 → 60 个 32 位字 = 240 字节）。
 * 返回的是平铺的轮密钥，第 r 轮用 [r*16, r*16+16)。
 */
export function expandKey(key: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error(`AES-256 需要 32 字节密钥，收到 ${key.length}`);
  const w = new Uint8Array(240);
  w.set(key, 0);

  let gen = 32;
  let rcon = 1;
  const t = new Uint8Array(4);

  while (gen < 240) {
    t.set(w.subarray(gen - 4, gen));

    if (gen % 32 === 0) {
      // RotWord → SubWord → XOR Rcon
      const b0 = t[0];
      t[0] = SBOX[t[1]];
      t[1] = SBOX[t[2]];
      t[2] = SBOX[t[3]];
      t[3] = SBOX[b0];
      t[0] ^= RCON[rcon];
      rcon += 1;
    } else if (gen % 32 === 16) {
      // AES-256 特有的额外 SubWord
      for (let i = 0; i < 4; i += 1) t[i] = SBOX[t[i]];
    }

    for (let i = 0; i < 4; i += 1) {
      w[gen] = w[gen - 32] ^ t[i];
      gen += 1;
    }
  }
  return w;
}

/**
 * 加密一个 16 字节分组。
 * GCM 只需要加密方向（CTR 模式解密也是「再加密一次」），
 * 所以这里不实现 InvSubBytes / InvMixColumns —— 少一半代码，也少一半出错的地方。
 * state 采用列主序：s[r + 4c] 对应输入的第 (4c + r) 字节。
 */
export function encryptBlock(rk: Uint8Array, input: Uint8Array): Uint8Array {
  if (input.length !== 16) throw new Error('分组必须是 16 字节');
  const s = Uint8Array.from(input);

  for (let i = 0; i < 16; i += 1) s[i] ^= rk[i];

  for (let round = 1; round <= ROUNDS; round += 1) {
    // SubBytes
    for (let i = 0; i < 16; i += 1) s[i] = SBOX[s[i]];

    // ShiftRows：第 r 行左移 r 字节
    let t = s[1];
    s[1] = s[5];
    s[5] = s[9];
    s[9] = s[13];
    s[13] = t;
    t = s[2];
    s[2] = s[10];
    s[10] = t;
    t = s[6];
    s[6] = s[14];
    s[14] = t;
    t = s[15];
    s[15] = s[11];
    s[11] = s[7];
    s[7] = s[3];
    s[3] = t;

    if (round !== ROUNDS) {
      // MixColumns
      for (let c = 0; c < 4; c += 1) {
        const i = c * 4;
        const a0 = s[i];
        const a1 = s[i + 1];
        const a2 = s[i + 2];
        const a3 = s[i + 3];
        const x = a0 ^ a1 ^ a2 ^ a3;
        s[i] ^= x ^ xtime(a0 ^ a1);
        s[i + 1] ^= x ^ xtime(a1 ^ a2);
        s[i + 2] ^= x ^ xtime(a2 ^ a3);
        s[i + 3] ^= x ^ xtime(a3 ^ a0);
      }
    }

    const off = round * 16;
    for (let i = 0; i < 16; i += 1) s[i] ^= rk[off + i];
  }

  return s;
}

/** GF(2^8) 上乘 2，模 x^8 + x^4 + x^3 + x + 1 */
const xtime = (b: number): number => ((b << 1) ^ ((b & 0x80) ? 0x1b : 0)) & 0xff;

// —— GCM ——

/**
 * GF(2^128) 乘法，模 x^128 + x^7 + x^2 + x + 1。
 * GCM 的认证部分全靠它：先左移再按位异或，每次右移 v 时若溢出位为 1 就异或 0xe1。
 */
function gfMul(x: Uint8Array, y: Uint8Array): Uint8Array {
  const z = new Uint8Array(16);
  const v = Uint8Array.from(y);

  for (let i = 0; i < 128; i += 1) {
    if ((x[i >> 3] >> (7 - (i & 7))) & 1) {
      for (let j = 0; j < 16; j += 1) z[j] ^= v[j];
    }
    const lsb = v[15] & 1;
    for (let j = 15; j > 0; j -= 1) v[j] = ((v[j] >> 1) | ((v[j - 1] & 1) << 7)) & 0xff;
    v[0] = (v[0] >> 1) ^ (lsb ? 0xe1 : 0);
  }
  return z;
}

function xorInto(acc: Uint8Array, block: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) acc[i] ^= block[i];
}

/**
 * 往 16 字节缓冲里按大端写一个 64 位长度。
 *
 * 单独抽出来是因为这里特别容易写错：两个长度各占 8 字节，
 * 而 JS 的位运算只有 32 位。曾经在这上面错过两次 ——
 * 一次漏了最低字节（`>>> 8` 写在了 `>>> 0` 的位置），
 * 一次把第二个长度写进了前 4 字节。两次都不报错，只是标签永远对不上。
 */
function writeU64BE(out: Uint8Array, offset: number, value: number): void {
  const hi = Math.floor(value / 4294967296);
  const lo = value >>> 0; // ToUint32，自动对 2^32 取模
  out[offset] = (hi >>> 24) & 0xff;
  out[offset + 1] = (hi >>> 16) & 0xff;
  out[offset + 2] = (hi >>> 8) & 0xff;
  out[offset + 3] = hi & 0xff;
  out[offset + 4] = (lo >>> 24) & 0xff;
  out[offset + 5] = (lo >>> 16) & 0xff;
  out[offset + 6] = (lo >>> 8) & 0xff;
  out[offset + 7] = lo & 0xff;
}

/**
 * GHASH：把 AAD 与密文按 16 字节分组折叠，末尾补一个「长度块」。
 * 长度块是必须的 —— 少了它，在密文尾部追加数据不会改变认证标签，
 * 攻击者可以悄悄延长文件而不被发现。
 */
function ghash(h: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  // 显式标注类型：`new Uint8Array(16)` 会被推成 `Uint8Array<ArrayBuffer>`，
  // 而 gfMul 返回的是 `Uint8Array<ArrayBufferLike>`，不标注会在赋值处报类型不兼容
  let y: Uint8Array = new Uint8Array(16);
  const buf = new Uint8Array(16);

  for (let off = 0; off < aad.length; off += 16) {
    buf.fill(0);
    buf.set(aad.subarray(off, Math.min(off + 16, aad.length)));
    xorInto(y, buf);
    y = gfMul(y, h);
  }
  for (let off = 0; off < ct.length; off += 16) {
    buf.fill(0);
    buf.set(ct.subarray(off, Math.min(off + 16, ct.length)));
    xorInto(y, buf);
    y = gfMul(y, h);
  }

  // 两个 64 位大端长度：前 8 字节是 AAD 的比特数，后 8 字节是密文的比特数
  const lenBlock = new Uint8Array(16);
  writeU64BE(lenBlock, 0, aad.length * 8);
  writeU64BE(lenBlock, 8, ct.length * 8);
  xorInto(y, lenBlock);
  return gfMul(y, h);
}

/** 32 位大端计数器加一（GCM 只递增最后 32 位） */
function inc32(counter: Uint8Array): void {
  for (let i = 15; i >= 12; i -= 1) {
    counter[i] = (counter[i] + 1) & 0xff;
    if (counter[i] !== 0) break;
  }
}

function ctrXor(rk: Uint8Array, j0: Uint8Array, input: Uint8Array): Uint8Array {
  const counter = Uint8Array.from(j0);
  const out = new Uint8Array(input.length);
  for (let off = 0; off < input.length; off += 16) {
    inc32(counter);
    const ks = encryptBlock(rk, counter);
    const n = Math.min(16, input.length - off);
    for (let i = 0; i < n; i += 1) out[off + i] = input[off + i] ^ ks[i];
  }
  return out;
}

const J0_OF = (iv: Uint8Array): Uint8Array => {
  if (iv.length !== 12) throw new Error(`GCM 的 IV 必须是 12 字节，收到 ${iv.length}`);
  const j0 = new Uint8Array(16);
  j0.set(iv, 0);
  j0[15] = 1;
  return j0;
};

export interface GcmResult {
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

export function gcmEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plain: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): GcmResult {
  const rk = expandKey(key);
  const h = encryptBlock(rk, new Uint8Array(16));
  const j0 = J0_OF(iv);

  const ciphertext = ctrXor(rk, j0, plain);
  const s = ghash(h, aad, ciphertext);
  const ek = encryptBlock(rk, j0);
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) tag[i] = s[i] ^ ek[i];

  return { ciphertext, tag };
}

/**
 * 解密并验签。验签失败返回 null —— 不抛异常。
 *
 * 返回值语义是刻意选的：调用方必须显式处理「认证失败」，
 * 而抛异常容易被 catch 成「读取失败」然后重试，
 * 于是坏数据被当成临时故障反复重试，永远不报给用户。
 */
export function gcmDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array | null {
  if (tag.length !== 16) return null;
  const rk = expandKey(key);
  const h = encryptBlock(rk, new Uint8Array(16));
  const j0 = J0_OF(iv);

  const s = ghash(h, aad, ciphertext);
  const ek = encryptBlock(rk, j0);
  const expect = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) expect[i] = s[i] ^ ek[i];

  // 定长比较，不看长度差异
  let diff = 0;
  for (let i = 0; i < 16; i += 1) diff |= expect[i] ^ tag[i];
  if (diff !== 0) return null;

  return ctrXor(rk, j0, ciphertext);
}
