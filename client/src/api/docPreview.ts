import type { HttpMethod } from './http';
import type { NasClient } from './client';

export type DocKind = 'text' | 'markdown' | 'pdf' | 'image' | 'video' | 'unsupported' | 'binary';
export interface DocPreview {
  kind: DocKind;
  content?: string;
  truncated?: boolean;
  name: string;
  size?: number;
  mtime?: number;
  url?: string;
  message?: string;
}
export interface DocPreviewApi {
  preview(path: string, signal?: AbortSignal): Promise<DocPreview>;
}

export type MarkdownBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'code'; text: string; language: string }
  | { kind: 'bullet' | 'quote' | 'paragraph'; text: string }
  | { kind: 'rule' };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const number = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const kinds = new Set(['text', 'markdown', 'pdf', 'image', 'video', 'unsupported', 'binary']);
const fileType = (name: string): DocKind => {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (/^(txt|log|json|xml|csv|ini|conf|yaml|yml|js|ts|css|html|py|go|rs|java|c|h|cpp|cxx|cc|sh|bat|ps1|sql|toml)$/.test(ext)) return 'text';
  if (/^(md|markdown|mdx)$/.test(ext)) return 'markdown';
  if (ext === 'pdf') return 'pdf';
  if (/^(jpg|jpeg|png|gif|webp|bmp|avif|svg|heic)$/.test(ext)) return 'image';
  if (/^(mp4|mov|m4v|webm|mkv|avi|3gp)$/.test(ext)) return 'video';
  return 'unsupported';
};

/** 兼容 { preview } / { data } 包裹与裸响应，相对媒体地址对齐此次连接线路。 */
export function normalizeDocPreview(raw: unknown, requestPath: string, baseUrl = ''): DocPreview {
  const root = obj(raw), wrapped = obj(root.preview ?? root.data);
  const data = Object.keys(wrapped).length ? wrapped : root;
  const name = str(data.name) || requestPath.split(/[\\/]/).filter(Boolean).pop() || '文件预览';
  const inferred = fileType(name);
  const kindValue = str(data.kind).toLowerCase();
  const kind: DocKind = kinds.has(kindValue) ? kindValue as DocKind : inferred;
  const rawUrl = str(data.url).trim();
  const safeProtocol = /^(https?:|blob:|data:)/i.test(rawUrl);
  const url = rawUrl ? (safeProtocol ? rawUrl : !/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) && !rawUrl.startsWith('//')
    ? `${baseUrl.replace(/\/+$/, '')}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}` : undefined) : undefined;
  return {
    kind, name, url, size: number(data.size), mtime: number(data.mtime),
    content: typeof data.content === 'string' ? data.content : typeof data.text === 'string' ? data.text : undefined,
    truncated: data.truncated === true || data.isTruncated === true,
    message: str(data.message) || undefined,
  };
}

/**
 * 文档接口独立于内核的 NasClient；沿用其已协商线路、Bearer 和平台适配器。
 * 预览响应含短时 url 时不加 dl 参数，下载在调用方显式带 dl=1。
 */
export function createDocPreviewApi(client: NasClient): DocPreviewApi {
  const send = client as unknown as {
    request: <T>(method: HttpMethod, path: string, options?: { query?: Record<string, string | number | undefined | null>; signal?: AbortSignal; timeoutMs?: number }) => Promise<T>;
  };
  return {
    async preview(path, signal) {
      const raw = await send.request<unknown>('GET', '/api/v1/files/preview', { query: { path }, signal, timeoutMs: 30_000 });
      return normalizeDocPreview(raw, path, client.baseUrl);
    },
  };
}

export function docMediaHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** 将短时相对媒体地址与当前服务端对齐；不接受 javascript: 等协议。 */
export function resolveMediaUrl(raw: string | undefined, baseUrl: string): string | undefined {
  const url = raw?.trim() ?? '';
  if (!url) return undefined;
  if (/^(https?:|blob:|data:)/i.test(url)) return url;
  if (url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) return undefined;
  return `${baseUrl.replace(/\/+$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
}

/** 后端若不返回短时地址，使用具有 Bearer 鉴权的同一只读下载端点。 */
export function docPreviewUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/v1/files/preview?path=${encodeURIComponent(path)}`;
}

const escapeHtml = (text: string): string => text
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** 轻量 Markdown 解析：安全转义 → 行内样式与块级；绝不透传原始 HTML。 */
export function markdownToSafeHtml(input: string): string {
  const code: string[] = [];
  const safe = escapeHtml(input).replace(/\r\n?/g, '\n').replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, lang: string, body: string) => {
    code.push(`<pre class="md-code" data-lang="${lang.trim()}"><code>${body.replace(/\n$/, '')}</code></pre>`);
    return `\n@@DOC_CODE_${code.length - 1}@@\n`;
  }).split('\n').map((line) => {
    const token = /^\s*@@DOC_CODE_(\d+)@@\s*$/.exec(line);
    if (token) return code[Number(token[1])] ?? '';
    const heading = /^\s*(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) return `<h${heading[1].length} class="md-h md-h${heading[1].length}">${inline(heading[2])}</h${heading[1].length}>`;
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return '<div class="md-rule" aria-hidden="true"></div>';
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line) ?? /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (bullet) return `<div class="md-bullet"><span class="md-dot">•</span><span>${inline(bullet[1])}</span></div>`;
    if (/^\s*>\s?/.test(line)) return `<div class="md-quote">${inline(line.replace(/^\s*>\s?/, ''))}</div>`;
    if (line.trim() === '') return '<div class="md-gap" aria-hidden="true"></div>';
    return `<div class="md-p">${inline(line)}</div>`;
  }).join('\n');
  return safe;
}

function inline(escaped: string): string {
  const memo: string[] = [];
  const keep = (html: string): string => `@@DOC_INLINE_${memo.push(html) - 1}@@`;
  return escaped
    .replace(/`([^`]+)`/g, (_m, body: string) => keep(`<code class="md-inline">${body}</code>`))
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label: string, href: string) => {
      const target = href.replace(/&amp;/g, '&');
      if (!/^(https?:\/\/|mailto:|#)/i.test(target)) return m;
      return keep(`<a class="md-link" href="${href}" target="_blank" rel="noopener noreferrer">${emphasis(label)}</a>`);
    })
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '<strong>$2</strong>')
    .replace(/(?<!\w)\*(?=\S)([^*]+?)(?<=\S)\*/g, '<em>$1</em>')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '<del>$1</del>')
    .replace(/@@DOC_INLINE_(\d+)@@/g, (_m, i: string) => memo[Number(i)] ?? '');
}
function emphasis(escaped: string): string {
  return escaped.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '<strong>$2</strong>');
}

/** 用户主动打开：浏览器新标签，App 交给系统浏览器。窗口必须从点击回调同步打开以避开弹窗拦截。 */
export function openDocInBrowser(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  const win = typeof window !== 'undefined' ? window : undefined;
  const plus = (globalThis as { plus?: { runtime?: { openURL?: (url: string) => void } } }).plus;
  if (typeof plus?.runtime?.openURL === 'function') plus.runtime.openURL(url);
  else if (win) win.open(url, '_blank', 'noopener,noreferrer');
  else uni.setClipboardData({ data: url });
}
