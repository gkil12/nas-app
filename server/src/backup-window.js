/**
 * 自动备份触发条件判定（纯函数，无 I/O，不依赖第三方库）。
 *
 * 服务端 GET /api/v1/backup/eligible 用它回答“此刻这台设备要不要跑”，
 * 客户端 client/src/core/autoBackupGuard.ts 保持同一套 reason 码和边界规则。
 */

export const AUTO_BACKUP_REASONS = Object.freeze([
  'eligible',
  'disabled',
  'no_wifi',
  'wifi_not_allowed',
  'wifi_unknown',
  'not_charging',
  'out_of_window',
]);

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function isMissingWifiName(value) {
  return typeof value !== 'string' || value.length === 0;
}

/**
 * 评估一次自动备份窗口。
 *
 * @param {object|null|undefined} cfg 自动备份配置（AutoBackupConfig）
 * @param {{now?:number, networkType?:string, wifiName?:string|null, charging?:boolean}} [context]
 * @returns {{ok:boolean, reason:string}}
 */
export function evaluateAutoBackupWindow(cfg, context = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const ctx = context && typeof context === 'object' ? context : {};

  if (c.enabled !== true) return { ok: false, reason: 'disabled' };

  if (c.requireWifi === true && ctx.networkType !== 'wifi') {
    return { ok: false, reason: 'no_wifi' };
  }

  // 白名单非空就生效（不依赖 requireWifi）：连上了别的 Wi-Fi 一律不放行，
  // 拿不到 Wi-Fi 名时宁可拒绝也不能当作“没限制”。
  const wifiNames = Array.isArray(c.wifiNames) ? c.wifiNames : [];
  if (wifiNames.length > 0) {
    if (isMissingWifiName(ctx.wifiName)) return { ok: false, reason: 'wifi_unknown' };
    if (!wifiNames.includes(ctx.wifiName)) return { ok: false, reason: 'wifi_not_allowed' };
  }

  if (c.requireCharging === true && ctx.charging !== true) {
    return { ok: false, reason: 'not_charging' };
  }

  const now = isFiniteNumber(ctx.now) ? ctx.now : Date.now();
  const at = new Date(now);
  const daysOfWeek = Array.isArray(c.daysOfWeek) ? c.daysOfWeek : [];
  if (daysOfWeek.length > 0 && !daysOfWeek.includes(at.getDay())) {
    return { ok: false, reason: 'out_of_window' };
  }

  const hasStart = isFiniteNumber(c.windowStartMinute);
  const hasEnd = isFiniteNumber(c.windowEndMinute);
  if (hasStart || hasEnd) {
    const start = hasStart ? c.windowStartMinute : 0;
    const end = hasEnd ? c.windowEndMinute : 24 * 60;
    const minute = at.getHours() * 60 + at.getMinutes();
    // 普通窗口 [start, end)；start > end 表示跨午夜 [start, 24:00) ∪ [00:00, end)。
    const inWindow = start <= end
      ? minute >= start && minute < end
      : minute >= start || minute < end;
    if (!inWindow) return { ok: false, reason: 'out_of_window' };
  }

  return { ok: true, reason: 'eligible' };
}

/**
 * 下一次满足条件的时刻（毫秒时间戳）。可选辅助函数：
 * - 当前就满足 => 返回 now（调用方应立即执行）；
 * - 因为窗口/星期被拦 => 按分钟扫描未来 24 小时；
 * - 因为 disabled / Wi-Fi / 充电被拦（本函数无法预测）=> null。
 *
 * @param {object|null|undefined} cfg
 * @param {{now?:number, networkType?:string, wifiName?:string|null, charging?:boolean}} [context]
 * @returns {number|null}
 */
export function nextEligibleAt(cfg, context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const now = isFiniteNumber(ctx.now) ? ctx.now : Date.now();
  const first = evaluateAutoBackupWindow(cfg, { ...ctx, now });
  if (first.ok) return now;
  if (first.reason !== 'out_of_window') return null;

  const minute = 60 * 1000;
  const start = Math.floor(now / minute) * minute + minute;
  const horizon = now + 24 * 60 * minute;
  for (let t = start; t <= horizon; t += minute) {
    if (evaluateAutoBackupWindow(cfg, { ...ctx, now: t }).ok) return t;
  }
  return null;
}
