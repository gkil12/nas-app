/**
 * 增量 SHA-256 —— 纯实现，零依赖，可增量喂数据。
 *
 * 为什么不用现成的：
 *   · Web Crypto 的 `crypto.subtle.digest` 要求**整份数据一次性进内存**，
 *     4 GB 视频会直接把 WebView 打爆，而本产品的核心场景恰恰是大视频。
 *   · uni-app 没有暴露原生增量哈希接口，App 端拿不到平台实现。
 *
 * 所以只有一条路：自己实现，按 4 MB 分片喂进来。
 * 这样内存占用恒定在分片大小量级，与文件总大小无关。
 *
 * 正确性由 test/run.ts 对照 node:crypto 验证，覆盖随机长度与跨块边界。
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

const BLOCK = 64;

export class Sha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly pending = new Uint8Array(BLOCK);
  private pendingLen = 0;
  private total = 0;
  private readonly w = new Uint32Array(64);
  private finished = false;

  /** 已喂入的总字节数 */
  get bytes(): number {
    return this.total;
  }

  update(chunk: Uint8Array): this {
    if (this.finished) throw new Error('Sha256 已完成，不能再 update');
    if (!chunk || chunk.length === 0) return this;

    this.total += chunk.length;
    let offset = 0;

    // 先把上一次遗留的半块补满
    if (this.pendingLen > 0) {
      const need = BLOCK - this.pendingLen;
      const take = Math.min(need, chunk.length);
      this.pending.set(chunk.subarray(0, take), this.pendingLen);
      this.pendingLen += take;
      offset = take;
      if (this.pendingLen < BLOCK) return this;
      this.block(this.pending, 0);
      this.pendingLen = 0;
    }

    // 整块直接算，不经过 pending
    while (offset + BLOCK <= chunk.length) {
      this.block(chunk, offset);
      offset += BLOCK;
    }

    // 尾部不足一块的留到下次
    const rest = chunk.length - offset;
    if (rest > 0) {
      this.pending.set(chunk.subarray(offset), 0);
      this.pendingLen = rest;
    }
    return this;
  }

  private block(bytes: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    const h = this.h;
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  /**
   * 收尾并返回 32 字节摘要。只能调一次。
   * 长度位用 (total * 8) 拆成高低 32 位——不用 BigInt，
   * 因为部分老旧 WebView 对 BigInt 支持不全，而这只影响超过 512 MB 的文件。
   */
  digest(): Uint8Array {
    if (this.finished) throw new Error('Sha256 已收尾，不能重复 digest');
    this.finished = true;

    const hi = Math.floor(this.total / 0x20000000); // total*8 / 2^32
    const lo = (this.total % 0x20000000) * 8;

    const rem = new Uint8Array(128);
    rem.set(this.pending.subarray(0, this.pendingLen), 0);
    rem[this.pendingLen] = 0x80;

    // 补 0x80 之后还能塞下 8 字节长度 → 一块够用
    const needTwoBlocks = this.pendingLen + 1 + 8 > BLOCK;
    const end = needTwoBlocks ? 128 : BLOCK;

    rem[end - 8] = (hi >>> 24) & 0xff;
    rem[end - 7] = (hi >>> 16) & 0xff;
    rem[end - 6] = (hi >>> 8) & 0xff;
    rem[end - 5] = hi & 0xff;
    rem[end - 4] = (lo >>> 24) & 0xff;
    rem[end - 3] = (lo >>> 16) & 0xff;
    rem[end - 2] = (lo >>> 8) & 0xff;
    rem[end - 1] = lo & 0xff;

    if (needTwoBlocks) this.block(rem, 0);
    this.block(rem, end - BLOCK);

    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i += 1) {
      const v = this.h[i];
      out[i * 4] = (v >>> 24) & 0xff;
      out[i * 4 + 1] = (v >>> 16) & 0xff;
      out[i * 4 + 2] = (v >>> 8) & 0xff;
      out[i * 4 + 3] = v & 0xff;
    }
    return out;
  }

  hex(): string {
    return toHex(this.digest());
  }
}

const HEX = '0123456789abcdef';

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    s += HEX[(b >>> 4) & 0xf] + HEX[b & 0xf];
  }
  return s;
}

/** 一次性算一段数据的 sha256（小数据用，别拿它算大文件） */
export function sha256Hex(data: Uint8Array): string {
  return new Sha256().update(data).hex();
}
