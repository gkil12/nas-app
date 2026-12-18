import { classify, type ClassifiedError, type FailureKind } from '../shared/retry';

/**
 * 客户端统一的错误类型。
 *
 * 服务端的错误体是 `{ error, code }`（见 server/src/http.js），
 * 三种失败必须区分开，否则会做错误的处理：
 *   ① 服务端明确回了业务错误码 → 按 code 分类
 *   ② 网络层根本没通（DNS/连接被拒/超时）→ 状态码 0，可重试
 *   ③ 响应不是 JSON（反代返回了 HTML 登录页是典型）→ 归为配置问题
 */
export class NasError extends Error {
  readonly status: number;
  readonly code: string;
  readonly kind: FailureKind;
  readonly retryable: boolean;
  /** 自动重试预算（次数），restart 类比网络抖动小 */
  readonly retryBudget: number;
  /** 原始响应片段，仅用于日志与「诊断」页，不要直接展示给用户 */
  readonly detail: string;
  /** 触发这个错误的服务端地址，双地址切换时需要知道是哪个失败了 */
  readonly baseUrl: string;

  constructor(classified: ClassifiedError, baseUrl: string, detail = '') {
    super(classified.message);
    this.name = 'NasError';
    this.status = classified.status;
    this.code = classified.code;
    this.kind = classified.kind;
    this.retryable = classified.retryable;
    this.retryBudget = classified.retryBudget;
    this.detail = detail;
    this.baseUrl = baseUrl;
  }

  static local(code: string, message: string, baseUrl = '', detail = ''): NasError {
    return new NasError(classify(0, code, message), baseUrl, detail);
  }

  /** 给用户的一句话，按分类替换成可行动的建议 */
  get hint(): string {
    switch (this.kind) {
      case 'auth':
        return '设备令牌无效，请到「设置 → 连接」重新填写令牌';
      case 'config':
        return '落点或服务器配置有问题，请检查地址与共享文件夹挂载';
      case 'storage':
        return 'NAS 上空间不足或目录只读';
      case 'canceled':
        return '已取消';
      default:
        return '';
    }
  }
}

const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 把任意抛出物规整成可读文本，避免把 stack 甩到界面上 */
export function describeThrown(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export { short };
