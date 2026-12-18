import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

export function generateToken(prefix) {
  return `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 定长比较，避免通过响应时间区分口令/访问码前缀。 */
export function safeEqualSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** 访问码只存 scrypt 派生值，不落明文。 */
export async function hashAccessCode(code) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(code), salt, 32);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyAccessCode(code, stored) {
  if (!stored || typeof code !== 'string' || !code) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[1], 'hex');
    expected = Buffer.from(parts[2], 'hex');
  } catch {
    return false;
  }
  if (expected.length !== 32) return false;
  try {
    const actual = await scrypt(String(code), salt, 32);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * 简单的进程内滑动窗口限流。单进程部署有效；重启后计数清零
 * （已作为已知风险记录在交付说明中）。
 */
export class RateLimiter {
  #buckets = new Map();
  #lastSweep = 0;

  constructor() {
    this.clock = () => Date.now();
  }

  /** 记录一次尝试；超出限制时返回 {ok:false,retryAfter}。 */
  check(key, limit, windowMs) {
    const now = this.clock();
    this.#sweep(now);
    let hits = this.#buckets.get(key);
    if (!hits) {
      hits = [];
      this.#buckets.set(key, hits);
    }
    while (hits.length && now - hits[0] >= windowMs) hits.shift();
    if (hits.length >= limit) {
      const retryAfter = Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000));
      return { ok: false, retryAfter };
    }
    hits.push(now);
    return { ok: true };
  }

  reset(key) {
    this.#buckets.delete(key);
  }

  #sweep(now) {
    if (now - this.#lastSweep < 60_000) return;
    this.#lastSweep = now;
    for (const [key, hits] of this.#buckets) {
      const newest = hits[hits.length - 1];
      if (!newest || now - newest > 60 * 60 * 1000) this.#buckets.delete(key);
    }
  }
}
