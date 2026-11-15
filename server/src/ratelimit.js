/**
 * 认证失败限速器。
 *
 * 为什么需要：`requireAuth` 在令牌不匹配时立刻回 401，且**没有次数上限**。
 * 主令牌是 32 字符 base64url（192 bit），暴力破解在数学上不可行；但
 * ① 设备令牌由用户命名、可能被设成很短或可猜的值；
 * ② 无上限的 401 意味着主机可以被打成「无限次免费尝试」；
 * ③ 群晖这类设备如果直接暴露到公网，扫描器会立刻找上门。
 * 所以这里按来源计数，连续失败到阈值就短暂封锁——不是为了防住 192 bit，
 * 而是把「无限次」变成「每分钟几次」，顺便让日志里出现一条可解释的记录。
 *
 * 设计取向（都是刻意的）：
 * - **只数失败，不数成功**：正常用户偶发打错一次令牌，不该被记住。
 * - **成功即清零**：一旦对上了，说明是本人，之前那几次笔误全部作废。
 * - **窗口滑动**：失败时刻按时间戳保留，落在窗口外的自动丢弃 ——
 *   不是「每窗口清零」，避免用户在窗口边界被误伤。
 * - **封锁期内不再累积**：否则持续攻击会把封锁时间无限续期，
 *   而正常用户只要在封锁结束后试一次就能恢复。
 * - 内存有上限：来源 key 可能被伪造（伪造 XFF、大量源 IP），
 *   超过上限直接整体清空 —— 宁可放过一轮，也不让一个 Map 被塞爆。
 *
 * 纯函数式（时间由调用方传入），所以能在 Node 里对着真时间轴全测。
 */
export function createFailureLimiter({
  maxFailures = 20,
  windowMs = 300_000,
  lockMs = 60_000,
  maxKeys = 10_000,
} = {}) {
  /** key → { hits: number[], lockedUntil: number } */
  const state = new Map();

  const prune = (rec, now) => {
    if (rec.hits.length) rec.hits = rec.hits.filter((t) => now - t < windowMs);
  };

  return {
    /** 还要等多少毫秒才能再试；0 = 现在就可以 */
    blockedFor(key, now) {
      const rec = state.get(key);
      if (!rec) return 0;
      if (rec.lockedUntil > now) return rec.lockedUntil - now;
      prune(rec, now);
      if (!rec.hits.length && rec.lockedUntil <= now) state.delete(key);
      return 0;
    },

    /** 记一次失败。达到阈值时进入封锁并返回封锁毫秒数；未达阈值返回 0 */
    fail(key, now) {
      let rec = state.get(key);
      if (!rec) {
        if (state.size >= maxKeys) state.clear();
        rec = { hits: [], lockedUntil: 0 };
        state.set(key, rec);
      }
      // 封锁期内重复失败不再累积（见文件头「封锁期内不再累积」）
      if (rec.lockedUntil > now) return rec.lockedUntil - now;
      rec.hits.push(now);
      prune(rec, now);
      if (rec.hits.length >= maxFailures) {
        rec.lockedUntil = now + lockMs;
        rec.hits = [];
        return lockMs;
      }
      return 0;
    },

    /** 认证成功 —— 清掉该来源的失败痕迹 */
    succeed(key) {
      state.delete(key);
    },

    /** 当前被跟踪的来源数（诊断用） */
    get size() {
      return state.size;
    },
  };
}
