/**
 * 失败分类与退避 —— 决定「重试还是放弃」。
 *
 * 这里最容易犯的错是把所有失败一视同仁地重试：令牌错了会重试到天荒地老，
 * 磁盘满了也会一直重试，用户看到的是队列永远转圈。
 * 所以先分类，再决定退避时长和重试上限。
 */

export type FailureKind =
  /** 网络抖动 / 5xx / 超时 —— 值得自动重试 */
  | 'retry'
  /** 401 令牌无效 —— 必须用户去设置里改，重试无用 */
  | 'auth'
  /** 403/400 路径越界、根未挂载 —— 配置问题，重试无用 */
  | 'config'
  /** 409 冲突、缺片 —— 需要重新协商（重新 init），不是简单重试 */
  | 'renegotiate'
  /** 422 内容哈希不符 —— 服务端已清位图，必须整份重传 */
  | 'restart'
  /** 空间不足 / 目录只读 —— 需要用户处理 */
  | 'storage'
  /** 用户主动取消 */
  | 'canceled'
  /** 未知错误，保守地当作可重试 */
  | 'unknown';

export interface ClassifiedError {
  kind: FailureKind;
  /** 给用户看的一句话，别把 stack 直接甩到界面上 */
  message: string;
  /** 机器可读 code，来自服务端或本地 */
  code: string;
  /** HTTP 状态码，本地错误为 0 */
  status: number;
  /** 是否应该自动重试 */
  retryable: boolean;
  /**
   * 自动重试预算（次数）。
   * restart（哈希不符/全零内容）偶发抖动值得重试，但它是「整份重传」，
   * 成本高、且反复失败意味着源头真有问题，所以预算比网络抖动小得多。
   */
  retryBudget: number;
}

/** 服务端 http.js 里出现的业务 code → 分类。新增 code 忘了登记会落到 unknown（可重试），偏保守 */
const CODE_KIND: Record<string, FailureKind> = {
  NO_TOKEN: 'auth',
  BAD_TOKEN: 'auth',
  OUT_OF_ROOT: 'config',
  ROOT_NOT_MOUNTED: 'config',
  NOT_WRITABLE: 'storage',
  SYMLINK_ESCAPE: 'config',
  BAD_PATH: 'config',
  NO_ROOTS: 'config',
  NOT_FOUND: 'config',
  NOT_A_DIR: 'config',
  BAD_PARAM: 'config',
  BAD_JSON: 'config',
  NO_UPLOAD: 'renegotiate',
  NOT_OPEN: 'renegotiate',
  MISSING_CHUNKS: 'renegotiate',
  CHUNK_RANGE: 'renegotiate',
  CHUNK_SIZE_MISMATCH: 'retry',
  CHUNK_TOO_LARGE: 'config',
  BODY_TOO_LARGE: 'config',
  HASH_MISMATCH: 'restart',
  MERGE_FAILED: 'retry',
  NAME_EXHAUSTED: 'config',
  CLIENT_ABORTED: 'retry',
  NETWORK: 'retry',
  TIMEOUT: 'retry',
  CANCELED: 'canceled',
  /**
   * 本地读取超过预算还没回调（见 shared/timeout.ts）。
   * 归为可重试：绝大多数是原生回调偶发丢失，重开一次流就好。
   * 上限由 MAX_AUTO_RETRY 兜住，不会无声地转下去。
   */
  IO_TIMEOUT: 'retry',
};

const RETRYABLE: ReadonlySet<FailureKind> = new Set<FailureKind>(['retry', 'renegotiate', 'unknown']);
/** 需要「整份重传」的错误（哈希不符、全零内容）。归为可重试，但给更小的预算 */
const RESTARTABLE: ReadonlySet<FailureKind> = new Set<FailureKind>(['restart']);

/** restart 类错误的自动重试预算：整份重传成本高，2 次还不行就标失败等人工 */
export const RESTART_RETRY_BUDGET = 2;

export function classify(status: number, code: string, message: string): ClassifiedError {
  let kind = CODE_KIND[code];
  if (!kind) {
    if (status === 0) kind = 'retry'; // 本地网络错误
    else if (status === 401) kind = 'auth';
    else if (status === 403) kind = 'config';
    else if (status === 404) kind = 'config';
    else if (status === 409) kind = 'renegotiate';
    else if (status === 413) kind = 'config';
    else if (status === 422) kind = 'restart';
    else if (status === 429 || status >= 500) kind = 'retry';
    else if (status >= 400) kind = 'config';
    else kind = 'unknown';
  }
  const isRestart = RESTARTABLE.has(kind);
  const retryable = RETRYABLE.has(kind) || isRestart;
  return {
    kind,
    code: code || 'UNKNOWN',
    status,
    message: message || '未知错误',
    retryable,
    // 不可重试的类别预算为 0；restart（整份重传）给更小的预算；其余网络类给满额。
    retryBudget: !retryable ? 0 : isRestart ? RESTART_RETRY_BUDGET : MAX_AUTO_RETRY,
  };
}

export interface BackoffOptions {
  /** 首次退避时长 */
  baseMs?: number;
  /** 退避上限，避免指数把 ETA 算成几小时 */
  capMs?: number;
  /** 抖动比例，防止同一批任务同时重试形成尖峰 */
  jitter?: number;
}

/**
 * 指数退避 + 抖动。
 * `random` 可注入，测试里传一个确定性函数就能断言具体数值。
 */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions = {},
  random: () => number = Math.random,
): number {
  const base = options.baseMs ?? 800;
  const cap = options.capMs ?? 30_000;
  const jitter = options.jitter ?? 0.25;
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const raw = Math.min(cap, base * 2 ** (safeAttempt - 1));
  const spread = raw * jitter;
  const value = raw - spread + random() * spread * 2;
  return Math.max(0, Math.round(value));
}

/** 单个文件的自动重试上限。超过就标失败等人工介入，别让队列无声地转下去 */
export const MAX_AUTO_RETRY = 5;

/** 退避序列的可读预览，用于「下次重试 12 秒后」这类文案 */
export function describeBackoff(attempt: number, options?: BackoffOptions): string {
  const ms = backoffDelay(attempt, options, () => 0.5);
  if (ms < 1000) return `${ms} 毫秒`;
  return `${Math.round(ms / 1000)} 秒`;
}
