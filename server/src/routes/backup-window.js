import { json, HttpError } from '../http.js';
import { BackupService } from '../backup-service.js';
import { evaluateAutoBackupWindow } from '../backup-window.js';

const NETWORK_TYPES = new Set(['wifi', 'none', 'cellular']);

function badParam(message) {
  return new HttpError(400, message, 'BAD_PARAM');
}

function readParam(query, key) {
  if (!query) return null;
  if (typeof query.get === 'function') return query.get(key);
  if (typeof query === 'object') return query[key] === undefined ? null : query[key];
  return null;
}

/**
 * 把 GET /api/v1/backup/eligible 的查询串解析为 evaluateAutoBackupWindow 的 context。
 * 只读、纯函数，方便单测；非法输入抛 400 HttpError。
 */
export function parseEligibilityContext(query) {
  const rawNetwork = readParam(query, 'networkType');
  let networkType;
  if (rawNetwork !== null && rawNetwork !== undefined && rawNetwork !== '') {
    if (!NETWORK_TYPES.has(rawNetwork)) {
      throw badParam('networkType 必须是 wifi、none 或 cellular');
    }
    networkType = rawNetwork;
  }

  const rawName = readParam(query, 'wifiName');
  const wifiName = rawName === null || rawName === undefined ? undefined : String(rawName);

  const rawCharging = readParam(query, 'charging');
  let charging;
  if (rawCharging !== null && rawCharging !== undefined && rawCharging !== '') {
    if (rawCharging === 'true' || rawCharging === '1') charging = true;
    else if (rawCharging === 'false' || rawCharging === '0') charging = false;
    else throw badParam('charging 必须是 true 或 false');
  }

  const rawNow = readParam(query, 'now');
  let now;
  if (rawNow !== null && rawNow !== undefined && rawNow !== '') {
    if (!/^\d+$/.test(String(rawNow))) throw badParam('now 必须是毫秒时间戳');
    now = Number(rawNow);
    if (!Number.isSafeInteger(now)) throw badParam('now 必须是毫秒时间戳');
  }

  return { now: now === undefined ? Date.now() : now, networkType, wifiName, charging };
}

/**
 * 注册自动备份条件查询路由。仅评估，不改变任何状态。
 * GET /api/v1/backup/eligible
 */
export function register(router, service = null) {
  const backup = () => service || (service = new BackupService());

  router.add('GET', '/api/v1/backup/eligible', async (req, res, p, ctx) => {
    const a = await backup().auth(ctx);
    const context = parseEligibilityContext(ctx && ctx.query);
    const evaluation = evaluateAutoBackupWindow(backup().config(a), context);
    json(res, 200, { ok: true, evaluation, checkedAt: Date.now() });
  });

  return router;
}
