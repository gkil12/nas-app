import crypto from 'node:crypto';

/**
 * 管理员口令的哈希与校验。
 *
 * 用 **scrypt**（Node 内置，零依赖）而不是 sha256：
 * sha256 对 6 位数字 PIN 是纸糊的 —— 十的六次方次哈希在手机上几秒就能跑完。
 * scrypt 把每次尝试变得**又慢又费内存**，同样的空间从「几秒」变成「几十年」。
 *
 * 存储形状自带参数（`scrypt$N$r$p$salt$key`），所以以后想调参数不用迁移：
 * 老记录按它自己带的参数校验，新记录按新参数写。硬编码参数的后果是
 * 「想加强就得让所有人重设密码」，最后谁都不加强。
 *
 * 这是服务端存口令的**唯一**一处；明文绝不落盘、绝不进日志。
 */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
const ALGO = 'scrypt';

export const ADMIN_PWD_MIN = 6;
export const ADMIN_PWD_MAX = 128;

/**
 * 校验口令强度。家庭场景**不做复杂度要求**（6 位数字 PIN 是首选），
 * 只挡住「空口令」和「长到会把哈希变成 DoS」的输入。
 */
export function checkPasswordStrength(plain) {
  const s = String(plain ?? '');
  if (!s) return '口令不能为空';
  if (s.length < ADMIN_PWD_MIN) return `口令至少 ${ADMIN_PWD_MIN} 位`;
  if (s.length > ADMIN_PWD_MAX) return `口令最长 ${ADMIN_PWD_MAX} 位`;
  return null;
}

export function hashPassword(plain) {
  const pwd = String(plain ?? '');
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pwd, salt, SCRYPT.keylen, SCRYPT);
  return [ALGO, SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

/**
 * 校验。**任何格式异常都返回 false，不抛错** ——
 * settings 里的值可以被手改（config.json、接口、直接改库），
 * 一个坏掉的哈希应该表现为「密码不对」，而不是让登录接口 500。
 */
export function verifyPassword(plain, stored) {
  const rec = String(stored ?? '');
  if (!rec) return false;
  const parts = rec.split('$');
  if (parts.length !== 6 || parts[0] !== ALGO) return false;
  const [, nRaw, rRaw, pRaw, saltRaw, keyRaw] = parts;
  const N = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  // 参数来自存储，属于「可能被改过的输入」：给个上限，
  // 否则一个被改成 N=2^30 的值就能让登录接口把内存吃光
  if (N < 1024 || N > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return false;

  let salt;
  let expected;
  try {
    salt = Buffer.from(saltRaw, 'base64url');
    expected = Buffer.from(keyRaw, 'base64url');
  } catch {
    return false;
  }
  if (!salt.length || !expected.length) return false;

  let actual;
  try {
    actual = crypto.scryptSync(String(plain ?? ''), salt, expected.length, { N, r, p, maxmem: SCRYPT.maxmem });
  } catch {
    return false;
  }
  // 定长比较：先比长度能短路，但两者都由上面决定，长度不等即为坏记录
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
