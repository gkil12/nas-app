/**
 * UTF-8 到字节。
 *
 * 为什么值得单独一个模块：`TextEncoder` 是**浏览器对象**，而 App 端的逻辑层
 * 不是 WebView —— uni-app 的逻辑层跑在 V8 / JavaScriptCore 里，这类对象说没就没
 * （`AbortController` 已经栽过一次，症状是「上传进度 0%、不报错、不失败」）。
 *
 * 而在那之前，这个函数在三个文件里各写了一份兜底，实现还都不一样：
 *   · vcard.ts 的兜底处理到 3 字节，基本正确
 *   · crypto.ts 的兜底是 `charCodeAt(i) & 0xff` —— **对非 ASCII 是错的**，
 *     而它恰好用在口令派生的入口上
 * 三份里只有一份是对的，这种「同一个概念多个实现」最后一定会变成
 * 「某个入口悄悄用了错的那份」。所以收成一份。
 *
 * 有 TextEncoder 时直接用原生：字节序列完全一致，不会让任何已有数据失效。
 */

type Encoder = { encode(s: string): Uint8Array };
type EncoderCtor = new () => Encoder;

/**
 * 只缓存**肯定**的结论。
 *
 * 找到了原生实现就一直用它 —— 它不可能中途消失。
 * 没找到则**不缓存**：uni-app 的运行时补丁有可能晚于第一行业务代码注入，
 * 缓存下「没有」就等于把一次时序问题变成永久性的功能缺失
 * （`selectMediaBridge()` 那个坑的翻版）。
 */
let nativeEncoder: Encoder | null = null;

function encoder(): Encoder | null {
  if (nativeEncoder) return nativeEncoder;
  const ctor = (globalThis as { TextEncoder?: EncoderCtor }).TextEncoder;
  if (typeof ctor !== 'function') return null;
  try {
    nativeEncoder = new ctor();
  } catch {
    return null;
  }
  return nativeEncoder;
}

export function utf8Bytes(s: string): Uint8Array {
  const enc = encoder();
  return enc ? enc.encode(s) : utf8BytesPure(s);
}

/**
 * 纯 JS 的 UTF-8 编码。
 *
 * **导出是为了能被直接断言。** 「没有 TextEncoder 时编出来的字节对不对」
 * 这件事没法靠真实环境复现 —— Node 和浏览器一直都有，App 端才有这个问题，
 * 而 App 端恰恰是没法跑测试的那一端。所以把它做成一个可以单独调用的纯函数，
 * 再拿 Node 的 `Buffer.from(s, 'utf8')` 当标准答案逐字节比对。
 *
 * 两条路给出**同一串字节**是这个模块唯一的核心契约，测试里两侧都钉住了。
 *
 * 必须真的算 UTF-8，而不是逐字符截断：代理对（emoji、部分生僻字）要先合成
 * 一个码点，否则会编出两个非法序列 —— 原始实现里 crypto.ts 那份就是错的。
 */
export function utf8BytesPure(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i += 1) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const low = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      } else {
        // 孤立的高位代理。按 WHATWG 的编码算法换成 U+FFFD，
        // 而不是把 0xD800 直接当码点编出去 —— 后者会产出一个**非法的**
        // UTF-8 序列（ED A0 80），解码端会报错或静默丢字符。
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      // 孤立的低位代理同理
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}
