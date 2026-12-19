import { normalizeBaseUrl, type HttpAdapter, type HttpMethod } from './http';

export type GuestCategory = 'other' | 'photography' | 'baby' | 'travel' | 'project' | 'wedding';
export type GuestTheme = 'minimal' | 'nature' | 'warm' | 'wedding';
export type GuestCollectionStatus = 'open' | 'closed';

export interface GuestCollection {
  id: string;
  slug: string;
  title: string;
  subtitle: string;
  description: string;
  recipientName: string;
  category: GuestCategory;
  theme: GuestTheme;
  expiresAt: string | null;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  acceptedExtensions: string[];
  status: GuestCollectionStatus;
  allowFolders: boolean;
  requiresCode: boolean;
  storagePath: string;
  archivePath: string | null;
  archiveTemplate: string;
  archiveEnabled: boolean;
  createdAt: string;
  fileCount: number;
  totalBytes: number;
  uploadingCount: number;
  archivedCount: number;
  archivedBytes: number;
}

export interface GuestUpload {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  status: 'ready' | 'uploading' | 'finalizing' | 'complete';
  createdAt: string;
  completedAt: string | null;
  storedName?: string;
  archivedAt?: string;
  archivedPath?: string;
}

export interface GuestCollectionDraft {
  title: string;
  recipientName?: string;
  description?: string;
  category?: GuestCategory;
  theme?: GuestTheme;
  accessCode?: string;
  expiresAt?: string | null;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  acceptedExtensions?: string[];
  allowFolders?: boolean;
  archiveTemplate?: string;
}

export interface GuestCollectionChanges extends Partial<GuestCollectionDraft> {
  status?: GuestCollectionStatus;
}

export interface GuestStorageSummary {
  storage: { available: boolean; totalBytes: number; freeBytes: number };
  summary: {
    collectionCount: number;
    fileCount: number;
    totalBytes: number;
    archivedBytes: number;
    uploadingCount: number;
  };
}

export interface GuestShareOriginOptions {
  isH5: boolean;
  browserOrigin?: string;
  wanUrl?: string;
  lastGoodUrl?: string;
  lanUrl?: string;
}

export function guestShareOrigin(options: GuestShareOriginOptions): string {
  const candidates = options.isH5
    ? [options.browserOrigin]
    : [options.wanUrl, options.lastGoodUrl, options.lanUrl];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    try {
      return new URL(normalizeBaseUrl(candidate)).origin;
    } catch {
      // Ignore malformed fallback addresses and try the next configured address.
    }
  }
  return '';
}

export interface GuestInboxClientOptions {
  baseUrl: string;
  http: HttpAdapter;
  token?: string;
}

export class GuestInboxClient {
  readonly baseUrl: string;
  private readonly http: HttpAdapter;
  private readonly token: string;

  constructor(options: GuestInboxClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.http = options.http;
    this.token = options.token ?? '';
  }

  withToken(token: string): GuestInboxClient {
    return new GuestInboxClient({ baseUrl: this.baseUrl, http: this.http, token });
  }

  private async request<T>(method: HttpMethod, path: string, body?: unknown, auth = true): Promise<T> {
    const headers: Record<string, string> = {};
    if (auth && this.token) headers.authorization = `Bearer ${this.token}`;
    const response = await this.http.send({
      method,
      url: `${this.baseUrl}${path}`,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: 30_000,
    });
    let parsed: unknown = null;
    if (response.text.trim()) {
      try {
        parsed = JSON.parse(response.text);
      } catch {
        if (response.status >= 200 && response.status < 300) {
          throw new Error('拾光服务返回了无法识别的数据');
        }
      }
    }
    if (response.status < 200 || response.status >= 300) {
      const error = parsed as { error?: string; message?: string } | null;
      const message = error?.error || error?.message || `拾光服务请求失败（HTTP ${response.status}）`;
      throw Object.assign(new Error(message), { status: response.status });
    }
    return parsed as T;
  }

  async listCollections(): Promise<GuestCollection[]> {
    return (await this.request<{ collections: GuestCollection[] }>('GET', '/api/v1/guest-inbox/admin/collections')).collections;
  }

  async createCollection(draft: GuestCollectionDraft): Promise<GuestCollection> {
    return (await this.request<{ collection: GuestCollection }>('POST', '/api/v1/guest-inbox/admin/collections', draft)).collection;
  }

  async updateCollection(id: string, changes: GuestCollectionChanges): Promise<GuestCollection> {
    return (
      await this.request<{ collection: GuestCollection }>(
        'PATCH',
        `/api/v1/guest-inbox/admin/collections/${encodeURIComponent(id)}`,
        changes,
      )
    ).collection;
  }

  async listFiles(id: string): Promise<GuestUpload[]> {
    return (
      await this.request<{ files: GuestUpload[] }>(
        'GET',
        `/api/v1/guest-inbox/admin/collections/${encodeURIComponent(id)}/files`,
      )
    ).files;
  }

  archive(id: string, storagePath: string): Promise<{ collection: GuestCollection; moved: number }> {
    return this.request('POST', `/api/v1/guest-inbox/admin/collections/${encodeURIComponent(id)}/archive`, { storagePath });
  }

  revokeSessions(id: string): Promise<{ ok: boolean; revokedCount: number }> {
    return this.request('POST', `/api/v1/guest-inbox/admin/collections/${encodeURIComponent(id)}/revoke-sessions`);
  }

  storage(): Promise<GuestStorageSummary> {
    return this.request('GET', '/api/v1/guest-inbox/admin/storage');
  }
}
