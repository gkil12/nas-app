/**
 * 配对 / 邀请 payload 的编解码 —— 扫码的核心格式。
 *
 * 两种二维码，两种含义，**刻意用不同 scheme 分开**：
 *
 * ① `nassync://pair` —— 「我已经有一把令牌了，把它抄给你」。
 *    旧做法，仅保留兼容：管理员把自己的令牌编进二维码。问题是发出去的是
 *    **管理员自己的凭据** —— 家人手机拿着一把和他一样的令牌，出问题时
 *    没法只收掉那一台。
 *
 * ② `nassync://join` —— 「这是邀请码，你去换一把属于你自己的令牌」。
 *    现行做法。二维码里放的是一次性的邀请码，家人扫码后调
 *    `POST /family/invite/redeem` 换成一把绑定该成员、可单独吊销的令牌。
 *    二维码里**没有令牌**，所以码被谁拍到了也不等于拿到了访问权
 *    —— 它只能被兑换一次。
 *
 * 为什么不用 URLSearchParams / URL：
 *   这段代码运行在 App 的逻辑层（不是 WebView），`URLSearchParams` 这类 Web API
 *   **可能不存在**（和 AbortController / Blob 一个道理，见 shared/abort.ts 的取舍）。
 *   所以只依赖 `encodeURIComponent` / `decodeURIComponent` —— ES3 就有的内置函数，
 *   任何 JS 引擎都有。
 */

/** 二维码文本的 scheme 前缀。约定格式：nassync://pair?u=..&w=..&t=.. */
export const PAIR_SCHEME = 'nassync://pair';
/** 邀请二维码的 scheme。格式：nassync://join?u=..&w=..&c=..&m=.. */
export const JOIN_SCHEME = 'nassync://join';

/** 邀请码里的附加接入线路（与 connection.ConnectionRoute 同形，只带最少的 kind/url） */
export const INVITE_ROUTE_KINDS = ['ipv6', 'p2p', 'tailscale', 'cloudflare', 'relay'] as const;
export type InviteRouteKind = (typeof INVITE_ROUTE_KINDS)[number];
export interface InviteRoute {
  kind: InviteRouteKind;
  url: string;
}

export interface PairPayload {
  /** 内网地址，必填。例如 http://192.0.2.189:8686 */
  lanUrl: string;
  /** 公网地址，可空。 */
  wanUrl: string;
  /** 令牌，必填。 */
  token: string;
}

/** 邀请二维码的内容。注意这里**没有令牌** —— 只有一张一次性的票 */
export interface InvitePayload {
  /** 内网、公网至少填一项 */
  lanUrl: string;
  /** 公网地址，可空 */
  wanUrl: string;
  /** 邀请码**原文**（16 位，不带分组横线）。二维码越短越容易扫到 */
  code: string;
  /**
   * 被邀请的成员名。**只用来显示**「你要加入的是『小姨』这块位置」，
   * 不做任何归属判定 —— 归属由服务端在兑换时按邀请码里记的 user_id 决定。
   * 一个能靠二维码文本改写归属的实现，等于把权限交给了改二维码的人。
   */
  member: string;
  /** 可选：邀请人当前档案里的进阶接入线路（IPv6 / P2P / Tailscale / Cloudflare / 中转） */
  routes?: InviteRoute[];
}

/**
 * 解析 `<scheme>?k=v&k=v`。任何一处不对劲都返回 null，绝不吐半成品。
 * 抽成公用是因为两种码的查询串格式完全相同 —— 两处各写一份的话，
 * 「非法百分号编码算不算失败」这种判断迟早会有一边写歪。
 */
function parseQuery(scheme: string, text: string): Record<string, string> | null {
  const s = (text ?? '').trim();
  if (!s.startsWith(`${scheme}?`)) return null;

  const query = s.slice(scheme.length + 1);
  const out: Record<string, string> = {};
  for (const kv of query.split('&')) {
    const eq = kv.indexOf('=');
    if (eq <= 0) continue;
    const key = kv.slice(0, eq);
    let val = '';
    try {
      val = decodeURIComponent(kv.slice(eq + 1));
    } catch {
      // 非法百分号编码 —— 这不是我们生成的码
      return null;
    }
    out[key] = val;
  }
  return out;
}

/** 把 payload 编成可放进二维码的纯 ASCII 文本。 */
export function encodePairPayload(p: PairPayload): string {
  const parts = [`u=${encodeURIComponent(p.lanUrl)}`];
  if (p.wanUrl) parts.push(`w=${encodeURIComponent(p.wanUrl)}`);
  parts.push(`t=${encodeURIComponent(p.token)}`);
  return `${PAIR_SCHEME}?${parts.join('&')}`;
}

/**
 * 从二维码文本还原 payload。任何一处不对劲都返回 null，绝不吐半成品：
 * 扫到一个不认识的码 / 缺字段 / 编码非法，都算「这不是配对码」，由调用方提示用户。
 */
export function decodePairPayload(text: string): PairPayload | null {
  const out = parseQuery(PAIR_SCHEME, text);
  if (!out) return null;
  const lanUrl = out['u'];
  const token = out['t'];
  if (!lanUrl || !token) return null;
  return { lanUrl, wanUrl: out['w'] ?? '', token };
}

/* ─────────── 邀请码 ─────────── */

/**
 * 邀请码字母表（Crockford base32）：**与服务端 `server/src/routes/family.js`
 * 的 `CODE_ALPHABET` 必须一致**，单测里锁着这一点。
 *
 * 内容是 `0-9` + 去掉 `I / L / O / U` 的字母，**正好 32 个字符**。
 * 长度是硬要求：服务端按「随机字节 % 32」生成，只有长度整除 256 时
 * 每一位才均匀。写成 31 个字符（比如「去掉 0/O/1/I/L」那种更直觉的写法）
 * 会让前 8 个字符概率高一倍 —— 静默的熵损失，不报任何错。
 *
 * 客户端这份是为了「用户手输时能立刻按组显示、并指出是哪一位错了」，
 * 而不是等一次网络往返才换回一句「格式不对」。
 */
export const INVITE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const INVITE_CODE_LEN = 16;

/**
 * 归一化用户手输的码：去掉空格 / 横线 / 下划线，转大写。
 *
 * **不做「易混字符纠正」**（比如把 O 猜成 0）。字母表里 O / I / L / U 都不存在，
 * 所以「用户输入了 O」这件事本身只说明他抄错了，而猜成哪个字符都可能猜反 ——
 * 猜错的结果与「直接重抄一遍」完全一样，却多了一次静默的猜测。
 * 宁可如实报错，让 `inviteCodeProblem` 明确指出是哪一位。
 */
export function normalizeInviteCode(input: string): string | null {
  const t = String(input ?? '')
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
  if (t.length !== INVITE_CODE_LEN) return null;
  for (const ch of t) if (!INVITE_CODE_ALPHABET.includes(ch)) return null;
  return t;
}

/**
 * 手输的码到底哪儿不对。返回 null = 没问题。
 *
 * 存在的理由：只说「格式不对」的话，用户对着 16 位码一位位找错会疯。
 * 这里能直接说「第 7 位是 O，但邀请码里不会出现 O」——
 * 而这句话之所以能说，正是因为字母表里刻意剔除了形近字符。
 */
export function inviteCodeProblem(input: string): string | null {
  const raw = String(input ?? '')
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
  if (!raw) return '请先输入邀请码';
  if (raw.length < INVITE_CODE_LEN) {
    return `还差 ${INVITE_CODE_LEN - raw.length} 位（一共 ${INVITE_CODE_LEN} 位）`;
  }
  if (raw.length > INVITE_CODE_LEN) {
    return `多了 ${raw.length - INVITE_CODE_LEN} 位（一共 ${INVITE_CODE_LEN} 位）`;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!INVITE_CODE_ALPHABET.includes(ch)) {
      return `第 ${i + 1} 位是「${ch}」，但邀请码里不会出现它（只有数字和字母，且没有 I / L / O / U）`;
    }
  }
  return null;
}

/** 分组显示：16 位 → `XXXX-XXXX-XXXX-XXXX`。按组抄比抄 16 个连着的字符可靠得多 */
export function groupInviteCode(raw: string): string {
  const t = normalizeInviteCode(raw) ?? String(raw ?? '').replace(/[\s\-_]+/g, '');
  return (t.match(/.{1,4}/g) ?? []).join('-');
}

/** 编成邀请二维码文本。`code` 传**原文**（16 位），不要传分组后的 */
export function encodeInvitePayload(p: InvitePayload): string {
  const parts = [`u=${encodeURIComponent(p.lanUrl)}`];
  if (p.wanUrl) parts.push(`w=${encodeURIComponent(p.wanUrl)}`);
  const routes = (p.routes ?? [])
    .filter((r) => r && typeof r.url === 'string' && r.url.trim())
    .map((r) => ({ k: r.kind, u: r.url.trim() }));
  if (routes.length) parts.push(`r=${encodeURIComponent(JSON.stringify(routes))}`);
  parts.push(`c=${encodeURIComponent(p.code)}`);
  if (p.member) parts.push(`m=${encodeURIComponent(p.member)}`);
  return `${JOIN_SCHEME}?${parts.join('&')}`;
}

/**
 * 还原邀请二维码。缺 `code` 或两个地址都为空时返回 null ——
 * 没有码就换不出令牌，那种码扫了也只让用户白跑一趟。
 * `member` 缺失是允许的（只是少一句「你要加入的是『小姨』」）。
 */
export function decodeInvitePayload(text: string): InvitePayload | null {
  const out = parseQuery(JOIN_SCHEME, text);
  if (!out) return null;
  const lanUrl = (out['u'] ?? '').trim();
  const wanUrl = (out['w'] ?? '').trim();
  const code = normalizeInviteCode(out['c'] ?? '');
  if ((!lanUrl && !wanUrl) || !code) return null;
  let routes: InviteRoute[] | undefined;
  if (out['r']) {
    try {
      const parsed = JSON.parse(out['r']);
      if (Array.isArray(parsed) && parsed.length <= 32) {
        routes = parsed
          .map((item) => ({ kind: String(item?.k ?? item?.kind ?? ''), url: String(item?.u ?? item?.url ?? '').trim() }))
          .filter((r): r is InviteRoute => (INVITE_ROUTE_KINDS as readonly string[]).includes(r.kind) && /^https?:\/\//i.test(r.url));
      }
    } catch {
      return null;
    }
  }
  return { lanUrl, wanUrl, code, member: out['m'] ?? '', ...(routes && routes.length ? { routes } : {}) };
}

/** 扫到的这段文本是什么？调用方据此决定走哪条路 */
export type ScanKind = 'pair' | 'join' | 'unknown';

export function scanKindOf(text: string): ScanKind {
  const s = (text ?? '').trim();
  if (s.startsWith(`${JOIN_SCHEME}?`)) return 'join';
  if (s.startsWith(`${PAIR_SCHEME}?`)) return 'pair';
  return 'unknown';
}
