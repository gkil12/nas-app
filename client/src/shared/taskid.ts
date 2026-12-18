/**
 * 任务 id 的宽松匹配。
 *
 * 为什么需要一个「宽松」的匹配：详情页的 id 是**从 URL 里来的**，而 URL 上的
 * 编码/解码在各端不一致 —— H5 由浏览器自动解码，App / 小程序端则可能原样透传
 * `encodeURIComponent` 之后的字符串。
 *
 * 我们的 id 恰好是最容易被这事坑到的形状：`${sourceId}::${key}`，
 * 而 `key` 里带冒号、斜杠、甚至**已经编码过一次的百分号序列**
 * （`dir:` 前缀的 handleId / documentId 就是这样，见 shared/dirkey.ts）。
 *
 * 只认一种长相的后果，是详情页永远显示「找不到这条任务」，
 * 而它在 H5 预览里一切正常 —— 又一个只在真机上现形的坑。
 *
 * 抽成纯函数是为了能被断言钉住：这段逻辑一旦错，错得毫无声息。
 */

/** 解码绝不能把整次匹配弄挂：畸形百分号序列（如 `%E0%A4%A`）会抛 URIError */
export function decodeMaybe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * 在候选集合里找出 `rawId` 指向的那一个。
 *
 * 三条路都试，顺序对外不敏感（同一时刻只有一种成立）：
 *   ① 原样 —— 端上已经解码过了
 *   ② 解码一次 —— 端上透传了编码后的串
 *   ③ 把候选**编码一次**再比 —— 兜住「两边都编码」以及 id 内含百分号的场景
 *
 * 泛型只要求有 `id`，于是它能在测试里用普通对象跑，不必把 store 拖进 Node。
 */
export function matchTaskId<T extends { id: string }>(
  items: readonly T[],
  rawId: string,
): T | null {
  const raw = String(rawId ?? '');
  if (!raw) return null;

  for (const item of items) {
    if (item.id === raw) return item;
  }

  const decoded = decodeMaybe(raw);
  if (decoded !== raw) {
    for (const item of items) {
      if (item.id === decoded) return item;
    }
  }

  for (const item of items) {
    if (encodeURIComponent(item.id) === raw) return item;
  }

  return null;
}
