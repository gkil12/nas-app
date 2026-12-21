import type { HttpAdapter, HttpMethod } from './http';
import { normalizeBaseUrl } from './http';

export interface OpsHealth {
  ok: boolean;
  service: string;
  version: string;
  serverTime: number;
  uptimeSec: number;
  status?: string;
  disk?: OpsDisk;
  usage?: OpsUsage;
  alerts?: OpsAlert[];
}

export interface OpsDisk {
  total: number | null;
  free: number | null;
  used: number | null;
  usedPercent: number | null;
}

export interface OpsAlert {
  code: string;
  severity: string;
  message: string;
  count?: number;
}

export interface OpsMemberUsage {
  id: string;
  name: string;
  builtin: boolean;
  quotaBytes: number | null;
  quotaConfigured: boolean;
  files: number;
  fileBytes: number;
  tempBytes: number;
  trashBytes: number;
  usedBytes: number;
  freeBytes: number | null;
  usedPercent: number | null;
  overQuota: boolean;
}

export interface OpsStats {
  files: number;
  bytes: number;
  openUploads: number;
  space: { totalBytes: number | null; freeBytes: number | null };
  roots: Array<{ virtual: string; label: string }>;
}

export interface OpsUsage {
  files?: number;
  bytes?: number;
  openUploads?: number;
  space?: { totalBytes: number | null; freeBytes: number | null };
  uploads?: { open: number; tempBytes: number };
  trash?: { count: number; bytes: number };
  members?: OpsMemberUsage[];
  topExtensions?: Array<{ ext: string; count: number; bytes: number }>;
  byDevice?: Array<{ deviceId?: string; name?: string; platform?: string; count: number; bytes: number }>;
  tokens?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OpsWeeklyReport {
  period?: { from: number; to: number };
  stats?: { count: number; bytes: number; prevCount: number; prevBytes: number; countGrowthPct: number | null };
  daily?: Array<{ date: string; count: number; bytes: number }>;
  alerts?: OpsAlert[];
  audit?: { count: number; byAction?: Record<string, number> };
  [key: string]: unknown;
}

/** 管理员运维数据 API。 */
export class OpsApi {
  private readonly baseUrl: string;
  constructor(baseUrl: string, private readonly http: HttpAdapter, private readonly token: string) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
  }

  private async get<T>(path: string): Promise<T> {
    const response = await this.http.send({ method: 'GET' as HttpMethod, url: `${this.baseUrl}${path}`, headers: { authorization: `Bearer ${this.token}` }, timeoutMs: 15_000 });
    let data: unknown;
    try { data = JSON.parse(response.text); } catch { throw new Error('NAS 返回了无法识别的数据'); }
    if (response.status < 200 || response.status >= 300) {
      const error = data as { error?: string; message?: string };
      throw new Error(error.error || error.message || `请求失败（HTTP ${response.status}）`);
    }
    return data as T;
  }

  health(): Promise<OpsHealth> { return this.get('/api/v1/ops/health'); }
  usage(): Promise<OpsUsage> { return this.get('/api/v1/admin/usage'); }
  weeklyReport(): Promise<OpsWeeklyReport> { return this.get('/api/v1/ops/weekly-report'); }
  snapshots<T = unknown>(): Promise<T> { return this.get('/api/v1/ops/snapshots'); }
  snapshotBaseline<T = unknown>(): Promise<T> { return this.get('/api/v1/ops/snapshots/baseline'); }
}
