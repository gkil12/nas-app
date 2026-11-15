/**
 * 全局带宽限速（token bucket）。
 *
 * 家用 NAS 的常见痛点：手机备份时把上行带宽吃满，家人看视频卡成 PPT。
 * 这个限速器在「每个分片真正发出去之前」预留令牌，超出速率就等待，
 * 从而把整个队列的**总**上行速率压到设置的上限之下。
 *
 * 纯逻辑：`now` 可注入，便于在 Node 里精确断言等待时长；
 * 不碰任何 uni API，睡眠由调用方用 `setTimeout` 完成。
 */

export interface RateLimiter {
  /** 申请放行 n 字节，返回需要等待的毫秒数（0 = 立即放行）。调用方据此 sleep */
  reserve(bytes: number, now?: number): number;
}

export function createRateLimiter(bytesPerSec: number): RateLimiter {
  const rate = Math.max(0, Number(bytesPerSec) || 0);
  let tokens = 0;
  let last = 0;

  return {
    reserve(bytes, now = Date.now()) {
      const n = Math.max(0, Math.floor(bytes));
      if (rate <= 0) return 0;   // 0 = 不限速

      if (last === 0) {
        // 首次调用给满一桶（1 秒的额度），避免「一上来就等 1 秒」的假延迟
        last = now;
        tokens = rate;
      }
      const elapsed = Math.max(0, now - last);
      // 按流逝时间补令牌，上限为 1 秒的桶容量（不允许积攒成突发）
      tokens = Math.min(rate, tokens + (elapsed / 1000) * rate);
      last = now;

      if (tokens >= n) {
        tokens -= n;
        return 0;
      }
      const deficit = n - tokens;
      tokens = 0;
      return Math.ceil((deficit / rate) * 1000);
    },
  };
}
