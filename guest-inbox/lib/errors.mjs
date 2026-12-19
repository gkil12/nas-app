// 统一的 HTTP 错误类型。所有可预期失败都抛 HttpError，
// 由路由层转换为 {error, code, ...extra} 的 JSON 响应。
export class HttpError extends Error {
  constructor(status, code, message, extra = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const bad = (code, message, extra) => new HttpError(400, code, message, extra);
export const unauthorized = (code, message) => new HttpError(401, code, message);
export const forbidden = (code, message) => new HttpError(403, code, message);
export const notFound = (code, message) => new HttpError(404, code, message);
export const conflict = (code, message, extra) => new HttpError(409, code, message, extra);
export const gone = (code, message, extra) => new HttpError(410, code, message, extra);
export const tooLarge = (code, message, extra) => new HttpError(413, code, message, extra);
export const unprocessable = (code, message, extra) => new HttpError(422, code, message, extra);
export const rateLimited = (retryAfter) =>
  new HttpError(429, 'RATE_LIMITED', `尝试次数过多，请 ${retryAfter} 秒后再试`, { retryAfter });
export const insufficientStorage = (code, message) => new HttpError(507, code, message);
