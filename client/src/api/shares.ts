/**
 * 持久分享（管理员）。和 NasClient 使用同一个 HTTP 适配器与鉴权模式。
 * 服务端合同见 server/src/features-shares.js（单路径；不提交服务端不认识的字段）。
 */
import type { HttpAdapter, HttpMethod } from './http';
import { normalizeBaseUrl } from './http';
import { NasError, describeThrown, short } from './errors';
import { classify } from '../shared/retry';

export type ShareStatus = 'active' | 'revoked' | 'expired' | 'exhausted' | 'unknown';

/** 访问记录：GET /api/v1/shares/:id 的 visits，最近 50 条（成功与失败请求都记）。 */
export interface ShareVisit {
  id?: string;
  at?: string | number | null;
  visitedAt?: string | number | null;
  ip?: string | null;
  ipAddress?: string | null;
  action?: string | null;
  path?: string | null;
  result?: string | null;
  ok?: boolean;
  code?: string | null;
  [key: string]: unknown;
}

export interface ShareLink {
  id: string;
  token: string;
  name?: string;
  /** 列表/详情归一化后总是单元素数组；保留数组形状以兼容共享视图。 */
  paths: string[];
  expiresAt: string | number | null;
  hasPassword: boolean;
  allowDownload: boolean;
  allowUpload: boolean;
  allowList: boolean;
  maxAccess: number | null;
  accessCount: number;
  createdAt: string | number | null;
  updatedAt?: string | number | null;
  revokedAt: string | number | null;
  /** 最近一次通过访问校验的时间；从未成功访问时为 null。 */
  lastAccessAt?: string | number | null;
  visits?: ShareVisit[];
  logs?: ShareVisit[];
}

/** 设 null 表示永不过期；自定义时间以毫秒时间戳提交，匹配服务端 expires_at INTEGER。 */
export interface ShareCreateInput {
  path: string;
  name?: string;
  accessCode?: string;
  expiresAt?: number | null;
  maxAccess?: number | null;
  allowDownload?: boolean;
  allowUpload?: boolean;
  allowList?: boolean;
}

/** 字段缺省表示不改；accessCode: '' 表示清除访问码，非空表示替换访问码。 */
export interface ShareUpdateInput {
  path?: string;
  name?: string;
  accessCode?: string;
  expiresAt?: number | null;
  maxAccess?: number | null;
  allowDownload?: boolean;
  allowUpload?: boolean;
  allowList?: boolean;
}

type RawRecord = Record<string, unknown>;

function recordOf(value: unknown): RawRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RawRecord) : {};
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeShare(raw: unknown): ShareLink {
  const r = recordOf(raw);
  const path = typeof r.path === 'string' ? r.path : '';
  const name = typeof r.name === 'string' ? r.name : '';
  const expiresAt = (r.expiresAt ?? r.expires_at ?? null) as string | number | null;
  const visitsRaw = r.visits ?? r.logs;
  const visits = Array.isArray(visitsRaw) ? (visitsRaw as ShareVisit[]) : undefined;
  return {
    id: String(r.id ?? ''),
    token: typeof r.token === 'string' ? r.token : '',
    name,
    paths: path ? [path] : [],
    expiresAt,
    hasPassword: r.hasPassword !== undefined ? Boolean(r.hasPassword) : Boolean(r.access_code_hash ?? r.accessCode),
    allowDownload: boolOr(r.allowDownload ?? r.allow_download, true),
    allowUpload: boolOr(r.allowUpload ?? r.allow_upload, false),
    allowList: boolOr(r.allowList ?? r.allow_list, true),
    maxAccess: numberOrNull(r.maxAccess ?? r.max_access),
    accessCount: numberOrNull(r.accessCount ?? r.access_count) ?? 0,
    createdAt: (r.createdAt ?? r.created_at ?? r.created ?? null) as string | number | null,
    updatedAt: (r.updatedAt ?? r.updated_at ?? null) as string | number | null,
    revokedAt: (r.revokedAt ?? r.revoked_at ?? null) as string | number | null,
    lastAccessAt: (r.lastAccessAt ?? r.last_access_at ?? null) as string | number | null,
    ...(visits ? { visits } : {}),
  };
}

/** 列表响应兼容 { shares } 或直接数组。 */
export function normalizeShareList(raw: unknown): ShareLink[] {
  const box = recordOf(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(box.shares) ? box.shares : [];
  return list.filter((x) => x && typeof x === 'object').map(normalizeShare);
}

function unwrapShare(raw: unknown): ShareLink {
  const box = recordOf(raw);
  return normalizeShare(box.share ?? box.data ?? raw);
}

export interface ShareClientOptions {
  baseUrl: string;
  http: HttpAdapter;
  token?: string;
}

export class ShareClient {
  private readonly baseUrl: string;
  private readonly http: HttpAdapter;
  private readonly token: string;

  constructor(options: ShareClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.http = options.http;
    this.token = options.token ?? '';
  }

  private async request<T>(method: HttpMethod, path: string, body?: object): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';

    let res;
    try {
      res = await this.http.send({
        method,
        url: `${this.baseUrl}${path}`,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs: 30_000,
      });
    } catch (e) {
      const msg = describeThrown(e);
      const code = /abort|timeout|超时/i.test(msg) ? 'TIMEOUT' : 'NETWORK';
      throw NasError.local(code, `连不上 ${this.baseUrl}：${msg}`, this.baseUrl, msg);
    }

    if (res.status >= 200 && res.status < 300) {
      if (!res.text || res.text.trim() === '') return undefined as T;
      try {
        return JSON.parse(res.text) as T;
      } catch {
        throw new NasError(classify(res.status, 'BAD_JSON', '服务端返回的不是合法 JSON'), this.baseUrl, short(res.text));
      }
    }

    let code = '';
    let message = '';
    if (res.text?.trim()) {
      try {
        const parsed = recordOf(JSON.parse(res.text));
        code = String(parsed.code ?? '');
        message = String(parsed.error ?? parsed.message ?? '');
      } catch {
        if (!(res.headers['content-type'] ?? '').includes('json')) {
          message = `服务端返回了非 JSON 响应（HTTP ${res.status}），请检查 NAS 服务地址`;
        }
      }
    }
    throw new NasError(classify(res.status, code, message || `HTTP ${res.status}`), this.baseUrl, short(res.text ?? ''));
  }

  async listShares(): Promise<ShareLink[]> {
    return normalizeShareList(await this.request<unknown>('GET', '/api/v1/shares'));
  }

  async getShare(id: string): Promise<ShareLink> {
    return unwrapShare(await this.request<unknown>('GET', `/api/v1/shares/${encodeURIComponent(id)}`));
  }

  async createShare(input: ShareCreateInput): Promise<ShareLink> {
    return unwrapShare(await this.request<unknown>('POST', '/api/v1/shares', input));
  }

  async updateShare(id: string, input: ShareUpdateInput): Promise<ShareLink> {
    return unwrapShare(await this.request<unknown>('PATCH', `/api/v1/shares/${encodeURIComponent(id)}`, input));
  }

  /** 持久分享的现行撤销语义是 PATCH revoked:true，由服务端写 revoked_at。 */
  async revokeShare(id: string): Promise<ShareLink> {
    return unwrapShare(await this.request<unknown>('PATCH', `/api/v1/shares/${encodeURIComponent(id)}`, { revoked: true }));
  }

  async deleteShare(id: string): Promise<void> {
    await this.request<unknown>('DELETE', `/api/v1/shares/${encodeURIComponent(id)}`);
  }
}

/** 用当前已连接 NAS 的基址与服务端下发的 token 生成公开的浏览器分享页。
 * 网页入口是 GET /s/:token（可输入访问码、浏览目录、下载文件）；JSON API 仍是 /api/v1/share/:token。 */
export function buildShareUrl(token: string, base?: string): string {
  const root = (base ? normalizeBaseUrl(base) : '').replace(/\/+$/, '');
  return `${root}/s/${encodeURIComponent(token.trim())}`;
}

/** 给分享页链接加可选的访问码查询参数（公开接口同时支持 ?code= 和 x-share-code）。 */
export function withShareCode(token: string, code: string, base?: string): string {
  const url = buildShareUrl(token, base);
  return code.trim() ? `${url}?code=${encodeURIComponent(code.trim())}` : url;
}
