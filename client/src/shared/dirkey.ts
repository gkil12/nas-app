/**
 * 来源 key 的编解码 —— 队列里每个文件的 `SourceFile.key` 前缀分发的依据。
 *
 * 放在 shared 而不是 store 里，是因为这是**纯字符串处理**：
 * 它不该为了被测一次就把 pinia 和 vue 拖进 Node 的测试进程，
 * 而它又恰恰是最容易静默出错的一环 —— 编码错了不会抛异常，
 * 只会让上传时「找不到这个来源」，报一句谁都看不懂的错。
 */

/** 授权目录来源的前缀。其余 key 一律回落给 uni 来源 */
export const DIR_KEY_PREFIX = 'dir:';

export function isDirKey(key: string): boolean {
  return key.startsWith(DIR_KEY_PREFIX);
}

/**
 * 拼一个授权目录来源的 key，形如 `dir:<enc(handleId)>:<enc(documentId)>`。
 *
 * **两段都要 URL 编码，这不是洁癖。** Android 的 handleId 是
 * `content://com.android.externalstorage.documents/tree/primary%3ADCIM`，
 * 里面天生带 `:` 和 `/`；documentId 是 `primary:DCIM/Screenshots`，也带 `:`。
 * 早先直接 `handleId + ':' + documentId`、读的时候用 `indexOf(':')` 切，
 * 结果切在 `content` 后面 —— 句柄永远查不到，于是静默回落成 uni 来源，
 * 症状是「目录浏览得好好的，一点备份就报这个来源里没有某某」。
 * 编码之后两段里只剩下 `%xx` 和普通字符，`:` 就成了可靠的分隔符。
 */
export function dirKeyOf(handleId: string, documentId: string): string {
  return `${DIR_KEY_PREFIX}${encodeURIComponent(handleId)}:${encodeURIComponent(documentId)}`;
}

/**
 * 拆解授权目录来源的 key。与 `dirKeyOf` 严格互逆。
 *
 * 单独导出而不是在 store 里内联，是为了让「真机上的内容 URI 长什么样」
 * 这件事能在 Node 里用断言钉住 —— 这一层唯一不可测的是反射调用，
 * 凡是能测的都不该留给真机去发现。
 */
export function parseDirKey(key: string): { handleId: string; documentId: string } | null {
  if (!isDirKey(key)) return null;
  const rest = key.slice(DIR_KEY_PREFIX.length);
  const at = rest.indexOf(':');
  if (at < 0) return null;
  try {
    return {
      handleId: decodeURIComponent(rest.slice(0, at)),
      documentId: decodeURIComponent(rest.slice(at + 1)),
    };
  } catch {
    // 手工改过、或旧版本写下的键：当作不认识的来源交给上层回落，
    // 不要在这里抛 —— 一条脏记录不该让整个队列起不来
    return null;
  }
}
