import {
  buildQuery,
  normalizeBaseUrl,
  type BinaryBody,
  type HttpAdapter,
  type HttpMethod,
} from './http';
import { NasError, short } from './errors';
import { classify } from '../shared/retry';
import { bytesToDataUrl } from '../shared/base64';
import type {
  CompleteUploadResponse,
  CreateTokenResponse,
  DeleteFileResponse,
  DeviceListResponse,
  DeviceTokenUpdateResponse,
  DuplicatesResolveResponse,
  DuplicatesResponse,
  FsListResponse,
  FsMkdirResponse,
  FsMoveResponse,
  FsStatResponse,
  HashLookupResponse,
  InitUploadRequest,
  InitUploadResponse,
  ListFilesResponse,
  MediaTicket,
  PingResponse,
  PhotoDirectoryResponse,
  PhotoImage,
  PhotoStatusResponse,
  PurgeTokenResponse,
  PurgeTrashResponse,
  PutChunkResponse,
  RecentResponse,
  RestoreTokenResponse,
  RestoreTrashResponse,
  RevokeTokenResponse,
  RotateTokenResponse,
  SearchResponse,
  ServerSettings,
  StatsResponse,
  TokenListResponse,
  TrashListResponse,
  TrendResponse,
  UploadStatusResponse,
  UserListResponse,
  UserMutationResponse,
  DeleteUserResponse,
  ConflictPolicy,
  DedupMode,
  AdminLoginResponse,
  AdminLogoutResponse,
  AdminPasswordResponse,
  AdminStatusResponse,
  FamilyConfigPutResponse,
  FamilyConfigResponse,
  FamilyInfoResponse,
  MemberDirsResponse,
  MyDirsResponse,
  InviteCreateResponse,
  InviteListResponse,
  InviteRedeemResponse,
} from './types';

export interface NasClientOptions {
  baseUrl: string;
  token: string;
  http: HttpAdapter;
  /** 单次请求超时。ping 会单独用更短的 */
  timeoutMs?: number;
}

/**
 * NAS 服务端客户端。
 *
 * 每个实例绑定同一档案；连接层确认线路变化后，后续请求跟随新地址。
 * 这样这个类只有一个职责——把一个请求发出去并把响应翻译成类型化的结果。
 */
export class NasClient {
  private route: string;
  get baseUrl(): string { return this.route; }

  /** 只由连接层在同一档案内调用。已发出的请求不重放。 */
  switchRoute(url: string): void {
    const next = normalizeBaseUrl(url);
    if (next !== this.route) this.mediaReads.clear();
    this.route = next;
  }
  // 只复用同一客户端尚未完成的只读请求。响应结束后不留存二进制或目录。
  private readonly mediaReads = new Map<string, Promise<unknown>>();
  private shareRead<T>(key: string, read: () => Promise<T>): Promise<T> {
    const existing = this.mediaReads.get(key);
    if (existing) return existing as Promise<T>;
    const pending = read().finally(() => {
      if (this.mediaReads.get(key) === pending) this.mediaReads.delete(key);
    });
    this.mediaReads.set(key, pending);
    return pending;
  }
  private readonly token: string;
  private readonly http: HttpAdapter;
  private readonly timeoutMs: number;

  constructor(options: NasClientOptions) {
    this.route = normalizeBaseUrl(options.baseUrl);
    this.token = options.token;
    this.http = options.http;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  get adapterName(): string {
    return this.http.name;
  }

  private async request<T>(
    method: HttpMethod,
    path: string,
    options: {
      query?: Record<string, string | number | undefined | null>;
      body?: unknown;
      binary?: BinaryBody;
      timeoutMs?: number;
      signal?: AbortSignal;
      /** ping 不鉴权，其余一律带令牌 */
      noAuth?: boolean;
    } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}${buildQuery(options.query ?? {})}`;
    const headers: Record<string, string> = {};
    if (!options.noAuth) headers.authorization = `Bearer ${this.token}`;

    let res;
    try {
      res = await this.http.send({
        method,
        url,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        binary: options.binary,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        signal: options.signal,
      });
    } catch (e) {
      // 连接层失败：DNS、拒绝连接、TLS、超时。status 记 0
      const msg = e instanceof Error ? e.message : String(e);
      const aborted = options.signal?.aborted === true;
      const code = aborted ? 'CANCELED' : /abort|timeout|超时/i.test(msg) ? 'TIMEOUT' : 'NETWORK';
      throw NasError.local(code, aborted ? '请求已取消' : `连不上 ${this.baseUrl}：${msg}`, this.baseUrl, msg);
    }

    if (res.status >= 200 && res.status < 300) {
      if (res.text.trim() === '') return undefined as T;
      try {
        return JSON.parse(res.text) as T;
      } catch {
        throw new NasError(
          classify(res.status, 'BAD_JSON', '服务端返回的不是合法 JSON'),
          this.baseUrl,
          short(res.text),
        );
      }
    }

    // 错误路径：先尝试解析服务端标准错误体 { error, code }
    let code = '';
    let message = '';
    const contentType = res.headers['content-type'] ?? '';
    if (res.text.trim()) {
      try {
        const parsed = JSON.parse(res.text) as { error?: string; code?: string; message?: string };
        code = parsed.code ?? '';
        message = parsed.error ?? parsed.message ?? '';
      } catch {
        // 反代返回 HTML（登录页、502 页面）是最常见的情况，必须给出可行动提示
        if (!contentType.includes('json')) {
          code = 'NOT_JSON';
          message = `服务端返回了非 JSON 响应（HTTP ${res.status}）——通常是反向代理拦下了请求，或地址指向了 DSM 而不是本服务`;
        }
      }
    }

    throw new NasError(
      classify(res.status, code, message || `HTTP ${res.status}`),
      this.baseUrl,
      short(res.text),
    );
  }

  // —— 系统 ——

  /** 连通性与能力协商。不鉴权，用短超时，双击探测内网/公网时靠它 */
  ping(timeoutMs = 5000, signal?: AbortSignal): Promise<PingResponse> {
    return this.request<PingResponse>('GET', '/api/v1/ping', { noAuth: true, timeoutMs, signal });
  }

  stats(): Promise<StatsResponse> {
    return this.request<StatsResponse>('GET', '/api/v1/stats');
  }

  /** 近 N 天的上传趋势。服务端已把空白的日期补 0，客户端直接画 */
  statsTrend(days = 30): Promise<TrendResponse> {
    return this.request<TrendResponse>('GET', '/api/v1/stats/trend', {
      query: { days: Math.min(Math.max(Math.floor(days), 1), 365) },
    });
  }

  recent(): Promise<RecentResponse> {
    return this.request<RecentResponse>('GET', '/api/v1/fs/recent');
  }

  photoStatus(): Promise<PhotoStatusResponse> {
    return this.request<PhotoStatusResponse>('GET', '/api/v1/photos/status');
  }

  /**
   * 列一层目录；`deep` 连子目录一起数。
   *
   * 相册卡需要「这个相册一共几张」，而后台默认按 `年/月` 分层落盘
   * （`resolveSubdir` 的 date 规则），只数一层会显示 0 张 —— 平板真机验收撞到过。
   */
  photoDirectory(path?: string, options: { deep?: boolean } = {}): Promise<PhotoDirectoryResponse> {
    const query: Record<string, string> = {};
    if (path !== undefined) query.path = path;
    if (options.deep) query.deep = '1';
    return this.shareRead('dir' + buildQuery(query), () =>
      this.request<PhotoDirectoryResponse>('GET', '/api/v1/photos/dir', { query }));
  }

  photoThumbnail(path: string, size: 'small' | 'medium' | 'large' = 'small'): Promise<PhotoImage> {
    return this.shareRead(`${size}:${path}`, async () => {
      const result = await this.requestBinary('/api/v1/photos/thumb', { path, size });
      return { ...result, dataUrl: bytesToDataUrl(new Uint8Array(result.bytes), result.contentType) };
    });
  }

  private async requestBinary(path: string, query: Record<string, string>): Promise<Omit<PhotoImage, 'dataUrl'>> {
    const url = `${this.baseUrl}${path}${buildQuery(query)}`;
    try {
      const response = await this.http.send({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${this.token}` },
        timeoutMs: this.timeoutMs,
        responseType: 'arraybuffer',
      });
      if (response.status < 200 || response.status >= 300 || !response.binary) {
        const message = `NAS 照片读取失败（HTTP ${response.status || '无响应'}）`;
        throw new NasError(classify(response.status, 'PHOTO_MEDIA', message), this.baseUrl, message);
      }
      return {
        bytes: response.binary,
        contentType: response.headers['content-type']?.split(';')[0] || 'application/octet-stream',
      };
    } catch (e) {
      if (e instanceof NasError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      throw NasError.local('NETWORK', `无法读取 NAS 照片：${message}`, this.baseUrl, message);
    }
  }

  // —— 目录 ——

  listDir(path?: string, signal?: AbortSignal): Promise<FsListResponse> {
    return this.request<FsListResponse>('GET', '/api/v1/fs/list', {
      query: { path },
      signal,
      // 大目录（上万条目）服务端要逐个 lstat，给足时间
      timeoutMs: 60_000,
    });
  }

  statPath(path: string, signal?: AbortSignal): Promise<FsStatResponse> {
    return this.request<FsStatResponse>('GET', '/api/v1/fs/stat', { query: { path }, signal });
  }

  mkdir(parent: string, name: string): Promise<FsMkdirResponse> {
    return this.request<FsMkdirResponse>('POST', '/api/v1/fs/mkdir', { body: { parent, name } });
  }

  /** 原名移动到已存在目录。同名冲突由服务端拒绝，不覆盖目标。 */
  moveFile(path: string, parent: string): Promise<FsMoveResponse> {
    return this.request<FsMoveResponse>('POST', '/api/v1/fs/move', {
      body: { path, parent },
      timeoutMs: 10 * 60_000,
    });
  }

  /** 批量移动；服务端若尚未提供该路由，调用方会显示原始错误。 */
  batchMoveFiles(paths: string[], parent: string): Promise<{ ok: boolean; moved?: string[]; failed?: Array<{ path: string; message: string }> }> {
    return this.request('POST', '/api/v1/files/batch/move', {
      body: { paths, parent },
      timeoutMs: 10 * 60_000,
    });
  }

  /** 给一批文件添加或移除标签。标签持久化契约由服务端负责。 */
  updateFileTags(paths: string[], tags: string[], action: 'add' | 'remove'): Promise<{ ok: boolean; updated?: number }> {
    return this.request('POST', '/api/v1/files/tags', { body: { paths, tags, action } });
  }

  /** 文档预览地址；页面负责用 path 参数加载内容。 */
  previewFile(path: string): Promise<{ url?: string; contentType?: string }> {
    return this.request('GET', '/api/v1/files/preview', { query: { path } });
  }

  /**
   * 取一条播放直链。
   *
   * 这一条是**必须**的，不是优化：`<video>` / `<audio>` 的 `src` 只有一个 URL，
   * 标签上没有地方写 `Authorization` 头。把长期令牌拼进 URL 会让它进历史记录、
   * 日志和 Referer —— 所以服务端给的是 5 分钟有效、绑定签发者身份的签名链接。
   *
   * 返回的 `url` 是相对地址，这里就拼上 baseUrl：
   * 让每个调用方各拼一次，迟早会有一处忘掉或者拼错协议。
   */
  async mediaTicket(path: string, signal?: AbortSignal): Promise<MediaTicket> {
    const res = await this.request<MediaTicket>('GET', '/api/v1/media/ticket', { query: { path }, signal });
    return { ...res, url: res.url.startsWith('http') ? res.url : `${this.baseUrl}${res.url}` };
  }

  // —— 上传 ——

  /** 入队。返回 instant=true 就是秒传命中，一个字节都不用发 */
  initUpload(body: InitUploadRequest, signal?: AbortSignal): Promise<InitUploadResponse> {
    return this.request<InitUploadResponse>('POST', '/api/v1/uploads/init', { body, signal });
  }

  /** 上传单个分片。幂等：重传同一片就是覆盖写 */
  putChunk(
    uploadId: string,
    index: number,
    binary: BinaryBody,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<PutChunkResponse> {
    return this.request<PutChunkResponse>(
      'PUT',
      `/api/v1/uploads/${encodeURIComponent(uploadId)}/chunks/${index}`,
      { binary, signal, timeoutMs },
    );
  }

  /** 查询任务状态。App 冷启动恢复队列时用，重新拿回已收分片位图 */
  uploadStatus(uploadId: string): Promise<UploadStatusResponse> {
    return this.request<UploadStatusResponse>(
      'GET',
      `/api/v1/uploads/${encodeURIComponent(uploadId)}`,
    );
  }

  completeUpload(uploadId: string, signal?: AbortSignal): Promise<CompleteUploadResponse> {
    return this.request<CompleteUploadResponse>(
      'POST',
      `/api/v1/uploads/${encodeURIComponent(uploadId)}/complete`,
      { signal, timeoutMs: 180_000 }, // 服务端要边合并边算哈希，大文件很慢
    );
  }

  abortUpload(uploadId: string): Promise<{ ok: true; aborted: string }> {
    return this.request('DELETE', `/api/v1/uploads/${encodeURIComponent(uploadId)}`);
  }

  // —— 文件与设置 ——

  hashLookup(sha256: string): Promise<HashLookupResponse> {
    return this.request<HashLookupResponse>('GET', `/api/v1/files/hash/${encodeURIComponent(sha256)}`);
  }

  listFiles(
    path?: string,
    options: { limit?: number; offset?: number; q?: string } = {},
  ): Promise<ListFilesResponse> {
    return this.request<ListFilesResponse>('GET', '/api/v1/files', {
      query: { path, limit: options.limit, offset: options.offset, q: options.q },
    });
  }

  /** 跨根搜索。q / type / device 三者至少给一个；关键词至少 2 个字符，短词会被拒 */
  search(
    options: { q?: string; type?: string; device?: string; tag?: string; place?: string; from?: string | number; to?: string | number; limit?: number; offset?: number } = {},
  ): Promise<SearchResponse> {
    return this.request<SearchResponse>('GET', '/api/v1/search', {
      query: { q: options.q, type: options.type, device: options.device, tag: options.tag, place: options.place, from: options.from, to: options.to, limit: options.limit, offset: options.offset },
    });
  }

  deleteFile(path: string): Promise<DeleteFileResponse> {
    return this.request<DeleteFileResponse>('DELETE', '/api/v1/files', { query: { path } });
  }

  // —— 设备令牌（仅主令牌可用）——

  listTokens(): Promise<TokenListResponse> {
    return this.request<TokenListResponse>('GET', '/api/v1/tokens');
  }

  /** 签发新令牌。返回里的 token 是唯一一次能看到明文的机会。可指定归属成员与权限 */
  createToken(
    name: string,
    platform?: string,
    options: { userId?: string; scope?: string } = {},
  ): Promise<CreateTokenResponse> {
    return this.request<CreateTokenResponse>('POST', '/api/v1/tokens', {
      body: { name, platform, userId: options.userId, scope: options.scope },
    });
  }

  renameToken(id: string, name: string): Promise<DeviceTokenUpdateResponse> {
    return this.request<DeviceTokenUpdateResponse>('PATCH', `/api/v1/tokens/${encodeURIComponent(id)}`, {
      body: { name },
    });
  }

  /** 把一把令牌改归到某个成员名下（多用户隔离的归属调整） */
  setTokenUser(id: string, userId: string): Promise<DeviceTokenUpdateResponse> {
    return this.request<DeviceTokenUpdateResponse>('PATCH', `/api/v1/tokens/${encodeURIComponent(id)}`, {
      body: { userId },
    });
  }

  /** 轮换：记录留着，凭据换新。旧令牌立即失效 */
  rotateToken(id: string): Promise<RotateTokenResponse> {
    return this.request<RotateTokenResponse>('POST', `/api/v1/tokens/${encodeURIComponent(id)}/rotate`);
  }

  /** 吊销。软操作，列表里仍能看到「这台曾经配过」 */
  revokeToken(id: string): Promise<RevokeTokenResponse> {
    return this.request<RevokeTokenResponse>('DELETE', `/api/v1/tokens/${encodeURIComponent(id)}`);
  }

  /** 彻底删除。需要显式声明，避免手滑把「哪台设备连过」的记录也抹掉 */
  purgeToken(id: string): Promise<PurgeTokenResponse> {
    return this.request<PurgeTokenResponse>('DELETE', `/api/v1/tokens/${encodeURIComponent(id)}`, {
      query: { purge: '1' },
    });
  }

  restoreToken(id: string): Promise<RestoreTokenResponse> {
    return this.request<RestoreTokenResponse>('POST', `/api/v1/tokens/${encodeURIComponent(id)}/restore`);
  }

  /** 已配对的设备（客户端自报 + 用量），与令牌列表是一对互补视图 */
  listDevices(): Promise<DeviceListResponse> {
    return this.request<DeviceListResponse>('GET', '/api/v1/devices');
  }

  // —— 家庭成员（多用户，仅主令牌可用）——

  /** 列出成员。内置「家庭」成员（builtin）不可删、不可改名 */
  listUsers(): Promise<UserListResponse> {
    return this.request<UserListResponse>('GET', '/api/v1/users');
  }

  createUser(name: string): Promise<UserMutationResponse> {
    return this.request<UserMutationResponse>('POST', '/api/v1/users', { body: { name } });
  }

  renameUser(id: string, name: string): Promise<UserMutationResponse> {
    return this.request<UserMutationResponse>('PATCH', `/api/v1/users/${encodeURIComponent(id)}`, {
      body: { name },
    });
  }

  deleteUser(id: string): Promise<DeleteUserResponse> {
    return this.request<DeleteUserResponse>('DELETE', `/api/v1/users/${encodeURIComponent(id)}`);
  }

  // —— 回收站 ——

  listTrash(): Promise<TrashListResponse> {
    return this.request<TrashListResponse>('GET', '/api/v1/trash');
  }

  /**
   * 从回收站恢复。传数组以支持批量。
   * 单项失败不会中断整批 —— 结果里 restored / failed 各自回报，调用方需要分别呈现。
   */
  restoreTrash(ids: string[]): Promise<RestoreTrashResponse> {
    return this.request<RestoreTrashResponse>('POST', '/api/v1/trash/restore', { body: { ids } });
  }

  /** 彻底删除一项。物理删除，不可逆 */
  purgeTrashItem(id: string): Promise<PurgeTrashResponse> {
    return this.request<PurgeTrashResponse>('DELETE', `/api/v1/trash/${encodeURIComponent(id)}`);
  }

  /** 清空回收站。物理删除，不可逆 */
  emptyTrash(): Promise<PurgeTrashResponse> {
    return this.request<PurgeTrashResponse>('DELETE', '/api/v1/trash');
  }

  getSettings(): Promise<ServerSettings> {
    return this.request<ServerSettings>('GET', '/api/v1/settings');
  }

  setConflictPolicy(policy: ConflictPolicy): Promise<{ ok: true; conflictPolicy: ConflictPolicy; dedupMode?: DedupMode }> {
    return this.request('POST', '/api/v1/settings', { body: { conflictPolicy: policy } });
  }

  /**
   * 设置重复内容的处理方式。
   *
   * 独立成一个方法而不是塞进 setConflictPolicy：两者是正交的维度
   * （一个管同名冲突，一个管同内容），合成一个「改设置」入口之后，
   * 调用方就没办法只改其中一个而不碰另一个。
   */
  setDedupMode(mode: DedupMode): Promise<{ ok: true; conflictPolicy: ConflictPolicy; dedupMode: DedupMode }> {
    return this.request('POST', '/api/v1/settings', { body: { dedupMode: mode } });
  }

  // —— 查重与清理 ——

  /** 列出 NAS 上内容重复的文件组。只读，不改动任何东西 */
  listDuplicates(): Promise<DuplicatesResponse> {
    return this.request<DuplicatesResponse>('GET', '/api/v1/duplicates');
  }

  /**
   * 清理一组重复：留一份，其余进回收站（默认保留期 30 天，可恢复）。
   *
   * 不传 keep 时服务端保留**最早上传**的那份 —— 它最可能是用户最初归档的，
   * 后面落下的（重传、硬链接出来的）才是冗余。
   */
  resolveDuplicates(sha256: string, keep?: string): Promise<DuplicatesResolveResponse> {
    return this.request<DuplicatesResolveResponse>('POST', '/api/v1/duplicates/resolve', {
      body: keep ? { sha256, keep } : { sha256 },
    });
  }

  // —— 家庭配置（主副模式，见 docs/MODE-REFACTOR-PLAN.md 三章）——

  /**
   * 读家庭配置。任意有效令牌都能读（副模式在「连接成功后 + 每次进前台」调它）。
   *
   * 服务端从不假装「配置坏掉 = 用默认值」：读不动时会带上 `broken: true`，
   * 由调用方决定怎么处理（见 `shared/familyConfig.ts#needsRefresh`：
   * **坏的那份永不覆盖本地缓存**）。
   */
  getFamilyConfig(): Promise<FamilyConfigResponse> {
    return this.request<FamilyConfigResponse>('GET', '/api/v1/family/config');
  }

  /**
   * 写家庭配置。只有主令牌或管理员会话能写。
   *
   * 可以只传要改的那几块（服务端按块合并），version 由服务端自增 ——
   * 客户端**不要**自己算 version，两边各算一次必然错位。
   */
  putFamilyConfig(
    patch: Partial<Pick<FamilyConfigResponse, 'targets' | 'policy' | 'sources' | 'crypto'>>,
  ): Promise<FamilyConfigPutResponse> {
    return this.request<FamilyConfigPutResponse>('PUT', '/api/v1/family/config', { body: patch });
  }

  /** 家庭名 / 成员数 / 我是谁 / 我的存储位置是否就绪（只读，副模式全屏就靠它） */
  getFamilyInfo(): Promise<FamilyInfoResponse> {
    return this.request<FamilyInfoResponse>('GET', '/api/v1/family/info');
  }

  // —— 管理员密码与会话 ——

  /** 有没有设过管理员密码、当前有几个活跃会话 */
  adminStatus(): Promise<AdminStatusResponse> {
    return this.request<AdminStatusResponse>('GET', '/api/v1/admin/status');
  }

  /**
   * 首次设置 / 修改管理员密码。
   *
   * `oldPassword` 只在「已设过密码 且 当前用的是管理员会话」时被要求
   * （主令牌无条件可改 —— 它是逃生通道，忘了口令只能靠它）。
   */
  setAdminPassword(password: string, oldPassword?: string): Promise<AdminPasswordResponse> {
    return this.request<AdminPasswordResponse>('POST', '/api/v1/admin/password', {
      body: oldPassword ? { password, oldPassword } : { password },
    });
  }

  /**
   * 用密码换一把**管理员会话令牌**。这是免鉴权接口（另一个是 ping），
   * 所以服务端自己在它上面挂了限速；连续错 5 次会被封一段时间。
   *
   * 走 `noAuth` 是刻意的：这个请求的目的是「换一个身份」，
   * 带上一把可能已经在别的实例里的令牌只会让服务端的日志更难读。
   */
  adminLogin(password: string): Promise<AdminLoginResponse> {
    return this.request<AdminLoginResponse>('POST', '/api/v1/admin/login', {
      body: { password },
      noAuth: true,
    });
  }

  /** 登出：吊销当前会话令牌。主令牌不是会话，服务端会回 revoked=false */
  adminLogout(): Promise<AdminLogoutResponse> {
    return this.request<AdminLogoutResponse>('POST', '/api/v1/admin/logout');
  }

  // —— 存储文件夹分配（唯一根 + 成员目录白名单，见 3.6）——

  /**
   * 我（这个令牌）能写在哪儿。
   *
   * 副模式用它在上传前**预检**：`dirs` 里没有一项 `exists: true` 就在备份页顶部
   * 说「家里的存放位置还没准备好，请联系管理员」，别等传完才失败。
   */
  getMyDirs(): Promise<MyDirsResponse> {
    return this.request<MyDirsResponse>('GET', '/api/v1/dirs');
  }

  /** 看某成员被分配的文件夹（管理员） */
  getMemberDirs(userId: string): Promise<MemberDirsResponse> {
    return this.request<MemberDirsResponse>(
      'GET',
      `/api/v1/users/${encodeURIComponent(userId)}/dirs`,
    );
  }

  /**
   * 改分配。只改白名单，**不碰磁盘**（不建目录、也不因为有旧目录就拦着）。
   *
   * 传空数组是合法状态（「冻结这位成员」），此后该成员一律拒绝写入。
   * 目录的创建是另一个动作：`mkdir()`，需要管理员显式点「创建并分配」。
   */
  setMemberDirs(userId: string, dirs: string[]): Promise<MemberDirsResponse> {
    return this.request<MemberDirsResponse>(
      'PUT',
      `/api/v1/users/${encodeURIComponent(userId)}/dirs`,
      { body: { dirs } },
    );
  }

  // —— 邀请家人（一次性邀请码，见 docs/MODE-REFACTOR-PLAN.md 3.5）——

  /**
   * 给某成员签发一把一次性邀请码（主令牌 / 管理员会话）。
   *
   * `ttlMs` 是**建议值**：服务端会把它夹到 [5 分钟, 7 天]。
   * 客户端不要自己再夹一次 —— 两处各夹一份，就会出现「界面显示 30 分钟、
   * 服务端实际给了 5 分钟」这种谁也说不清的偏差。
   */
  createInvite(
    userId: string,
    opts: { scope?: string; ttlMs?: number } = {},
  ): Promise<InviteCreateResponse> {
    return this.request<InviteCreateResponse>('POST', '/api/v1/family/invite', {
      body: { userId, ...opts },
    });
  }

  /**
   * 兑换邀请码，换回一把属于这台设备的令牌。
   *
   * `noAuth` 是刻意的：扫码那一刻这台手机上还没有任何凭据
   * （这正是邀请码存在的意义），带上一把别的实例的令牌只会让服务端日志更难读。
   *
   * ⚠️ 调用方注意：这个请求要发往**二维码里那个地址**，
   * 而不是「当前已连接的地址」—— 家人手机上可能压根还没连过。
   * 所以正常用法是 `new NasClient({ baseUrl: payload.lanUrl, ... })` 再调它。
   */
  redeemInvite(
    code: string,
    opts: { deviceName?: string; platform?: string } = {},
  ): Promise<InviteRedeemResponse> {
    return this.request<InviteRedeemResponse>('POST', '/api/v1/family/invite/redeem', {
      body: { code, ...opts },
      noAuth: true,
    });
  }

  /** 邀请列表（管理员）。看哪些还没被用掉、哪些已经用过了 */
  listInvites(): Promise<InviteListResponse> {
    return this.request<InviteListResponse>('GET', '/api/v1/family/invites');
  }

  /** 撤销一把还没用掉的邀请码。已兑换的要去「设备与令牌」吊销那把令牌 */
  revokeInvite(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(
      'DELETE',
      `/api/v1/family/invites/${encodeURIComponent(id)}`,
    );
  }
}
