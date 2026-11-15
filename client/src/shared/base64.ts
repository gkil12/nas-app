/**
 * 字节 → base64 / data URL。
 *
 * 纯函数，不依赖 `btoa` / `Buffer`：
 *   · `btoa` 在 App 的 WebView 里有没有要看运行时；
 *   · `Buffer` 在真机上根本不存在（H5 也没有）。
 * 所以自己按 base64 表手算，与 native-file-read.ts 里的 `base64ToBytes`
 * 互为反函数，两边都不碰宿主能力。
 */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * 字节 → base64 字符串（带 `=` 填充）。
 *
 * 缩略图场景一次几 KB 到几十 KB，逐三字节拼装即可；
 * 不在这里做分块优化，保持可读、可测。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const n = bytes.length;
  const out: string[] = new Array(Math.ceil(n / 3) * 4);
  let k = 0;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < n ? bytes[i + 1] : 0;
    const b2 = i + 2 < n ? bytes[i + 2] : 0;
    out[k++] = B64_ALPHABET[b0 >> 2];
    out[k++] = B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out[k++] = i + 1 < n ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out[k++] = i + 2 < n ? B64_ALPHABET[b2 & 63] : '=';
  }
  return out.join('');
}

/** 字节 + MIME → 可直接塞进 `<image src>` 的 data URL */
export function bytesToDataUrl(bytes: Uint8Array, mime = 'image/jpeg'): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}
