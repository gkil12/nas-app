/**
 * 家庭配置 —— 「配置上移服务端」的客户端纯逻辑层（见 docs/MODE-REFACTOR-PLAN.md 三章）。
 *
 * 这一层刻意不依赖 uni / Pinia / 网络。服务端读回来的那份 JSON 长什么样、
 * 它怎么变成传输队列真正使用的**绝对落点**、老设备上的本地配置怎么迁上来、
 * 目录白名单怎么判断 —— 全都在这里定死。
 *
 * 为什么值得单独抽一层：这几件事**改坏了不会报错**。落点算歪了只会让照片静静
 * 落到别的目录；白名单判断写松了只会让隔离静默失效。它们必须能在 Node 里被单测
 * 钉死，而不是埋在某个 .vue 里靠真机点一遍。
 *
 * ## 一条必须理解的设计：落点是**相对**的
 *
 * 家庭配置是**全家人共享的一份快照**（3.2：单 key JSON），但每个成员的**可写基准目录
 * 不同**（3.6：`users.dirs`，爸爸是 `/chunchu/爸爸`，孩子是 `/chunchu/孩子`）。
 *
 * 所以 `targets[x].virtual` 存的是**相对该成员默认目录**的子路径，而不是绝对路径：
 *
 * ```
 * 配置里        targets['wechatPhoto'] = { virtual: '照片', rule: 'date' }
 * 爸爸派生后     /chunchu/爸爸/照片/2026/10/...
 * 孩子派生后     /chunchu/孩子/照片/2026/10/...
 * ```
 *
 * 如果存绝对路径，这份「共享」配置就变成了「只有最后一个人配的才生效」。
 * `deriveTargets()` 负责把相对变成绝对，`stripRootIfInside()` 负责把老配置里的
 * 绝对路径降级成相对 —— 后者是升级路径上唯一会碰到历史数据的地方。
 */

import {
  normalizeRoot,
  type LayoutRule,
  type TargetMap,
  type TargetSpec,
} from './plan';

// ────────────────────────────── 策略 / 来源 ──────────────────────────────

/**
 * 同步策略（家庭统一）。
 *
 * 定义放在这一层而不是 `platform/storage.ts`：那边是**设备级**存档
 * （地址、令牌、加密口令），这边是**家庭级**策略。方向只能从 shared 指向 platform，
 * 反过来会让纯逻辑层拖上 uni。
 */
export interface FamilyPolicy {
  /** 仅 WiFi 下自动同步，避免吃流量 */
  wifiOnly: boolean;
  /** 仅充电时自动同步，避免耗电 */
  chargingOnly: boolean;
  /** 手机删除文件时是否联动删除 NAS 副本。默认关闭，见 PRD 的「归档不是镜像」 */
  mirrorDeletes: boolean;
  /** 是否保留原始相册结构 */
  keepAlbumStructure: boolean;
  /** 是否在应用前台时才同步（省电，但慢） */
  foregroundOnly: boolean;
  /**
   * 上传限速（kbps）。0 = 不限速。
   * 家用 NAS 的常见痛点：备份把上行带宽吃满，家人看视频卡成 PPT。
   */
  uploadLimitKbps: number;
}

export const DEFAULT_FAMILY_POLICY: FamilyPolicy = {
  wifiOnly: true,
  chargingOnly: true,
  mirrorDeletes: false,
  keepAlbumStructure: true,
  foregroundOnly: false,
  uploadLimitKbps: 0,
};

/**
 * 上传来源的规范 id（3.1「上传来源开关」+ 六章「上传模式重塑」）。
 *
 * 这六个是**新界面**（微信/QQ 式）认的来源；`targets` 里出现的其它 key
 * （比如老版本留下的 `'相机胶卷'`、`'文档'`）一律**照旧保留并照旧生效** ——
 * 升级不该让任何人的既有落点悄悄换地方。
 */
export type SourceId = 'album' | 'screenshot' | 'wechatPhoto' | 'wechatFile' | 'qqPhoto' | 'qqFile';

export const SOURCE_IDS: readonly SourceId[] = [
  'album',
  'screenshot',
  'wechatPhoto',
  'wechatFile',
  'qqPhoto',
  'qqFile',
];

export interface SourceMeta {
  id: SourceId;
  /** 界面上显示的名字 */
  name: string;
  hint: string;
  /** 微信 / QQ / 手机自己拍的 —— 分组用，让 6 个开关不乱 */
  group: '手机' | '微信' | 'QQ';
  /** 建议的默认相对落点 */
  defaultDir: string;
}

export const SOURCE_META: readonly SourceMeta[] = [
  { id: 'album', name: '相机胶卷', hint: '手机自己拍的照片与视频', group: '手机', defaultDir: '照片' },
  { id: 'screenshot', name: '截图', hint: '系统截图，体积小数量多', group: '手机', defaultDir: '截图' },
  { id: 'wechatPhoto', name: '微信照片', hint: '微信里保存到相册的图片', group: '微信', defaultDir: '微信/照片' },
  { id: 'wechatFile', name: '微信文件', hint: '微信里收到的文档、压缩包等', group: '微信', defaultDir: '微信/文件' },
  { id: 'qqPhoto', name: 'QQ 照片', hint: 'QQ 里保存到相册的图片', group: 'QQ', defaultDir: 'QQ/照片' },
  { id: 'qqFile', name: 'QQ 文件', hint: 'QQ 里收到的文档、压缩包等', group: 'QQ', defaultDir: 'QQ/文件' },
];

export type FamilySources = Record<SourceId, boolean>;

/**
 * 默认只开「手机自己拍的」。
 *
 * 微信/QQ 的目录在 Android 11+ 上受 `Android/data` 限制，要用户手动授权一次
 * 才读得到；默认全开会让第一次备份就卡在一个「没有权限」的错误上。
 * 想让谁开，由管理员在主模式里打开 —— 这正是「配置上移」的意义。
 */
export const DEFAULT_FAMILY_SOURCES: FamilySources = {
  album: true,
  screenshot: true,
  wechatPhoto: false,
  wechatFile: false,
  qqPhoto: false,
  qqFile: false,
};

export const EMPTY_TARGETS: TargetMap = {};

// ────────────────────────────── 类型 ──────────────────────────────

/**
 * 落点规则，`virtual` 是**相对成员默认目录**的子路径（`''` = 就落在默认目录里）。
 * 结构与 `shared/plan.ts#TargetSpec` 完全一致，只是含义不同，所以用别名把它标出来。
 */
export type RelativeTargetSpec = TargetSpec;

export interface FamilyCrypto {
  /** 是否启用「上传前在手机本地加密」。口令绝不上移（3.4） */
  enabled: boolean;
}

export interface FamilyConfig {
  /** 服务端每次写入自增。客户端据此决定要不要覆盖本地缓存 */
  version: number;
  updatedAt: number | null;
  targets: Record<string, RelativeTargetSpec>;
  policy: Partial<FamilyPolicy>;
  sources: Partial<FamilySources>;
  crypto: FamilyCrypto;
  /**
   * 服务端那份 JSON 读坏了。
   * 服务端**不静默回落成默认**（那会把「配置被写坏」伪装成「设置回到出厂」），
   * 而是原样报出这一位，让主模式能看到并重写一次修好它。
   */
  broken?: boolean;
}

export const DEFAULT_FAMILY_CONFIG: FamilyConfig = {
  version: 0,
  updatedAt: null,
  targets: {},
  policy: {},
  sources: {},
  crypto: { enabled: false },
};

// ────────────────────────────── 小工具 ──────────────────────────────

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function posixJoin(...parts: string[]): string {
  const segs: string[] = [];
  for (const p of parts) {
    for (const s of String(p ?? '').split('/')) {
      if (s === '' || s === '.') continue;
      if (s === '..') {
        segs.pop();
        continue;
      }
      segs.push(s);
    }
  }
  return '/' + segs.join('/');
}

const clampInt = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : NaN;
  if (Number.isNaN(n)) return fallback;
  return Math.min(Math.max(n, lo), hi);
};

// ────────────────────────────── 规范化 / 合并 ──────────────────────────────

/**
 * 把服务端（或本地缓存）读回来的一份任意 JSON 规范成完整的 `FamilyConfig`。
 *
 * 一个字段一个字段地校，而不是 `{...DEFAULT, ...raw}`：
 * 后者会让 `{ policy: null }` 这种坏值把 `policy` 整个变成 null，
 * 之后每一次读 `config.policy.wifiOnly` 都是在 null 上取值。
 */
export function mergeFamilyConfig(raw: unknown): FamilyConfig {
  const src = isPlainObject(raw) ? raw : {};
  const crypto = isPlainObject(src.crypto) ? src.crypto : {};

  const out: FamilyConfig = {
    version: clampInt(src.version, 0, Number.MAX_SAFE_INTEGER, 0),
    updatedAt: typeof src.updatedAt === 'number' && Number.isFinite(src.updatedAt) ? src.updatedAt : null,
    targets: isPlainObject(src.targets) ? (src.targets as Record<string, RelativeTargetSpec>) : {},
    policy: isPlainObject(src.policy) ? (src.policy as Partial<FamilyPolicy>) : {},
    sources: isPlainObject(src.sources) ? (src.sources as Partial<FamilySources>) : {},
    crypto: { enabled: crypto.enabled === true },
  };
  if (src.broken === true) out.broken = true;
  return out;
}

/**
 * 要不要用远端那份覆盖本地缓存。
 *
 * 三条规则，按重要性排：
 *   ① **坏的那份永不覆盖本地**。服务端 JSON 损坏时 `version` 可能是 0 或旧值，
 *      拿它盖掉本地好配置等于把故障扩散到手机上。
 *   ② 只有**更新的** version 才覆盖。相同 = 零开销，一个字节都不写。
 *   ③ 本地还没有缓存（`cachedVersion < 0`）时一律接受。
 */
export function needsRefresh(cachedVersion: number, remote: FamilyConfig): boolean {
  if (remote.broken) return false;
  if (cachedVersion < 0) return true;
  return remote.version > cachedVersion;
}

/** 用缓存的兜底含义：`-1` = 没有任何缓存 */
export const NO_CACHE = -1;

/** 策略：逐字段取默认值 + 限速档位收敛到合理区间 */
export function resolvePolicy(config: FamilyConfig | null | undefined): FamilyPolicy {
  const p = isPlainObject(config?.policy) ? config!.policy : {};
  return {
    wifiOnly: bool(p.wifiOnly, DEFAULT_FAMILY_POLICY.wifiOnly),
    chargingOnly: bool(p.chargingOnly, DEFAULT_FAMILY_POLICY.chargingOnly),
    mirrorDeletes: bool(p.mirrorDeletes, DEFAULT_FAMILY_POLICY.mirrorDeletes),
    keepAlbumStructure: bool(p.keepAlbumStructure, DEFAULT_FAMILY_POLICY.keepAlbumStructure),
    foregroundOnly: bool(p.foregroundOnly, DEFAULT_FAMILY_POLICY.foregroundOnly),
    // 上限 100 Mbps：填成 999999999 会把队列拖到「看起来卡死」，不如夹住
    uploadLimitKbps: clampInt(p.uploadLimitKbps, 0, 100_000, DEFAULT_FAMILY_POLICY.uploadLimitKbps),
  };
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/** 来源开关：6 个规范来源取默认值；配置里出现的**未知 key 原样保留** */
export function resolveSources(config: FamilyConfig | null | undefined): FamilySources {
  const s = isPlainObject(config?.sources) ? config!.sources : {};
  const out = {} as FamilySources;
  for (const id of SOURCE_IDS) out[id] = bool(s[id], DEFAULT_FAMILY_SOURCES[id]);
  return out;
}

/**
 * 连老 key 一起返回的原始开关表（`sources` 原样 + 6 个规范来源补默认）。
 * 迁移与「老落点还在不在用」的判断需要看到全部 key，所以单开一个函数，
 * 不让 `resolveSources` 的返回类型被 `any` 污染。
 */
export function rawSourceFlags(config: FamilyConfig | null | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const s = isPlainObject(config?.sources) ? config!.sources : {};
  for (const [k, v] of Object.entries(s)) if (typeof v === 'boolean') out[k] = v;
  for (const id of SOURCE_IDS) if (out[id] === undefined) out[id] = DEFAULT_FAMILY_SOURCES[id];
  return out;
}

// ────────────────────────────── 唯一根 / 相对目录 ──────────────────────────────

/**
 * 虚拟路径 → **相对唯一根**的路径。不在根内则返回 `null`。
 *
 * 返回 null 而不是「原样返回」是刻意的：调用方拿到 null 只能选择拒绝，
 * 拿到一个「看似合法但根外」的字符串则可能一路拼进落点里。
 */
export function stripRootIfInside(rootVirtual: string, virtual: string): string | null {
  let root: string;
  try {
    root = normalizeRoot(rootVirtual);
  } catch {
    return null;
  }
  const raw = String(virtual ?? '').trim();
  if (!raw.startsWith('/')) return null;
  let v: string;
  try {
    v = normalizeRoot(raw);
  } catch {
    return null;
  }
  if (v === root) return '';
  return v.startsWith(root + '/') ? v.slice(root.length + 1) : null;
}

/**
 * 规范化「根下相对目录」—— 与 `server/src/paths.js#normalizeRelDir` 同一套语义。
 *
 * 空串 / `'.'` / `'/'` 都表示**根目录本身**（升级前老成员就是这个语义）。
 * 拒绝绝对路径与任何 `..` 段：一个手滑的 `../` 就能把白名单指到根外面。
 */
export function normalizeRelDirInput(
  input: string,
): { ok: true; rel: string } | { ok: false; reason: string } {
  const raw = String(input ?? '').trim().replace(/\\/g, '/');
  if (raw === '' || raw === '.' || raw === '/') return { ok: true, rel: '' };
  if (raw.startsWith('/')) {
    return { ok: false, reason: '必须是根节点下的相对路径，不能以 / 开头' };
  }
  if (raw.split('/').includes('..')) return { ok: false, reason: '不允许包含 ..' };
  const segs: string[] = [];
  for (const s of raw.split('/')) {
    if (s === '' || s === '.') continue;
    // 控制字符与 Windows/群晖不接受的字符会变成「传上去 DSM 里看不见」，直接拒
    if (/[\u0000-\u001f\u007f]/.test(s)) return { ok: false, reason: '含有不可见字符' };
    if (/[<>:"|?*]/.test(s)) return { ok: false, reason: `目录名不能含有 < > : " | ? * 里的字符` };
    segs.push(s);
  }
  return { ok: true, rel: segs.join('/') };
}

/** 虚拟路径 = 唯一根 + 相对目录。相对目录为空 → 就是根本身 */
export function relDirVirtual(rootVirtual: string, relDir: string): string {
  const root = normalizeRoot(rootVirtual);
  const r = normalizeRelDirInput(relDir);
  if (!r.ok) throw new Error(r.reason);
  return r.rel ? posixJoin(root, r.rel) : root;
}

/** 相对目录 → 给用户看的名字。空串 = 根目录本身 */
export function dirLabel(relDir: string, rootName = '家庭根目录'): string {
  const r = normalizeRelDirInput(relDir);
  const rel = r.ok ? r.rel : String(relDir ?? '');
  return rel === '' ? rootName : rel;
}

/**
 * 段级包含判断 —— 与 `server/src/paths.js#within` 同一套语义。
 *
 * **必须按路径段比，不能按字符串前缀比**：`/chunchu/孩子2` 以
 * `/chunchu/孩子` 为字符串前缀，但它是另一位的目录。用 `startsWith` 的话，
 * 孩子的设备就能写到「孩子2」里 —— 而且**不会报任何错**。
 */
export function within(candidate: string, base: string): boolean {
  const c = normalizeRelDirInput(candidate);
  const b = normalizeRelDirInput(base);
  if (!c.ok || !b.ok) return false;
  if (b.rel === '') return true;
  return c.rel === b.rel || c.rel.startsWith(b.rel + '/');
}

/** 两个相对目录是否互相嵌套（把 `爸爸` 与 `爸爸/照片` 分给两人 → 隔离失效） */
export function relOverlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

export interface DirConflict {
  a: string;
  b: string;
}

/**
 * 一批相对目录里有没有互相嵌套的。只用于**本地预检**（把话说在前面），
 * 权威判定在服务端 `PUT /users/:id/dirs`。
 */
export function conflictsWithin(dirs: readonly string[]): DirConflict[] {
  const out: DirConflict[] = [];
  const seen: string[] = [];
  for (const d of dirs) {
    const n = normalizeRelDirInput(d);
    const rel = n.ok ? n.rel : String(d ?? '');
    for (const prev of seen) {
      if (relOverlaps(prev, rel)) out.push({ a: prev, b: rel });
    }
    seen.push(rel);
  }
  return out;
}

/**
 * 「这个成员的新分配」与「其它成员的分配」撞不撞。
 * `others` 传进来的是**已经展开成相对目录**的别人的白名单。
 */
export function conflictsWithOthers(
  mine: readonly string[],
  others: readonly string[],
): DirConflict[] {
  const out: DirConflict[] = [];
  for (const m of mine) {
    for (const o of others) {
      if (relOverlaps(m, o)) out.push({ a: m, b: o });
    }
  }
  return out;
}

// ────────────────────────────── 派生：相对 → 绝对 ──────────────────────────────

export interface SkippedTarget {
  sourceId: string;
  virtual: string;
  reason: string;
}

export interface DerivedTargets {
  /** 绝对落点，结构可**原样喂给** `shared/plan.ts` 的 resolveRemotePath */
  targets: TargetMap;
  /** 被丢掉的落点。不静默吞掉 —— 主模式要把它们列出来让管理员重配 */
  skipped: SkippedTarget[];
}

export interface DeriveOptions {
  /** 该成员的**默认目录**（`users.dirs[0]` 的虚拟路径），如 `/chunchu/孩子` */
  baseVirtual: string;
  /** 唯一根，如 `/chunchu`。老配置里的绝对落点靠它降级 */
  rootVirtual: string;
}

/**
 * 把家庭配置里的**相对落点**派生成传输队列真正使用的**绝对落点**。
 *
 * 老配置里的绝对路径（如 `/chunchu/照片`）在这里降级：先去掉根前缀得到
 * `照片`，再拼到当前成员的默认目录上 → `/chunchu/孩子/照片`。
 * 这样升级前配过落点的设备不用重配，而每个成员又各自落在自己那一份里。
 *
 * 落在根外面的老落点**直接丢掉并记录**，不会「原样带过去」——
 * 带过去等于在成员白名单外造了一个落点，服务端会 403，而用户只会看到
 * 「备份失败」四个字。
 */
export function deriveTargets(config: FamilyConfig | null | undefined, opts: DeriveOptions): DerivedTargets {
  let base: string;
  try {
    base = normalizeRoot(opts.baseVirtual);
  } catch {
    return {
      targets: {},
      skipped: [{ sourceId: '(全部)', virtual: String(opts.baseVirtual ?? ''), reason: '成员默认目录不是合法的绝对路径' }],
    };
  }

  const targets: TargetMap = {};
  const skipped: SkippedTarget[] = [];
  const raw = isPlainObject(config?.targets) ? config!.targets : {};

  for (const [sourceId, spec] of Object.entries(raw)) {
    if (!isPlainObject(spec)) continue;
    const virtualRaw = String((spec as { virtual?: unknown }).virtual ?? '');

    let rel: string;
    if (virtualRaw.startsWith('/')) {
      // 老配置：绝对落点 → 去掉根前缀降级为相对
      const r = stripRootIfInside(opts.rootVirtual, virtualRaw);
      if (r === null) {
        skipped.push({ sourceId, virtual: virtualRaw, reason: `落点不在唯一根 ${opts.rootVirtual} 内` });
        continue;
      }
      rel = r;
    } else {
      rel = virtualRaw;
    }

    const norm = normalizeRelDirInput(rel);
    if (!norm.ok) {
      skipped.push({ sourceId, virtual: virtualRaw, reason: norm.reason });
      continue;
    }

    const rule = (spec as { rule?: unknown }).rule;
    targets[sourceId] = {
      ...(spec as RelativeTargetSpec),
      // 缺 rule 时给 'date'：与 defaultSpec 一致，也是绝大多数人想要的
      rule: isLayoutRule(rule) ? rule : 'date',
      virtual: norm.rel ? posixJoin(base, norm.rel) : base,
    };
  }

  return { targets, skipped };
}

function isLayoutRule(v: unknown): v is LayoutRule {
  return v === 'date' || v === 'album' || v === 'flat' || v === 'custom';
}

/** 反向：把绝对落点收回成相对（主模式编辑时显示「相对默认目录」的那一格） */
export function toRelativeTarget(spec: TargetSpec, opts: DeriveOptions): RelativeTargetSpec | null {
  let base: string;
  try {
    base = normalizeRoot(opts.baseVirtual);
  } catch {
    return null;
  }
  const v = String(spec.virtual ?? '');
  let rel: string;
  if (v === base) rel = '';
  else if (v.startsWith(base + '/')) rel = v.slice(base.length + 1);
  else rel = stripRootIfInside(opts.rootVirtual, v) ?? '';
  return { ...spec, virtual: rel };
}

/** 落点的展示文案。副模式只看到「存入：家里的 NAS」，主模式才看到真实路径 */
export function describeTarget(spec: TargetSpec | undefined, fallback = '未配置'): string {
  if (!spec) return fallback;
  const v = String(spec.virtual ?? '').trim();
  return v === '' ? '（默认目录）' : v;
}

// ────────────────────────────── 老设备迁移（D5） ──────────────────────────────

export interface MigrationResult {
  config: FamilyConfig;
  /** 没能迁过来的落点（不在唯一根内 / 结构坏），主模式要列出来 */
  dropped: SkippedTarget[];
}

/**
 * 把**本机**既有的 targets / policy 抬成一份家庭配置（D5：首次进主模式时一键推上服务端）。
 *
 * 两个要点：
 *   - 本机 targets 里的 `virtual` 是**绝对**的，必须去掉根前缀再存，否则
 *     这份「家庭共享」配置会带着某台手机的绝对路径，别人一并就落到别人的位置上。
 *   - `crypto` 只搬**开关**，不带口令。服务端会直接拒收任何含口令的字段（3.4），
 *     所以这里连试都不试。
 */
export function buildInitialConfig(
  localTargets: TargetMap,
  localPolicy: Partial<FamilyPolicy>,
  rootVirtual: string,
): MigrationResult {
  const targets: Record<string, RelativeTargetSpec> = {};
  const dropped: SkippedTarget[] = [];

  for (const [sourceId, spec] of Object.entries(localTargets ?? {})) {
    if (!spec) continue;
    const abs = String(spec.virtual ?? '');
    const r = stripRootIfInside(rootVirtual, abs);
    if (r === null) {
      dropped.push({
        sourceId,
        virtual: abs,
        reason: abs.startsWith('/') ? `不在唯一根 ${rootVirtual} 内` : '降级后不是合法路径',
      });
      continue;
    }
    targets[sourceId] = { ...spec, virtual: r };
  }

  return {
    config: {
      ...DEFAULT_FAMILY_CONFIG,
      targets,
      policy: { ...localPolicy },
      crypto: { enabled: false },
    },
    dropped,
  };
}

/**
 * 把「本机 crypto 开关」搬进家庭配置。
 *
 * 单独一个函数是为了让「口令不上移」这件事在代码里有名字：
 * 这里**只读 `enabled`**，其余字段（salt / iterations / 口令）一个都不碰。
 */
export function cryptoFlagOnly(enabled: boolean): FamilyCrypto {
  return { enabled: enabled === true };
}

// ────────────────────────────── 存储就绪判定 ──────────────────────────────

export interface DirEntry {
  /** 根下相对路径。`''` = 根目录本身 */
  dir: string;
  /** 绝对虚拟路径 */
  virtual: string;
  /** NAS 上**实际存在**。false = 管理员还没点「创建并分配」 */
  exists: boolean;
}

/**
 * 副模式在上传前预检用。
 *
 * 一道闸落在服务端（`MEMBER_DIR_MISSING`，409）；这只是把同一件事**提前**说出来，
 * 免得家人传了几百 MB 才看到失败。两边判据必须一致：都看「有没有至少一个已存在的分配目录」。
 */
export function storageReadyOf(dirs: readonly DirEntry[] | undefined | null): boolean {
  if (!Array.isArray(dirs)) return false;
  return dirs.some((d) => d && d.exists === true);
}

/** 管理员要建的目录（还没存在的那些），用来驱动「创建并分配」按钮 */
export function missingDirs(dirs: readonly DirEntry[] | undefined | null): DirEntry[] {
  if (!Array.isArray(dirs)) return [];
  return dirs.filter((d) => d && d.exists !== true);
}
