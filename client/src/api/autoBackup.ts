import type { HttpAdapter, HttpMethod } from './http';
import { normalizeBaseUrl } from './http';

export interface AutoBackupConfig {
  enabled: boolean;
  wifiNames: string[];
  requireCharging: boolean;
  requireWifi: boolean;
  windowStartMinute: number | null;
  windowEndMinute: number | null;
  daysOfWeek: number[] | null;
  includeVideos: boolean;
  includeImages: boolean;
  includeScreenshots: boolean;
  maxFileBytes: number | null;
  targetDir: string;
  lastRunAt: number | null;
  lastResult: unknown;
  [key: string]: unknown;
}
export interface BackupRuns { runs?: unknown[]; devices?: unknown[]; [key: string]: unknown }
export interface AutoBackupEligibility { ok: boolean; reason: string; [key: string]: unknown }
export interface AutoBackupEligibleResult { ok: boolean; evaluation: AutoBackupEligibility; checkedAt: number; [key: string]: unknown }
export interface AutoBackupEligibilityQuery { networkType?: string; wifiName?: string | null; charging?: boolean; now?: number }

/** Authenticated client facade for the incremental-backup REST API. */
export class AutoBackupApi {
  private readonly baseUrl: string;
  constructor(baseUrl: string, private readonly http: HttpAdapter, private readonly token: string) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
  }
  private async request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const response = await this.http.send({ method, url: `${this.baseUrl}${path}`, headers: { authorization: `Bearer ${this.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), timeoutMs: 30_000 });
    let data: unknown;
    try { data = JSON.parse(response.text); } catch { throw new Error('NAS 返回了无法识别的数据'); }
    if (response.status < 200 || response.status >= 300) {
      const error = data as { error?: string; message?: string };
      throw new Error(error.error || error.message || `请求失败（HTTP ${response.status}）`);
    }
    return data as T;
  }
  config(): Promise<AutoBackupConfig> { return this.request('GET', '/api/v1/backup/config'); }
  eligible(context: AutoBackupEligibilityQuery = {}): Promise<AutoBackupEligibleResult> {
    const parts: string[] = [];
    if (context.networkType !== undefined) parts.push(`networkType=${encodeURIComponent(context.networkType)}`);
    if (context.wifiName !== undefined && context.wifiName !== null) parts.push(`wifiName=${encodeURIComponent(context.wifiName)}`);
    if (context.charging !== undefined) parts.push(`charging=${context.charging ? 'true' : 'false'}`);
    if (context.now !== undefined) parts.push(`now=${Math.floor(context.now)}`);
    const query = parts.length ? `?${parts.join('&')}` : '';
    return this.request('GET', `/api/v1/backup/eligible${query}`);
  }
  saveConfig(patch: Partial<AutoBackupConfig>): Promise<AutoBackupConfig> { return this.request('PUT', '/api/v1/backup/config', patch); }
  check<T = unknown>(files: unknown[], deviceId?: string): Promise<T> { return this.request('POST', '/api/v1/backup/check', { files, deviceId }); }
  report<T = unknown>(body: unknown): Promise<T> { return this.request('POST', '/api/v1/backup/report', body); }
  runs(limit = 20, days = 30): Promise<BackupRuns> { return this.request('GET', `/api/v1/backup/runs?limit=${Math.max(1, Math.min(100, Math.floor(limit)))}&days=${Math.max(1, Math.floor(days))}`); }
  stats(): Promise<BackupRuns> { return this.request('GET', '/api/v1/backup/stats'); }
}
