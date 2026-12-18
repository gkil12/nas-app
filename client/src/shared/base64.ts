/**
 * 字节 → base64 / data URL。
 *
 * 复用运行时编码器，旧版 WebView 使用分块兼容路径。
 */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * 字节 → base64 字符串（带 `=` 填充）。
 *
 * 每块是 3 的倍数，只有最后一块会补齐。避免每个输出字符都占一个数组槽。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  const parts: string[] = [];
  const stride = 3 * 4096;
  for (let i = 0; i < bytes.length; i += stride) {
    const part = bytes.subarray(i, i + stride);
    parts.push(typeof btoa === 'function' ? btoa(String.fromCharCode(...part)) : encodeBlock(part));
  }
  return parts.join('');
}

function encodeBlock(bytes: Uint8Array): string {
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
