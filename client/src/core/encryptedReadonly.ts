/**
 * 加密目录「只读浏览 / 分享」的纯逻辑（不 import uni，可在 Node 里直接测试）。
 *
 * 诚实边界：
 * - 服务器只有密文，不存口令：口令 → 主密钥只在客户端派生，永远不上传。
 * - 只读 = 禁写禁上传；下载也只能拿到 .nsn 密文，不是明文。
 * - 解密只在客户端内存里做且不落盘（decryptForPreview 只返回内存里的明文字节）。
 * - 本模块只提供「列 .nsn 密文文件名 + 只读分享策略 + 客户端内存解密 helper」；
 *   尚未实现把密文分享给没有口令者的可解密预览。
 */

import { decryptBytes, ENC_SUFFIX } from '../shared/crypto';

/** 是否是加密文件的路径（只看 .nsn 后缀） */
export function isEncryptedPath(path: string): boolean {
  return path.endsWith(ENC_SUFFIX);
}

/**
 * 加密文件的展示名：取 basename 并去掉 .nsn 后缀。
 * 例：`备份/照片/a.jpg.nsn` → `a.jpg`。不是 .nsn 的路径原样返回 basename。
 */
export function displayNameForEncrypted(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const base = cut >= 0 ? path.slice(cut + 1) : path;
  return base.endsWith(ENC_SUFFIX) ? base.slice(0, -ENC_SUFFIX.length) : base;
}

/** 只读分享的三个开关，对应 server/src/features-shares.js 的 allow_list / allow_download / allow_upload */
export interface ReadonlySharePolicy {
  allowList: boolean;
  allowDownload: boolean;
  allowUpload: boolean;
}

/** 只读分享策略：可列目录，禁止下载与上传 */
export function readonlySharePolicy(): ReadonlySharePolicy {
  return { allowList: true, allowDownload: false, allowUpload: false };
}

/**
 * 把分享策略写成一句中文：安全时是只读说明，否则指出哪里不安全。
 * 只读必须是 allowList=true，且 allowDownload / allowUpload 都为 false。
 */
export function readonlyPolicySummary(policy: ReadonlySharePolicy): string {
  const problems: string[] = [];
  if (policy.allowUpload !== false) problems.push('allowUpload 必须为 false（只读分享禁止上传）');
  if (policy.allowDownload !== false) problems.push('allowDownload 必须为 false（只读分享仅可列目录，下载只能拿密文）');
  if (policy.allowList !== true) problems.push('allowList 必须为 true（只读浏览需要列目录）');
  if (problems.length) return `不安全：${problems.join('；')}`;
  return '只读分享：仅允许列出密文文件名，禁止下载与上传（服务器只有密文，不存口令）';
}

/**
 * 客户端内存解密预览：只在内存里把整份 NSN1 密文解成明文，不落盘。
 * masterKey 是 deriveMasterKey 的输出，永远不出客户端。
 */
export async function decryptForPreview(masterKey: Uint8Array, payload: Uint8Array): Promise<Uint8Array> {
  return decryptBytes(masterKey, payload);
}

/** 一条加密文件的只读索引条目。size 是密文字节数 */
export interface EncryptedReadonlyEntry {
  name: string;
  path: string;
  size: number;
}

/**
 * 内存里的加密文件索引：只收 .nsn 路径。
 * 不做 I/O；页面从 listFiles 的返回里过滤后逐条 add。
 */
export class EncryptedReadonlyIndex {
  private readonly entries: EncryptedReadonlyEntry[] = [];

  add(entry: EncryptedReadonlyEntry): EncryptedReadonlyEntry {
    if (!isEncryptedPath(entry.path)) {
      throw new Error(`只读索引只接受 ${ENC_SUFFIX} 结尾的加密文件路径：${entry.path}`);
    }
    const item = { name: entry.name, path: entry.path, size: entry.size };
    const at = this.entries.findIndex((e) => e.path === item.path);
    if (at >= 0) this.entries[at] = item;
    else this.entries.push(item);
    return { ...item };
  }

  list(): EncryptedReadonlyEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  search(query: string): EncryptedReadonlyEntry[] {
    const q = query.trim().toLowerCase();
    if (!q) return this.list();
    return this.entries
      .filter((e) => e.name.toLowerCase().includes(q) || e.path.toLowerCase().includes(q))
      .map((e) => ({ ...e }));
  }
}
