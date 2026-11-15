/**
 * vCard 3.0 生成（M10 · 通讯录备份）。
 *
 * 为什么手写而不是找个库：本层必须是**零平台依赖**的纯函数，
 * 这样它能被 Node 直接单测；而且 vCard 真正的坑不在格式本身，
 * 而在两个极容易被忽略的细节 ——
 *
 * **① 转义。** 分号、逗号、反斜杠、换行在 vCard 里是**结构字符**。
 * 一个叫「张三;李四」的联系人，若原样写进 `FN:`，解析方会认为这是两个字段的一部分，
 * 于是通讯录里出现一个叫「张三」、多出一个空字段的记录。
 * 而如果原样写进 `N:`，直接就把姓名字段切错了。这类错误不会报错，只会**悄悄改数据**。
 *
 * **② 折行按字节，不按字符。** 规范要求每行不超过 75 **octet**。
 * 中文一个字在 UTF-8 里是 3 字节，25 个字就超了。
 * 更麻烦的是不能把多字节字符从中间切断 —— 那样解出来的就是乱码。
 * 所以折行必须走出「按字节累计、在字符边界处断」的逻辑。
 *
 * 这两条都有测试钉着，见 test/run.ts。
 */

import { utf8Bytes } from './utf8';

export interface ContactPhone {
  value: string;
  type?: 'CELL' | 'HOME' | 'WORK' | 'FAX' | 'PAGER' | 'OTHER';
}

export interface ContactEmail {
  value: string;
  type?: 'INTERNET' | 'HOME' | 'WORK';
}

export interface ContactAddress {
  type?: 'HOME' | 'WORK' | 'OTHER';
  street?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface Contact {
  /** 稳定标识。没有就由姓名+电话派生 —— 重复导入时不至于每次都新增一条 */
  uid?: string;
  lastName?: string;
  firstName?: string;
  middleName?: string;
  prefix?: string;
  suffix?: string;
  /** 展示名。没给就用姓名的组合 */
  displayName?: string;
  org?: string;
  department?: string;
  title?: string;
  phones?: ContactPhone[];
  emails?: ContactEmail[];
  addresses?: ContactAddress[];
  note?: string;
  /** YYYY-MM-DD */
  birthday?: string;
  /** ISO 时间戳。同一份 vCard 反复导入时，它让接收方知道该不该覆盖 */
  revision?: string;
}

// ———————————————————————————— 转义与折行 ————————————————————————————

/**
 * 文本值转义（RFC 2426 §4）。
 * 反斜杠必须**第一个**处理：否则后续替换产生的反斜杠会被再转义一次。
 */
export function escapeText(value: string): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/** 结构化字段（N / ADR / ORG）的各段。段间用 `;` 分隔，段内的分隔符仍需转义 */
function structured(parts: Array<string | undefined>): string {
  return parts.map((p) => escapeText(p ?? '')).join(';');
}

/**
 * UTF-8 编码。折行要按字节数算，所以必须先拿到字节。
 *
 * 实现搬到了 shared/utf8.ts —— 那里还有 TextEncoder 缺失时的兜底
 * （App 端逻辑层不是 WebView）。这里再导出一次，是为了不打断已有 import
 * （包括 test/run.ts 的断言）：换实现位置不该连带改一圈引用。
 */
export { utf8Bytes };

const CRLF = '\r\n';
/** 规范上限 75 octet，但要给续行前缀留位置；取 73 更稳 */
const FOLD_LIMIT = 73;

/**
 * 按 octet 折行。
 *
 * 做法是逐「字符」累加，累加前先看这个字符的 UTF-8 字节数会不会让本行超限；
 * 会超就在**这个字符之前**断开。于是多字节字符永远不会被切开。
 * 续行以一个空格开头（RFC 2426 §2.6）。
 */
export function foldLine(line: string): string {
  if (utf8Bytes(line).length <= FOLD_LIMIT) return line;

  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  // 续行的空格占 1 字节，所以续行可用 72
  let limit = FOLD_LIMIT;

  for (const ch of line) {
    const size = utf8Bytes(ch).length;
    if (currentBytes + size > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = size;
      limit = FOLD_LIMIT - 1;
    } else {
      current += ch;
      currentBytes += size;
    }
  }
  if (current) chunks.push(current);

  return chunks.join(CRLF + ' ');
}

/** 把一行拼成完整的行（含折行与 CRLF） */
const line = (content: string): string => foldLine(content) + CRLF;

// ———————————————————————————— 生成 ————————————————————————————

const PHONE_TYPE: Record<string, string> = {
  CELL: 'CELL',
  HOME: 'HOME',
  WORK: 'WORK',
  FAX: 'FAX',
  PAGER: 'PAGER',
  OTHER: 'VOICE',
};

function displayNameOf(c: Contact): string {
  if (c.displayName && c.displayName.trim()) return c.displayName.trim();
  const joined = [c.prefix, c.firstName, c.middleName, c.lastName, c.suffix]
    .filter((x) => x && String(x).trim())
    .join(' ')
    .trim();
  return joined || '未命名';
}

/**
 * UID 的派生：没有显式给就按「姓名 + 第一个电话 + 第一个邮箱」算。
 *
 * 用稳定派生而不是随机 uuid，是为了让「同一台手机导出两次」得到同样的 UID ——
 * 否则每次备份都会在接收端产生一批「看起来是新联系人」的重复条目。
 */
export function deriveUid(c: Contact): string {
  if (c.uid && c.uid.trim()) return c.uid.trim();
  const seed = [
    c.lastName ?? '',
    c.firstName ?? '',
    c.phones?.[0]?.value ?? '',
    c.emails?.[0]?.value ?? '',
  ].join('|');
  // 简单的 FNV-1a：这里只需要「稳定且够散」，不是安全用途
  let h = 0x811c9dc5;
  const bytes = utf8Bytes(seed);
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `nas-${h.toString(16).padStart(8, '0')}`;
}

export function toVCard(contact: Contact): string {
  const c = contact;
  let out = 'BEGIN:VCARD' + CRLF;
  out += line('VERSION:3.0');
  out += line(`UID:${escapeText(deriveUid(c))}`);
  out += line(`N:${structured([c.lastName, c.firstName, c.middleName, c.prefix, c.suffix])}`);
  out += line(`FN:${escapeText(displayNameOf(c))}`);

  if (c.org || c.department) out += line(`ORG:${structured([c.org, c.department])}`);
  if (c.title) out += line(`TITLE:${escapeText(c.title)}`);

  for (const p of c.phones ?? []) {
    if (!p.value) continue;
    const t = PHONE_TYPE[p.type ?? 'CELL'] ?? 'VOICE';
    out += line(`TEL;TYPE=${t}:${escapeText(p.value)}`);
  }
  for (const e of c.emails ?? []) {
    if (!e.value) continue;
    out += line(`EMAIL;TYPE=${e.type ?? 'INTERNET'}:${escapeText(e.value)}`);
  }
  for (const a of c.addresses ?? []) {
    const t = a.type ?? 'HOME';
    // ADR 有 7 个段：POBox;Extended;Street;City;Region;Postal;Country
    out += line(`ADR;TYPE=${t}:${structured([undefined, undefined, a.street, a.city, a.region, a.postalCode, a.country])}`);
  }

  if (c.birthday) out += line(`BDAY:${escapeText(c.birthday)}`);
  if (c.note) out += line(`NOTE:${escapeText(c.note)}`);
  out += line(`REV:${c.revision ?? new Date().toISOString()}`);

  out += 'END:VCARD' + CRLF;
  return out;
}

export interface VCardBundleOptions {
  /** 打包时是否附带一个说明文件（接收方一眼知道这是什么、怎么用） */
  note?: string;
}

export function toVCards(contacts: Contact[]): string {
  return contacts.map(toVCard).join('');
}

// ———————————————————————————— 解析（用于自检与往返测试）————————————————————————————

export interface ParsedVCard {
  fn: string;
  uid: string;
  n: string[];
  tels: string[];
  emails: string[];
}

/** 反转义。注意顺序与 escapeText 相反：先解其它，最后解反斜杠 */
export function unescapeText(v: string): string {
  let out = '';
  for (let i = 0; i < v.length; i += 1) {
    if (v[i] === '\\' && i + 1 < v.length) {
      const n = v[i + 1];
      if (n === 'n' || n === 'N') out += '\n';
      else out += n;
      i += 1;
    } else {
      out += v[i];
    }
  }
  return out;
}

/** 先还原折行，再拆逻辑行 */
function unfold(text: string): string[] {
  return text
    .replace(/\r\n[ \t]/g, '')
    .split(/\r\n|\n|\r/)
    .filter((l) => l.length > 0);
}

/**
 * 极简解析器：只认本模块会生成的字段。
 * 存在的意义是让「转义 / 折行」这两条能被往返验证 ——
 * 自己生成、自己解析、比对结果，比逐字符断言输出更抗重构。
 */
export function parseVCards(text: string): ParsedVCard[] {
  const out: ParsedVCard[] = [];
  let cur: ParsedVCard | null = null;

  for (const raw of unfold(text)) {
    if (raw === 'BEGIN:VCARD') {
      cur = { fn: '', uid: '', n: [], tels: [], emails: [] };
      continue;
    }
    if (raw === 'END:VCARD') {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;

    const colon = raw.indexOf(':');
    if (colon < 0) continue;
    const head = raw.slice(0, colon);
    const value = raw.slice(colon + 1);
    const name = head.split(';')[0].toUpperCase();

    if (name === 'FN') cur.fn = unescapeText(value);
    else if (name === 'UID') cur.uid = unescapeText(value);
    else if (name === 'N') cur.n = value.split(/(?<!\\);/).map(unescapeText);
    else if (name === 'TEL') cur.tels.push(unescapeText(value));
    else if (name === 'EMAIL') cur.emails.push(unescapeText(value));
  }
  return out;
}

/**
 * 通讯录去重：同一份通讯录在不同时间备份，会有「同号码不同姓名」的脏数据。
 * 以规范化后的号码 + 邮箱为准（这两者才是身份，姓名会改、会重名）。
 */
export function dedupeContacts(contacts: Contact[]): Contact[] {
  const seen = new Set<string>();
  const out: Contact[] = [];
  for (const c of contacts) {
    const phones = (c.phones ?? []).map((p) => normalizePhone(p.value)).filter(Boolean).sort();
    const mails = (c.emails ?? []).map((e) => e.value.trim().toLowerCase()).filter(Boolean).sort();
    const nameKey = `${c.lastName ?? ''}|${c.firstName ?? ''}`;
    const key = phones.length || mails.length ? `p:${phones.join(',')}|e:${mails.join(',')}` : `n:${nameKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/**
 * 只保留数字与开头可选的 +，用于比较「同一个号码的不同写法」。
 *
 * `+86 138-0013-8000`、`0086 138 0013 8000`、`8613800138000`、`13800138000`
 * 必须全部归一到同一个字符串。否则去重会把同一个人的四条记录全留下 ——
 * 而这恰恰是国内通讯录里最常见的一类脏数据。
 *
 * 所以剥掉国码之后**要一并丢掉开头的 `+`**：`+8613800138000` 去掉 `86`
 * 已经是国内号，再留着 `+` 只会让它和 `13800138000` 不相等。
 */
export function normalizePhone(raw: string): string {
  const s = String(raw ?? '').trim();
  const plus = s.startsWith('+') ? '+' : '';
  const digits = s.replace(/\D/g, '');
  if (!digits) return '';

  const stripped = digits.replace(/^(00)?86(?=\d{11}$)/, '');
  const hadCountry = stripped !== digits;
  const body = stripped.length === 11 ? stripped : digits;
  return hadCountry ? body : plus + body;
}
