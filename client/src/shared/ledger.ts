/**
 * 本地指纹账本 —— 秒传的第二层。
 *
 * 服务端的 sha256 秒传是「精确命中」，但代价是客户端得先把文件完整读一遍算出哈希。
 * 20,000 张照片 / 60 GB 的相册，全量算一遍是几分钟起步的纯 IO，
 * 每次打开 App 都重算一遍是不可接受的。
 *
 * 所以做两段式指纹：
 *   快指纹 = size + mtime + 首尾各 64 KB 的摘要   → O(1) 成本，判断「有没有变」
 *   全指纹 = 完整 sha256                         → 只在快指纹对不上时才重算
 *
 * 账本命中且快指纹一致时，直接复用记录里的全指纹，**一个字节都不用读**。
 * 这是「第二次备份几乎瞬间完成」的原因，也是用户最能感知到的一处体验差异。
 */

export interface LedgerEntry {
  /** 稳定标识：设备内文件 URI；Android 用 content:// ，iOS 用 localIdentifier */
  key: string;
  size: number;
  mtime: number;
  /** 快指纹，用于判定文件是否变更 */
  quick: string;
  /** 全指纹 sha256，秒传用 */
  sha256: string;
  /** 已成功落盘的 NAS 虚拟路径（含落点）。与目标一致才谈得上「跳过」 */
  uploadedTo?: string;
  uploadedAt?: number;
}

export interface ScanMeta {
  size: number;
  mtime: number;
  quick: string;
}

export interface ScanDecision {
  action: 'skip' | 'upload';
  /** 给日志和 UI 用的一句话原因 */
  reason: '已有同内容在目标位置' | '指纹未变，复用记录' | '需要重新计算指纹' | '新文件';
  /** 已知的全指纹；null 表示调用方必须现场计算 */
  sha256: string | null;
}

/**
 * 判断「文件是否被改动」。
 * 只比对快指纹——它已经包含 size、mtime 和首尾内容摘要，
 * 三者同时对上的情况下再改文件而不被发现的概率可以忽略。
 */
export function isUnchanged(entry: LedgerEntry | undefined, meta: ScanMeta): boolean {
  if (!entry) return false;
  return entry.size === meta.size && entry.mtime === meta.mtime && entry.quick === meta.quick;
}

/**
 * 单文件的上传决策。
 *
 * 注意「已落盘到目标位置」的判定是三段与：
 * 快指纹未变 + 有全指纹 + 上次落点与本次目标完全一致。
 * 少任何一段都不能跳过——换了落点就必须重新走 init（服务端会硬链接，依然零流量）。
 */
export function decideScan(
  entry: LedgerEntry | undefined,
  meta: ScanMeta,
  targetPath: string,
): ScanDecision {
  const unchanged = isUnchanged(entry, meta);
  const sha = entry?.sha256 ?? null;

  if (unchanged && sha && entry?.uploadedTo === targetPath) {
    return { action: 'skip', reason: '已有同内容在目标位置', sha256: sha };
  }
  if (unchanged && sha) {
    return { action: 'upload', reason: '指纹未变，复用记录', sha256: sha };
  }
  return {
    action: 'upload',
    reason: entry ? '需要重新计算指纹' : '新文件',
    sha256: null,
  };
}

export interface LedgerStorage {
  load(): Promise<string | null>;
  save(payload: string): Promise<void>;
}

/**
 * 账本。
 *
 * 内存里是 Map，落盘由外部注入（App 写 uni storage，测试写临时文件）。
 * 注入而不是直接调 uni API，是为了让这套逻辑能在 Node 里被真实测到。
 */
export class Ledger {
  private readonly entries = new Map<string, LedgerEntry>();
  private dirty = false;
  private readonly storage: LedgerStorage | undefined;

  /**
   * 注意这里不用 TS 的「参数属性」写法（constructor(private x)）：
   * 那是不可擦除语法，Node 的类型剥离、以及部分构建链都不支持。
   * 显式声明字段是唯一能在所有环境下都成立的形式。
   */
  constructor(storage?: LedgerStorage) {
    this.storage = storage;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): LedgerEntry | undefined {
    return this.entries.get(key);
  }

  /** 记录一次成功落盘。uploadedTo 必须写最终路径——服务端可能因冲突改名 */
  record(entry: LedgerEntry): void {
    this.entries.set(entry.key, { ...entry });
    this.dirty = true;
  }

  /** 上传失败也要记指纹：下次不必重算，但 uploadedTo 保持不动 */
  rememberHash(key: string, meta: ScanMeta, sha256: string): void {
    const prev = this.entries.get(key);
    this.entries.set(key, {
      key,
      size: meta.size,
      mtime: meta.mtime,
      quick: meta.quick,
      sha256,
      uploadedTo: prev?.uploadedTo,
      uploadedAt: prev?.uploadedAt,
    });
    this.dirty = true;
  }

  forget(key: string): void {
    if (this.entries.delete(key)) this.dirty = true;
  }

  /** 源文件已消失：连带清掉，避免账本无限膨胀 */
  retainOnly(keys: ReadonlySet<string>): number {
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (!keys.has(key)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    if (removed) this.dirty = true;
    return removed;
  }

  /** 超过上限时按 uploadedAt 淘汰最旧的，优先淘汰没落盘成功的（它们更没价值） */
  prune(maxEntries: number): number {
    if (maxEntries <= 0 || this.entries.size <= maxEntries) return 0;
    const sorted = [...this.entries.values()].sort((a, b) => {
      const aDone = a.uploadedAt ?? 0;
      const bDone = b.uploadedAt ?? 0;
      return aDone - bDone;
    });
    const drop = sorted.slice(0, this.entries.size - maxEntries);
    for (const e of drop) this.entries.delete(e.key);
    this.dirty = true;
    return drop.length;
  }

  snapshot(): LedgerEntry[] {
    return [...this.entries.values()];
  }

  async load(): Promise<number> {
    if (!this.storage) return 0;
    const raw = await this.storage.load();
    if (!raw) return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 账本损坏不能拖垮同步：当作空的，下次重新算指纹即可
      return 0;
    }
    if (!Array.isArray(parsed)) return 0;
    let loaded = 0;
    for (const item of parsed) {
      const e = item as Partial<LedgerEntry>;
      if (typeof e?.key !== 'string' || typeof e?.sha256 !== 'string') continue;
      if (typeof e.size !== 'number' || typeof e.mtime !== 'number') continue;
      this.entries.set(e.key, {
        key: e.key,
        size: e.size,
        mtime: e.mtime,
        quick: typeof e.quick === 'string' ? e.quick : '',
        sha256: e.sha256,
        uploadedTo: typeof e.uploadedTo === 'string' ? e.uploadedTo : undefined,
        uploadedAt: typeof e.uploadedAt === 'number' ? e.uploadedAt : undefined,
      });
      loaded += 1;
    }
    this.dirty = false;
    return loaded;
  }

  async save(): Promise<boolean> {
    if (!this.storage || !this.dirty) return false;
    await this.storage.save(JSON.stringify(this.snapshot()));
    this.dirty = false;
    return true;
  }
}
