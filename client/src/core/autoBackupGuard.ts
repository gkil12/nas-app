/**
 * 自动备份的客户端条件判定与“只补新增”的编排（纯 TS，不 import uni）。
 *
 * 判定规则必须与 server/src/backup-window.js 的 evaluateAutoBackupWindow 一致；
 * 页面拿不到系统相册文件时只能先展示这里给出的 eligible 状态。
 */

export type AutoBackupReason =
  | 'eligible'
  | 'disabled'
  | 'no_wifi'
  | 'wifi_not_allowed'
  | 'wifi_unknown'
  | 'not_charging'
  | 'out_of_window';

export interface AutoBackupWindowConfig {
  enabled?: boolean;
  requireWifi?: boolean;
  wifiNames?: readonly string[] | null;
  requireCharging?: boolean;
  daysOfWeek?: readonly number[] | null;
  windowStartMinute?: number | null;
  windowEndMinute?: number | null;
  lastRunAt?: number | null;
}

export interface AutoBackupContext {
  now?: number;
  networkType?: string;
  wifiName?: string | null;
  charging?: boolean;
}

export interface AutoBackupEvaluation {
  ok: boolean;
  reason: AutoBackupReason;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function evaluateBackupWindow(
  cfg: AutoBackupWindowConfig | null | undefined,
  context: AutoBackupContext = {},
): AutoBackupEvaluation {
  const c: AutoBackupWindowConfig = cfg ?? {};

  if (c.enabled !== true) return { ok: false, reason: 'disabled' };

  if (c.requireWifi === true && context.networkType !== 'wifi') {
    return { ok: false, reason: 'no_wifi' };
  }

  // 白名单非空就生效（不依赖 requireWifi）；拿不到 Wi-Fi 名时不能当作“没限制”。
  const wifiNames: readonly string[] = Array.isArray(c.wifiNames) ? c.wifiNames : [];
  if (wifiNames.length > 0) {
    const wifiName = context.wifiName;
    if (typeof wifiName !== 'string' || wifiName.length === 0) {
      return { ok: false, reason: 'wifi_unknown' };
    }
    if (!wifiNames.includes(wifiName)) return { ok: false, reason: 'wifi_not_allowed' };
  }

  if (c.requireCharging === true && context.charging !== true) {
    return { ok: false, reason: 'not_charging' };
  }

  const now = isFiniteNumber(context.now) ? context.now : Date.now();
  const at = new Date(now);

  const daysOfWeek: readonly number[] = Array.isArray(c.daysOfWeek) ? c.daysOfWeek : [];
  if (daysOfWeek.length > 0 && !daysOfWeek.includes(at.getDay())) {
    return { ok: false, reason: 'out_of_window' };
  }

  const rawStart = c.windowStartMinute;
  const rawEnd = c.windowEndMinute;
  const hasStart = isFiniteNumber(rawStart);
  const hasEnd = isFiniteNumber(rawEnd);
  if (hasStart || hasEnd) {
    const start = hasStart ? rawStart : 0;
    const end = hasEnd ? rawEnd : 24 * 60;
    const minute = at.getHours() * 60 + at.getMinutes();
    const inWindow = start <= end
      ? minute >= start && minute < end
      : minute >= start || minute < end;
    if (!inWindow) return { ok: false, reason: 'out_of_window' };
  }

  return { ok: true, reason: 'eligible' };
}

export function shouldAutoCheck(
  cfg: AutoBackupWindowConfig | null | undefined,
  context: AutoBackupContext = {},
): boolean {
  return evaluateBackupWindow(cfg, context).ok;
}

/** 自动备份检查的最小“本地文件”形状（与 server check 的 files[] 兼容）。 */
export interface AutoBackupLocalFile {
  name: string;
  size: number;
  mtime: number;
  localId?: string;
  sha256?: string;
  relativePath?: string;
  type?: string;
}

export interface AutoBackupUploadItem {
  name: string;
  size: number;
  mtime: number;
  localId?: string;
}

export interface AutoBackupCheckResponse {
  toUpload?: readonly AutoBackupUploadItem[];
  skipped?: number;
  runId?: string;
}

export interface AutoBackupReportFailure {
  name: string;
  error: string;
}

export interface AutoBackupReportBody {
  runId: string;
  uploaded: number;
  skipped: number;
  bytes: number;
  failed: readonly AutoBackupReportFailure[];
}

export interface AutoBackupRunnerDeps {
  loadConfig(): Promise<AutoBackupWindowConfig> | AutoBackupWindowConfig;
  listLocalFiles(): Promise<readonly AutoBackupLocalFile[]> | readonly AutoBackupLocalFile[];
  check(files: readonly AutoBackupLocalFile[]): Promise<AutoBackupCheckResponse>;
  upload?(item: AutoBackupUploadItem, runId: string): Promise<number>;
  report(body: AutoBackupReportBody): Promise<unknown>;
  now(): number;
  io?: { info?(message: string): void; warn?(message: string): void };
  cooldownMs?: number;
}

export type AutoBackupRunStatus =
  | 'ineligible'
  | 'recent'
  | 'empty'
  | 'checked'
  | 'reported'
  | 'error'
  | 'busy';

export interface AutoBackupRunResult {
  status: AutoBackupRunStatus;
  evaluation?: AutoBackupEvaluation;
  runId?: string;
  toUpload?: number;
  uploaded?: number;
  skipped?: number;
  bytes?: number;
  error?: string;
}

export interface AutoBackupRunner {
  run(context?: AutoBackupContext): Promise<AutoBackupRunResult>;
  lastAttemptAt(): number;
}

/** 两次自动检查之间的默认冷却，避免 15s 轮询反复创建空 run。 */
export const AUTO_BACKUP_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * 只补新增的自动备份 runner：
 *   条件不满足 -> ineligible；
 *   刚跑过 / 冷却中 -> recent；
 *   本地没有文件 -> empty；
 *   先 check(files) 得到 toUpload（服务端已跳过已上传的），全部成功上传后 report。
 * 不提供 upload 时只做 check 并返回待上传数量，不改任何状态。
 */
export function createAutoBackupRunner(deps: AutoBackupRunnerDeps): AutoBackupRunner {
  const cooldownMs = deps.cooldownMs ?? AUTO_BACKUP_COOLDOWN_MS;
  let lastAttempt = 0;
  let busy = false;

  async function run(context: AutoBackupContext = {}): Promise<AutoBackupRunResult> {
    if (busy) return { status: 'busy' };
    busy = true;
    let evaluation: AutoBackupEvaluation | undefined;
    try {
      const cfg = await deps.loadConfig();
      const now = deps.now();
      evaluation = evaluateBackupWindow(cfg, { ...context, now });
      if (!evaluation.ok) return { status: 'ineligible', evaluation };

      const lastRunAt = isFiniteNumber(cfg.lastRunAt) ? cfg.lastRunAt : null;
      if (now - lastAttempt < cooldownMs) return { status: 'recent', evaluation };
      if (lastRunAt !== null && now - lastRunAt < cooldownMs) return { status: 'recent', evaluation };
      lastAttempt = now;

      const files = [...(await deps.listLocalFiles())];
      if (!files.length) return { status: 'empty', evaluation };

      const checked = await deps.check(files);
      const toUpload = checked.toUpload ?? [];
      const skipped = typeof checked.skipped === 'number'
        ? checked.skipped
        : Math.max(0, files.length - toUpload.length);

      if (!toUpload.length) {
        return {
          status: 'checked',
          evaluation,
          ...(checked.runId ? { runId: checked.runId } : {}),
          toUpload: 0,
          skipped,
        };
      }
      if (!deps.upload) {
        return {
          status: 'checked',
          evaluation,
          ...(checked.runId ? { runId: checked.runId } : {}),
          toUpload: toUpload.length,
          skipped,
        };
      }
      if (!checked.runId) return { status: 'error', evaluation, error: 'check 未返回 runId' };

      let uploaded = 0;
      let bytes = 0;
      const failed: AutoBackupReportFailure[] = [];
      for (const item of toUpload) {
        try {
          const written = await deps.upload(item, checked.runId);
          uploaded += 1;
          bytes += isFiniteNumber(written) && written > 0 ? written : 0;
        } catch (err) {
          failed.push({ name: item.name, error: err instanceof Error ? err.message : String(err) });
        }
      }
      await deps.report({ runId: checked.runId, uploaded, skipped, bytes, failed });
      deps.io?.info?.(`自动备份完成：新增 ${uploaded} 个，跳过 ${skipped} 个`);
      return {
        status: 'reported',
        evaluation,
        runId: checked.runId,
        toUpload: toUpload.length,
        uploaded,
        skipped,
        bytes,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.io?.warn?.(`自动备份检查失败：${message}`);
      return { status: 'error', ...(evaluation ? { evaluation } : {}), error: message };
    } finally {
      busy = false;
    }
  }

  return { run, lastAttemptAt: () => lastAttempt };
}
