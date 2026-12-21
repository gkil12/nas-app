/**
 * 服务端接口契约的 TypeScript 镜像。
 *
 * 这些类型必须与 D:/code/nas_app/server/src/routes/*.js 的响应逐字段一致。
 * 改了服务端就在这里同步改——两边不一致是这类项目最常见的隐性故障，
 * 而且症状往往只是「某个字段莫名 undefined」，极难排查。
 */

// —— 系统 ——

export type ConflictPolicy = 'keep-both' | 'overwrite' | 'skip';

/**
 * 重复内容的处理策略。与 ConflictPolicy 是两个**正交**的维度：
 *
 *   conflictPolicy  管「同一个路径上已经有东西了怎么办」 —— 同名冲突
 *   dedupMode       管「这份内容在别处已经有了怎么办」   —— 重复内容
 *
 * 分成两个而不是合成一个是必要的：照片备份里最常见的处境恰好是
 * 「文件名撞了，但内容其实是同一批」—— 撞名该让路，同内容该去重。
 */
export type DedupMode =
  /** 别处已有同内容 → 跳过，不重复保存（默认） */
  | 'content'
  /** 别处已有同内容 → 硬链接到目标位置，保住路径、零额外占用 */
  | 'link'
  /** 不做内容级去重 */
  | 'off';

export const DEDUP_MODES: readonly DedupMode[] = ['content', 'link', 'off'] as const;

export interface ServerFeatures {
  /** sha256 秒传 */
  instantUpload: boolean;
  /** 服务端分片位图，支持断点续传 */
  resumableChunks: boolean;
  /** 同卷硬链接去重 */
  hardlinkDedup: boolean;
  /**
   * 内容级去重（dedupMode / init 的 dedup-skip）。
   * 旧版本服务端不回这个字段 —— 客户端据此决定设置页要不要露出那个选项，
   * 而不是让用户点了一个对面根本不认的开关，然后以为设置没生效。
   */
  contentDedup?: boolean;
  /** /duplicates 查重与清理 */
  duplicateFinder?: boolean;
  trash: boolean;
  /** 回收站可恢复。旧版本服务端不回这个字段，一律按 falsy 处理 */
  trashRestore?: boolean;
  /** /files 支持 offset/limit 分页并返回 total/hasMore。旧版本服务端同样可能缺 */
  filePaging?: boolean;
  fsBrowser: boolean;
  /** 文件移动接口；旧服务端不返回时隐藏移动操作 */
  fileMove?: boolean;
  /** /files?q= 与 /search */
  search?: boolean;
  /** /stats 含类型分布与设备排行 */
  stats?: boolean;
  /** /stats/trend */
  trend?: boolean;
  /** 可签发 / 吊销设备令牌 */
  deviceTokens?: boolean;
  /** 服务端设了存储配额（NAS_QUOTA > 0） */
  quota?: boolean;
  /** 服务端自身在跑 TLS。false 时也可能前面挂了反代，不能据此判定不安全 */
  tls?: boolean;
}

export type ServerAccessRouteKind = 'ipv6' | 'p2p' | 'tailscale' | 'cloudflare' | 'relay';

/** 运维在服务端 NAS_ACCESS_ROUTES 里声明的接入端点（不是探测结果：可达性仍要客户端自己探） */
export interface ServerAccessRoute {
  id: string;
  kind: ServerAccessRouteKind;
  url: string;
  label: string;
}

/** /api/v1/ping 的 access 块：服务端接入能力与接入端点目录。旧版服务端不回此字段 */
export interface ServerAccessInfo {
  version: number;
  /** 本次请求实际到达的地址（已被反代 trusted headers 还原过 scheme） */
  requestUrl: string | null;
  clientIp: string | null;
  clientFamily: 'IPv4' | 'IPv6' | null;
  listen: { host: string; ipv6: boolean; dualStack: boolean };
  trustedProxy: boolean;
  routes: ServerAccessRoute[];
  capabilities: {
    ipv6: boolean;
    trustedProxy: boolean;
    cloudflareHeader: boolean;
    routeKinds: ServerAccessRouteKind[];
    /** 服务端配了内建 relay（access.routes 会带 builtin-relay 线路） */
    builtinRelay?: boolean;
    /** P2P 信令（UDP rendezvous）地址：udp://host:port */
    p2pRendezvous?: string;
  };
}

export interface PingResponse {
  ok: true;
  service: string;
  version: string;
  serverTime: number;
  chunkSize: number;
  /** 白名单根目录（虚拟路径） */
  roots: string[];
  defaultTarget: string;
  features: ServerFeatures;
  /** 接入方式协商（可选：旧服务端没有） */
  access?: ServerAccessInfo;
}

export interface PhotoDirectoryResponse {
  path: string;
  /**
   * 引擎侧路径。**自研照片层如实给 null**（它没有「引擎里那个目录」这回事），
   * 只有接了 PiGallery2 才有值 —— 所以这里必须允许 null，否则读的人会以为
   * 「拿不到就是 bug」，进而去拼一个 `/photos/<id>` 之类的假路径。
   */
  enginePath: string | null;
  directories: Array<{ name: string; path: string }>;
  media: Array<{
    name: string;
    type: 'photo' | 'video' | string;
    size: number | null;
    takenAt: number | null;
    width?: number | null;
    height?: number | null;
    keywords?: string[];
  }>;
  count: {
    directories: number;
    /**
     * 这一层（`deep=1` 时是这棵子树）里的媒体总数。
     *
     * `truncated` 只会在 `deep=1` 且条目预算被用完时为 true —— 那时 `media`
     * 和这个数都只是一部分，界面该说「200+」而不是当成准确值。
     */
    media: number;
    truncated?: boolean;
  };
}

export interface PhotoImage {
  bytes: ArrayBuffer;
  contentType: string;
  dataUrl: string;
}

export interface PhotoStatusResponse {
  configured: boolean;
  mode?: 'member' | 'admin';
}

export interface VolumeSpace {
  total: number | null;
  free: number | null;
  used: number | null;
}

export interface TypeBucket {
  type: string;
  count: number;
  bytes: number;
}

export interface DeviceBucket {
  deviceId: string | null;
  name: string;
  platform: string | null;
  count: number;
  bytes: number;
}

export interface TrendPoint {
  /** YYYY-MM-DD（按服务端本地时区切天） */
  date: string;
  count: number;
  bytes: number;
}

/**
 * 配额状态。
 *
 * 不限量时 `limitBytes` 为 0、`freeBytes` 与 `usedPercent` 为 null ——
 * 而不是伪造一个很大的数字。客户端据此显示「不限」而不是「剩 999999 GB」。
 */
export interface QuotaStatus {
  unlimited: boolean;
  limitBytes: number;
  usedBytes: number;
  freeBytes: number | null;
  usedPercent: number | null;
}

export interface StatsResponse {
  files: number;
  bytes: number;
  openUploads: number;
  space: VolumeSpace;
  roots: { virtual: string; label?: string }[];
  /** 固定 6 类，顺序稳定（图片/视频/音频/文档/压缩包/其他） */
  byType?: TypeBucket[];
  topDevices?: DeviceBucket[];
  quota?: QuotaStatus;
  /** 最近 7 天，缺失的日期已补 0 */
  trend?: TrendPoint[];
}

export interface TrendResponse {
  days: number;
  points: TrendPoint[];
  totalCount: number;
  totalBytes: number;
}

export interface RecentResponse {
  recent: string[];
  rootDirs: string[];
}

// —— 目录 ——

export interface FsEntry {
  name: string;
  type: 'dir' | 'file';
  isSymlink: boolean;
  size: number | null;
  mtime: number;
  /** 仅目录有意义；只读目录在 UI 上必须置灰 */
  writable: boolean;
}

export interface FsListResponse {
  path: string;
  /** 已是根时为 null，UI 据此禁用「上一级」 */
  parent: string | null;
  writable: boolean;
  isRoot: boolean;
  space: VolumeSpace;
  entries: FsEntry[];
}

export interface FsStatResponse {
  path: string;
  exists: boolean;
  type: 'dir' | 'file' | null;
  isSymlink: boolean;
  size: number | null;
  mtime: number | null;
  writable: boolean;
  space: VolumeSpace;
}

export interface FsMkdirResponse {
  ok: true;
  path: string;
}

export interface FsMoveResponse {
  ok: true;
  from: string;
  path: string;
  size: number;
}

// —— 上传 ——

export interface InitUploadRequest {
  name: string;
  size: number;
  /** 全指纹。带上它才有秒传；不带就得老老实实传 */
  sha256?: string;
  mtime?: number;
  deviceId: string;
  deviceName?: string;
  platform?: string;
  /** 目标目录。与 remotePath 二选一 */
  parent?: string;
  /** 最终完整路径，优先级高于 parent + name */
  remotePath?: string;
  chunkSize?: number;
}

export interface InitUploadResponse {
  /** true 表示不用传了：秒传命中、同路径已有、空文件、或被策略跳过 */
  instant: boolean;
  reason?: 'empty' | 'same-path' | 'skipped-by-policy' | 'dedup-link' | 'dedup-copy' | 'dedup-skip';
  path: string;
  size: number;
  /**
   * 只在 reason='dedup-skip' 时有值：那份**已有内容**的真实位置。
   *
   * 这是一个反直觉的点 —— 此时 `path` 也是它，而不是本次请求的目标路径。
   * 因为这一次什么都没落盘，谎报落点会让客户端账本记下一个空目录，
   * 下次同步还会白跑一次往返。界面上要明确说出「在 /x/y.jpg，没有重复保存」。
   */
  existingPath?: string;
  /**
   * same-path 命中，且结论是**实算比对**出来的（元数据库里原先没有这条记录）。
   * 用于诊断：正常路径是查索引命中，走到实算说明库里缺记录。
   */
  verified?: boolean;
  uploadId?: string;
  resumed?: boolean;
  chunkSize?: number;
  totalChunks?: number;
  /** 服务端已收分片索引。断点续传的全部依据 */
  received?: number[];
  receivedBytes?: number;
}

export interface PutChunkResponse {
  ok: true;
  idx: number;
  bytes: number;
  receivedCount: number;
  receivedBytes: number;
}

export interface UploadStatusResponse {
  uploadId: string;
  status: 'open' | 'done' | 'aborted';
  path: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  received: number[];
  receivedBytes: number;
}

export interface CompleteUploadResponse {
  ok: true;
  alreadyDone?: boolean;
  path: string;
  size: number;
  /** 服务端实算哈希；用于回写账本，比客户端自算更可信 */
  sha256?: string;
  /** 因冲突策略被跳过（内容已在目标位置） */
  skipped?: boolean;
  /** keep-both 策略下被改名落盘 */
  renamed?: boolean;
  /**
   * 内容在**别处**已有，本次没有落盘。此时 `path` 是那份已有内容的位置。
   *
   * 只有「init 时目标位置为空、但 complete 前后别处落了同内容」这一种情况，
   * 或者客户端没给 sha256 导致 init 无法判定时才会走到 —— 属于兜底路径。
   */
  existingPath?: string;
}

// —— 文件与设置 ——

export interface HashLookupCopy {
  path: string;
  size: number;
  uploadedAt: number;
  deviceId: string;
}

export interface HashLookupResponse {
  found: boolean;
  copies: HashLookupCopy[];
  sha256: string;
}

export interface RemoteFile {
  path: string;
  name: string;
  size: number;
  /** 归档类型（图片/视频/音频/文档/压缩包/其他），由服务端按扩展名归类。仅 /search 返回 */
  type?: string;
  /** 截断到 16 位，仅用于展示 */
  sha256: string;
  uploadedAt: number;
  /** 上传这台文件的设备。旧数据为 null */
  deviceId?: string | null;
}

export interface ListFilesResponse {
  path: string;
  /** 本页返回的条数 */
  count: number;
  /** 该目录下的总条数（不受分页影响） */
  total: number;
  offset: number;
  limit: number;
  /** 还有下一页。客户端据此决定要不要继续翻，而不是靠 count < limit 猜 */
  hasMore: boolean;
  /** 生效的过滤词。服务端回显，便于确认「这台设备显示的是被过滤后的结果」 */
  q?: string;
  files: RemoteFile[];
}

/** 跨根搜索结果。与 /files 同形状，另带 q / type / device 回显与 total */
export interface SearchResponse {
  q: string;
  /** 生效的类型筛选（可能为空） */
  type?: string;
  /** 生效的设备筛选（可能为空） */
  device?: string;
  /** 标签 / 地点 / 拍摄时间范围筛选 */
  tag?: string;
  place?: string;
  from?: number | null;
  to?: number | null;
  count: number;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  files: RemoteFile[];
}

// —— 设备令牌与设备 ——

export interface DeviceToken {
  id: string;
  name: string;
  platform: string | null;
  /** 只给前缀。列表里要能认出「哪把是旧手机」，又不泄露凭据 */
  tokenPrefix: string;
  createdAt: number;
  lastSeenAt: number | null;
  lastIp: string | null;
  useCount: number;
  /** 权限分级：read 只读 / upload 可上传 / full 全权（旧令牌默认 full） */
  scope: string;
  /** 所属成员 id。旧令牌默认归「家庭」（family） */
  userId: string;
  revoked: boolean;
  revokedAt: number | null;
}

export interface TokenListResponse {
  count: number;
  /** 未吊销的条数 */
  active: number;
  /** 上限，用于在 UI 上提前提示「快满了」 */
  max: number;
  tokens: DeviceToken[];
}

export interface CreateTokenResponse {
  ok: true;
  id: string;
  name: string;
  /** ⚠️ 只此一次。服务端只存哈希，丢了只能重新签发 */
  token: string;
  tokenPrefix: string;
  scope: string;
  /** 归属成员。默认「家庭」（family） */
  userId: string;
  warning: string;
}

export interface RotateTokenResponse {
  ok: true;
  id: string;
  name: string;
  token: string;
  tokenPrefix: string;
  warning: string;
}

export interface DeviceTokenUpdateResponse {
  ok: true;
  token: DeviceToken;
}

export interface RevokeTokenResponse {
  ok: true;
  id: string;
  name: string;
  revoked: true;
  /** 重复吊销时回 true。幂等，不是错误 */
  already?: boolean;
}

export interface PurgeTokenResponse {
  ok: true;
  purged: true;
  id: string;
  name: string;
}

export interface RestoreTokenResponse {
  ok: true;
  restored: true;
  already?: boolean;
  id?: string;
  name?: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  platform: string | null;
  lastSeenAt: number | null;
}

export interface DeviceListResponse {
  devices: PairedDevice[];
}

// —— 家庭成员（多用户）——

export interface NasUser {
  id: string;
  name: string;
  createdAt: number;
  /** 内置「家庭」成员（升级迁移锚点），不可删、不可改名 */
  builtin: boolean;
}

export interface UserListResponse {
  users: NasUser[];
}

/** 新建 / 改名成员的响应（POST / PATCH） */
export interface UserMutationResponse {
  ok: true;
  user: NasUser;
}

/** 删除成员的响应 */
export interface DeleteUserResponse {
  ok: true;
  deleted: string;
  name: string;
}

export interface DeleteFileResponse {
  ok: true;
  /** 回收站条目 id，后续「恢复」要用 */
  id: string;
  trashed: string;
  retentionDays: number;
}

// —— 回收站 ——

export interface TrashItem {
  id: string;
  /** 删除前所在的 NAS 路径，恢复时回到这里 */
  path: string;
  name: string;
  size: number;
  deletedAt: number;
  /** 到这个时刻会被自动物理删除 */
  purgeAt: number;
}

export interface TrashListResponse {
  retentionDays: number;
  count: number;
  totalBytes: number;
  items: TrashItem[];
}

export interface RestoreResult {
  id: string;
  /** 实际恢复到的路径。原位被占用时会是 a (1).jpg 这样的变体 */
  path: string;
  size: number;
  /** 因原位被占用而改了名 */
  renamed: boolean;
}

export interface RestoreTrashResponse {
  ok: boolean;
  restored: RestoreResult[];
  /** 单项失败不会中断整批，失败项在这里 */
  failed: { id: string; code: string; message: string }[];
}

export interface PurgeTrashResponse {
  ok: true;
  /** 清理的条数。单个彻底删除与清空共用这个形状 */
  purged: number;
  freedBytes: number;
  /** 仅单项删除时返回被删掉的路径 */
  path?: string;
}

export interface ServerSettings {
  conflictPolicy: ConflictPolicy;
  /** 重复内容的处理方式。旧版本服务端不回这个字段，此时按 'content' 理解 */
  dedupMode?: DedupMode;
  chunkSize: number;
  trashRetentionDays: number;
  defaultTarget: string;
}

// —— 查重与清理 ——

export interface DuplicateCopy {
  path: string;
  size: number;
  uploadedAt: number;
  deviceId: string | null;
}

/** 一组内容完全相同的文件（sha256 一样，落了不止一处） */
export interface DuplicateGroup {
  sha256: string;
  size: number;
  /** 这一组有几份 */
  count: number;
  /** 留一份之外，其余几份占的空间 —— 清理能省下来的量 */
  wastedBytes: number;
  /** 新→旧 */
  copies: DuplicateCopy[];
}

export interface DuplicatesResponse {
  groups: DuplicateGroup[];
  groupCount: number;
  /** 涉及的文件总数（含要保留的那些） */
  fileCount: number;
  totalWastedBytes: number;
  retentionDays: number;
}

export interface DuplicatesResolveResponse {
  /** false 表示有失败项，需要逐条看 failed */
  ok: boolean;
  sha256: string;
  /** 保留下来的那个路径 */
  kept: string;
  trashed: { id: string; path: string; size: number }[];
  failed: { path: string; code: string; message: string }[];
  freedBytes: number;
}

// —— 家庭配置 · 管理员会话 · 成员存储文件夹（主副模式，见 docs/MODE-REFACTOR-PLAN.md 阶段 1–2）——

/**
 * 根下相对目录的一项。
 *
 * 定义在 `shared/familyConfig.ts`（那边有 `storageReadyOf` / `missingDirs` 这类
 * 以它为输入的业务判断），这里只做转出，免得同一份线上结构写两遍各自漂移。
 */
export type { DirEntry } from '../shared/familyConfig';

/**
 * 家庭配置的线上形状。
 *
 * 注意 `targets` 里每个落点的 `virtual` 是**相对成员默认目录**的子路径 ——
 * 服务端不知道也不关心这个结构（它只保证「是对象、不含口令、体积可控」），
 * 解析全在 `shared/familyConfig.ts#deriveTargets`。
 * 所以这里的字段类型是 `unknown` 而不是 `TargetSpec`：**别在接口层假装它已经合法**。
 */
export interface FamilyConfigResponse {
  ok: boolean;
  /** 每次写入自增。客户端据此判断要不要覆盖本地缓存 */
  version: number;
  updatedAt: number | null;
  targets: Record<string, unknown>;
  policy: Record<string, unknown>;
  sources: Record<string, unknown>;
  crypto: { enabled: boolean };
  /** 服务端那份 JSON 读坏了。此时**不要**用它覆盖本地缓存 */
  broken?: boolean;
}

/** 写成功后服务端回的就是新的完整配置（连同自增后的 version） */
export type FamilyConfigPutResponse = FamilyConfigResponse;

export interface FamilyInfoResponse {
  ok: boolean;
  name: string;
  members: number;
  /** 我自己是哪个成员。管理员会话/主令牌时为 null */
  member: { id: string; name: string } | null;
  mode: 'admin' | 'guest';
  /**
   * 有没有至少一个「已存在、可写」的存放位置。
   * 副模式据此**提前**说「家里的存放位置还没准备好，请联系管理员」——
   * 而不是等用户点下备份、传了几百 MB 才报 MEMBER_DIR_MISSING。
   */
  storageReady: boolean;
  /** 我可写的虚拟路径列表（有序，第一个是默认目录） */
  dirs: string[];
}

export interface AdminStatusResponse {
  ok: boolean;
  /** 有没有设过管理员密码。客户端据此决定显示「设置」还是「输入」 */
  passwordSet: boolean;
  /** 当前未吊销的会话数。管理员可以用它发现「有台设备还开着管理会话」 */
  sessions: number;
  ttlMs: number;
}

export interface AdminPasswordResponse {
  ok: boolean;
  /** false = 首次设置，true = 修改 */
  changed: boolean;
}

export interface AdminLoginResponse {
  ok: boolean;
  /** ⚠️ 只此一次。服务端只存哈希，丢了只能重新登一次 */
  token: string;
  tokenPrefix: string;
  kind: 'admin';
  scope: string;
  expiresAt: number;
  ttlMs: number;
  warning: string;
}

export interface AdminLogoutResponse {
  ok: boolean;
  revoked: boolean;
  id?: string;
  /** 主令牌本来就不是会话，此时 revoked=false 并附带这句话 */
  note?: string;
}

/** 我（这个令牌）能写在哪儿 */
export interface MyDirsResponse {
  ok: boolean;
  root: string;
  /** 默认落点所用的那个目录（第一个）。副模式不显示它，主模式预览用 */
  default: string | null;
  /** false = 没被分配任何目录 = 一律拒绝写入 */
  assigned: boolean;
  dirs: import('../shared/familyConfig').DirEntry[];
}

/** 某成员被分配的文件夹（管理员查看 / 修改共用同一个形状） */
export interface MemberDirsResponse {
  ok: boolean;
  id: string;
  name: string;
  /** 内置「家庭」成员不可删、不可改名 */
  builtin?: boolean;
  root: string;
  dirs: import('../shared/familyConfig').DirEntry[];
}

// —— 邀请家人（一次性邀请码，见 docs/MODE-REFACTOR-PLAN.md 3.5）——

export interface InviteCreateResponse {
  ok: boolean;
  id: string;
  /** 给人看 / 手抄的形式（`XXXX-XXXX-XXXX-XXXX`） */
  code: string;
  /** 给二维码用的原文（16 位，不带分隔符） */
  rawCode: string;
  codePrefix: string;
  userId: string;
  memberName: string;
  /** read | upload | full */
  scope: string;
  expiresAt: number;
  ttlMs: number;
  warning: string;
}

/**
 * 兑换成功。
 *
 * **这是全项目唯一一次能拿到设备令牌明文的地方** —— 服务端只存 sha256，
 * 丢了只能重新生成邀请码。所以拿到之后必须立刻落盘，不能只放在内存里。
 */
export interface InviteRedeemResponse {
  ok: boolean;
  token: string;
  tokenPrefix: string;
  scope: string;
  userId: string;
  memberName: string;
  deviceId: string;
  deviceName: string;
  warning: string;
}

export type InviteStatus = 'active' | 'used' | 'revoked' | 'expired';

export interface InviteRow {
  id: string;
  codePrefix: string;
  status: InviteStatus;
  scope: string;
  userId: string;
  /** 成员被删之后是 null —— 界面要能显示「（成员已删除）」而不是崩 */
  memberName: string | null;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  revokedAt: number | null;
  createdBy: string | null;
  /**
   * 剩余毫秒，由**服务端**算好。
   * 客户端拿 `expiresAt` 自己减本机时间，会在手机时钟不准时显示成负数
   * 或永远用不完 —— 而「还剩几分钟」正是这个界面唯一有用的信息。
   */
  remainMs: number;
}

export interface InviteListResponse {
  ok: boolean;
  invites: InviteRow[];
  count: number;
  /** 还没被用掉的把数。主模式入口上那个提示用它 */
  active: number;
}

// —— 错误体 ——

export interface ApiErrorBody {
  error?: string;
  code?: string;
  message?: string;
}

// —— 媒体播放直链 ——

/**
 * 一条短时签名直链（`GET /api/v1/media/ticket`）。
 *
 * 为什么不是「带令牌的 URL」而是一个 ticket 接口：`<video>` / `<audio>`
 * 的 src 写不了 Authorization 头，凭据只能签进查询串。有效期由服务端定
 * （默认 5 分钟），过期后客户端重签一次即可 —— 所以 `expiresAt` 要给到客户端，
 * 别让它拿 403 去猜。
 */
export interface MediaTicket {
  ok: boolean;
  /** 规范化后的虚拟路径（可能与请求时传的不同：去掉了尾斜杠） */
  path: string;
  /** 相对地址，客户端要拼上自己的 baseUrl */
  url: string;
  expiresAt: number;
  ttlMs: number;
  size: number;
  contentType: string;
}
