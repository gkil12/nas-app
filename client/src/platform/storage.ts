import type { LedgerStorage } from '../shared/ledger';
import { normalizeRoutes, type ConnectionProfile, type AddressMode } from '../core/linkLayer';
import { DEFAULT_FAMILY_POLICY, type FamilyPolicy } from '../shared/familyConfig';
import type { TargetMap } from '../shared/plan';
import type { PerfMode } from '../shared/perf';
import { DEFAULT_UI_THEME, normalizeUiTheme, type UiThemePrefs } from '../shared/uiTheme';
import { normalizeResume, type ResumePoint } from '../shared/resume';

/**
 * 本地持久化 —— 走 uni 的 storage，H5 端落在 localStorage，App 端落在原生偏好存储。
 *
 * 全部包成 Promise：核心层（stores / core）不感知平台，
 * 将来换成 SQLite 或加密存储时只改这一个文件。
 *
 * 一条原则：**读失败一律当「没有」处理，不向上抛**。
 * 本地配置损坏不该让 App 起不来，退回「未配对」状态让用户重连即可。
 */

export const KEYS = {
  profile: 'nas.profile.v1',
  targets: 'nas.targets.v1',
  policy: 'nas.policy.v1',
  ledger: 'nas.ledger.v1',
  deviceId: 'nas.deviceId.v1',
  queue: 'nas.queue.v1',
  crypto: 'nas.crypto.v1',
  dirHandles: 'nas.dirHandles.v1',
  appearance: 'nas.appearance.v1',
  uiTheme: 'nas.uiTheme.v1',
  /** 家庭配置的本地缓存（含 version）。服务端那份是唯一真相 */
  familyConfig: 'nas.familyConfig.v1',
  /** 管理员会话令牌。可吊销 + 有到期时间，见 stores/session.ts 的权衡说明 */
  session: 'nas.session.v1',
  /** 上次听到哪儿了。只存路径与秒数，不含任何凭据 */
  resume: 'nas.resume.v1',
  /** 首次引导走完了没有。只影响首页那句入口文案，不参与连接判断 */
  onboard: 'nas.onboard.v1',
} as const;

function readRaw(key: string): string | null {
  try {
    const v = uni.getStorageSync(key);
    return typeof v === 'string' && v !== '' ? v : null;
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string): void {
  try {
    uni.setStorageSync(key, value);
  } catch {
    // 存储写失败（配额、权限）不该中断同步流程，静默降级
  }
}

function removeRaw(key: string): void {
  try {
    uni.removeStorageSync(key);
  } catch {
    // 同上
  }
}

function readJson<T>(key: string): T | null {
  const raw = readRaw(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    // 损坏的配置直接丢掉，别让它一直毒化后续启动
    removeRaw(key);
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    writeRaw(key, JSON.stringify(value));
  } catch {
    // 循环引用等异常，忽略
  }
}

// —— 连接档案 ——

export function loadProfile(): ConnectionProfile | null {
  const p = readJson<ConnectionProfile>(KEYS.profile);
  if (!p) return null;
  const routes = normalizeRoutes(p.routes);
  // 两条地址都是可选的：只填「出门用的」也必须能恢复 —— 有些人（或在外面配的人）
  // 手上只有公网地址，旧版这里要求 lanUrl 是字符串，会把这种档案整条丢掉。
  if (typeof p.lanUrl !== 'string' && typeof p.wanUrl !== 'string' && routes.length === 0) return null;
  const modes: AddressMode[] = ['lan', 'wan', 'ipv6', 'p2p', 'tailscale', 'cloudflare', 'relay'];
  const preferred = modes.includes(p.preferred as AddressMode) ? (p.preferred as AddressMode) : 'auto';
  return {
    id: p.id || 'default',
    name: p.name || '我的 NAS',
    lanUrl: typeof p.lanUrl === 'string' ? p.lanUrl : '',
    wanUrl: typeof p.wanUrl === 'string' ? p.wanUrl : '',
    token: typeof p.token === 'string' ? p.token : '',
    preferred,
    lastGoodUrl: typeof p.lastGoodUrl === 'string' ? p.lastGoodUrl : undefined,
    routes,
  };
}

export function saveProfile(profile: ConnectionProfile): void {
  writeJson(KEYS.profile, profile);
}

export function clearProfile(): void {
  removeRaw(KEYS.profile);
}

// —— 落点规则 ——

/**
 * 落点表的类型与 `shared/plan.ts` 是同一个（见那边的注释：
 * `virtual` 在本地存档里是绝对路径、在家庭配置里是相对子路径）。
 * 这里只做转出，免得两处各写一份 `Record<string, TargetSpec>` 各自漂移。
 */
export type { TargetMap };

export function loadTargets(): TargetMap {
  return readJson<TargetMap>(KEYS.targets) ?? {};
}

export function saveTargets(targets: TargetMap): void {
  writeJson(KEYS.targets, targets);
}

// —— 同步策略 ——

/**
 * 同步策略的类型定义在 `shared/familyConfig.ts`（家庭级、要上服务端）。
 * 这里保留 `SyncPolicy` 这个名字，因为现有页面都按它 import；
 * 用别名而不是重写一遍接口，是为了让「本地策略」与「家庭策略」在类型上
 * **永远是同一份** —— 两边各写一份，迟早会出现「主模式能改、副模式读不到」的字段。
 */
export type { FamilyPolicy, FamilyPolicy as SyncPolicy };

/** 沿用旧名字。策略默认值只有一处定义，就是 shared/familyConfig.ts */
export const DEFAULT_POLICY: FamilyPolicy = DEFAULT_FAMILY_POLICY;

export function loadPolicy(): FamilyPolicy {
  return { ...DEFAULT_POLICY, ...(readJson<Partial<FamilyPolicy>>(KEYS.policy) ?? {}) };
}

export function savePolicy(policy: FamilyPolicy): void {
  writeJson(KEYS.policy, policy);
}

// —— 外观 / 视觉降级 ——

/**
 * 设备级偏好，与传输设置无关，所以单开一个 key。
 *
 * 取值只认三档；读不出来（老版本没存过、或存坏了）一律回 'auto'，
 * 让设备自动判定接手 —— 比默认「完整效果」安全：低端机上默认完整就是默认掉帧。
 */
export interface AppearancePrefs {
  mode: PerfMode;
}

export const DEFAULT_APPEARANCE: AppearancePrefs = { mode: 'auto' };

export function loadAppearance(): AppearancePrefs {
  const a = readJson<Partial<AppearancePrefs>>(KEYS.appearance);
  const mode = a?.mode;
  return {
    mode: mode === 'full' || mode === 'simplified' || mode === 'auto' ? mode : DEFAULT_APPEARANCE.mode,
  };
}

export function saveAppearance(prefs: AppearancePrefs): void {
  writeJson(KEYS.appearance, prefs);
}

export function loadUiTheme(): UiThemePrefs {
  return normalizeUiTheme(readJson<Partial<UiThemePrefs>>(KEYS.uiTheme) ?? DEFAULT_UI_THEME);
}

export function saveUiTheme(prefs: UiThemePrefs): void {
  writeJson(KEYS.uiTheme, normalizeUiTheme(prefs));
}

// —— 设备标识 ——

/** 首次启动生成并持久化。服务端用它区分设备、做目录隔离与审计 */
export function ensureDeviceId(): string {
  const existing = readRaw(KEYS.deviceId);
  if (existing) return existing;
  const id = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  writeRaw(KEYS.deviceId, id);
  return id;
}

// —— 应用层加密 ——

/**
 * 加密设置。
 *
 * 刻意**不存主密钥本身**：主密钥由口令 + 盐经 PBKDF2 现算，
 * 口令才有资格落在设备上。存 salt 是为了「输一次口令之后不用再输」——
 * 但代价是口令仍是唯一的秘密，所以界面上必须把这句话说给用户听。
 */
export interface CryptoPrefs {
  /** 是否在本地先加密再上传 */
  enabled: boolean;
  /** PBKDF2 的盐（base64）。没有口令时不生成 */
  salt: string;
  /** 迭代次数。随设备性能变，可能与当前默认值不同 */
  iterations: number;
  /** 加密后是否保留原后缀（`.jpg` → `.jpg.nsn`） */
  keepExt: boolean;
  /** 上次输入口令的时间，用于「太久没输过、提醒重新确认」 */
  lastUnlockedAt: number;
}

export const DEFAULT_CRYPTO_PREFS: CryptoPrefs = {
  enabled: false,
  salt: '',
  iterations: 210_000,
  keepExt: true,
  lastUnlockedAt: 0,
};

export function loadCryptoPrefs(): CryptoPrefs {
  return { ...DEFAULT_CRYPTO_PREFS, ...(readJson<Partial<CryptoPrefs>>(KEYS.crypto) ?? {}) };
}

export function saveCryptoPrefs(prefs: CryptoPrefs): void {
  writeJson(KEYS.crypto, prefs);
}

export function clearCryptoPrefs(): void {
  removeRaw(KEYS.crypto);
}

// —— 账本 ——

/** 账本文件可能很大（两万条记录 ≈ 2 MB），所以单独一个 key，不跟配置混在一起 */
export function ledgerStorage(): LedgerStorage {
  return {
    async load() {
      return readRaw(KEYS.ledger);
    },
    async save(payload) {
      writeRaw(KEYS.ledger, payload);
    },
  };
}

export function ledgerSizeBytes(): number {
  return readRaw(KEYS.ledger)?.length ?? 0;
}

export function clearLedger(): void {
  removeRaw(KEYS.ledger);
}

// —— 队列（冷启动恢复用）——

export interface PersistedTask {
  sourceId: string;
  key: string;
  name: string;
  size: number;
  mtime: number;
  albumName?: string;
  takenAt?: number;
  remotePath: string;
}

export function loadQueue(): PersistedTask[] {
  const list = readJson<PersistedTask[]>(KEYS.queue);
  return Array.isArray(list) ? list : [];
}

export function saveQueue(tasks: PersistedTask[]): void {
  if (!tasks.length) {
    removeRaw(KEYS.queue);
    return;
  }
  writeJson(KEYS.queue, tasks);
}

export function clearQueue(): void {
  removeRaw(KEYS.queue);
}

// —— 已授权的目录句柄 ——

/**
 * 用户授权过的目录。
 *
 * 为什么要落盘：队列是**持久化**的，冷启动会把上次没传完的任务原样恢复出来，
 * 里面带着 `dir:` 开头的 key。如果句柄只在内存里，重启后这些任务会全部报
 * 「这个来源里没有某某」—— 而用户什么都没做错，只是关了一次 App。
 *
 * Android 那边 SAF 的持久化授权（takePersistableUriPermission）本来就跨重启有效，
 * iOS 的安全作用域 URL 在没被系统回收前也有效，所以存下来是能用的，
 * 不是存了个死数据。
 */
export interface StoredDirHandle {
  id: string;
  name: string;
  platform: 'android' | 'ios';
  persisted?: boolean;
}

export function loadDirHandles(): StoredDirHandle[] {
  const list = readJson<StoredDirHandle[]>(KEYS.dirHandles);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (h) => h && typeof h.id === 'string' && h.id !== '' && (h.platform === 'android' || h.platform === 'ios'),
  );
}

export function saveDirHandles(handles: Iterable<StoredDirHandle>): void {
  const list = [...handles];
  if (!list.length) {
    removeRaw(KEYS.dirHandles);
    return;
  }
  writeJson(KEYS.dirHandles, list);
}

export function clearDirHandles(): void {
  removeRaw(KEYS.dirHandles);
}

// —— 家庭配置的本地缓存 ——

/**
 * 缓存服务端下发的家庭配置。
 *
 * 缓存的存在理由只有一个：**断网时不能变砖**。NAS 不在线是常态（人在外面上班），
 * 此时 App 必须能按上一次拿到的配置继续备份，而不是把落点全清空。
 * 所以这里的读写**一律不抛错**，坏值当没有。
 *
 * 注意：这份缓存**只读不写回服务端**（除非主模式显式迁移）。
 * 副模式改了本地再被覆盖，会比不让改更让人困惑。
 */
export function loadFamilyConfigCache(): unknown | null {
  return readJson<unknown>(KEYS.familyConfig);
}

export function saveFamilyConfigCache(config: unknown): void {
  writeJson(KEYS.familyConfig, config);
}

export function clearFamilyConfigCache(): void {
  removeRaw(KEYS.familyConfig);
}

// —— 管理员会话 ——

/**
 * 管理员会话令牌。
 *
 * **为什么落盘**（这是个有意的权衡，不是忘了）：
 *   - 会话令牌**有到期时间**（默认 12h，服务端 `expires_at`），且可被服务端单独吊销；
 *     它不是主令牌，落到设备上也拿不到「最终逃生通道」。
 *   - 管理员就是这台手机的主人。每次冷启动都要重输密码，会把「进主模式改一下配置」
 *     这件事变得比不改还累 —— 那用户就会选择不改。
 *   - 想立刻收回：主模式里点「退出管理员」，或服务端吊销那个会话，或等它过期。
 *
 * 到期时间存下来是为了**本地先判一次**：令牌过期后不必发一个注定 401 的请求，
 * 直接回副模式，用户看到的是「会话已过期，请重新输入密码」而不是一个连接错误。
 */
export interface StoredSession {
  token: string;
  expiresAt: number;
  tokenPrefix: string;
  /** 签发时间，只用于展示「本次管理会话还剩多久」 */
  issuedAt: number;
}

export function loadSession(): StoredSession | null {
  const s = readJson<Partial<StoredSession>>(KEYS.session);
  if (!s || typeof s.token !== 'string' || s.token === '') return null;
  if (typeof s.expiresAt !== 'number' || !Number.isFinite(s.expiresAt)) return null;
  return {
    token: s.token,
    expiresAt: s.expiresAt,
    tokenPrefix: typeof s.tokenPrefix === 'string' ? s.tokenPrefix : '',
    issuedAt: typeof s.issuedAt === 'number' ? s.issuedAt : 0,
  };
}

export function saveSession(session: StoredSession): void {
  writeJson(KEYS.session, session);
}

export function clearSession(): void {
  removeRaw(KEYS.session);
}

// —— 续听点 ——

/**
 * 上次听到哪儿了。
 *
 * 校验逻辑在 `shared/resume.ts`（纯函数、有单测），这里只负责读写的容错：
 * 坏值当没有，读不出来就让播放器像往常一样从空开始 —— 冷启动卡在
 * 「恢复上次播放」上，比丢掉续听点糟得多。
 */
export function loadResume(): ResumePoint | null {
  return normalizeResume(readJson<unknown>(KEYS.resume));
}

export function saveResume(point: ResumePoint): void {
  writeJson(KEYS.resume, point);
}

export function clearResume(): void {
  removeRaw(KEYS.resume);
}

/**
 * 首次引导走完了没有。
 *
 * 只认 `'1'`：读不到、读坏了、被别的东西写脏了，一律当「没走过」——
 * 多弹一次引导只是多一次点击，漏弹则会让新用户永远看不到入口。
 * 这个标记不参与连接判断，用户跳过引导也照样能正常用。
 */
export function loadOnboarded(): boolean {
  return readRaw(KEYS.onboard) === '1';
}

export function markOnboarded(): void {
  writeRaw(KEYS.onboard, '1');
}

export function clearOnboarded(): void {
  removeRaw(KEYS.onboard);
}

/** Remove the retired Shiguang-only admin token once clients upgrade to NAS sessions. */
export function clearLegacyGuestInboxSession(): void {
  removeRaw('nas.guestInboxSession.v1');
}
