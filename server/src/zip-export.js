import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 纯 Node 的 ZIP 打包器（无第三方依赖）。
 *
 * 只做「把若干内存里的文件打成标准 ZIP」这一件事：
 *   - 本地文件头 + 中央目录 + EOCD（无 ZIP64；200MB/2000 条的调用上限远不到 4GB）
 *   - 文件名按 UTF-8 编码并置通用位标志 bit 11（0x0800），中文名解压不乱码
 *   - 可压缩的走 deflate（method 8），压不小的以及空文件走 store（method 0）
 *   - 条目名做路径规范化（反斜杠、绝对路径、`..`），并自动去重
 *
 * 不写磁盘、不调外部命令：调用方拿到 Buffer 自己写响应。
 */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const VERSION_NEEDED = 20; // 2.0
const VERSION_MADE_BY = (3 << 8) | 20; // 高字节 3 = UNIX（external attrs 用 Unix 权限位）

export const ZIP_MAX_ENTRIES = 2000;
export const ZIP_MAX_BYTES = 200 * 1024 * 1024;

/** CRC-32（IEEE 802.3，ZIP 用的那个多项式 0xEDB88320） */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * ZIP 条目名规范化。
 * 反斜杠→斜杠；去掉盘符与开头的 `/`；`.` 丢掉，`..` 向上一层（不能越过根）；
 * 空段折叠。返回的永远是「相对」名字，杜绝 Zip Slip。
 */
export function normalizeZipName(name) {
  if (typeof name !== 'string') throw new TypeError('zip entry name must be a string');
  let s = name.replace(/\0/g, '').replace(/\\/g, '/');
  s = s.replace(/^[A-Za-z]:\//, '');
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  const out = parts.join('/');
  if (!out) throw new Error('zip entry name is empty after normalization');
  if (Buffer.byteLength(out, 'utf8') > 0xffff) throw new Error('zip entry name is too long');
  return out;
}

function numberedName(name, n) {
  const slash = name.lastIndexOf('/');
  const dir = slash >= 0 ? name.slice(0, slash + 1) : '';
  const file = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = file.lastIndexOf('.');
  const base = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : '';
  return `${dir}${base} (${n})${ext}`;
}

/**
 * 重名处理：同名条目第二次出现时改成 `name (1).ext`、`name (2).ext`……
 * `used` 是已用名字的集合（调用方传小写形式，比大小写不敏感的文件系统更保守）。
 */
export function dedupeZipName(name, used) {
  const lower = name.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return name;
  }
  for (let n = 1; n < 100000; n++) {
    const candidate = numberedName(name, n);
    const k = candidate.toLowerCase();
    if (!used.has(k)) {
      used.add(k);
      return candidate;
    }
  }
  throw new Error(`too many duplicate zip entry names: ${name}`);
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (data == null) return Buffer.alloc(0);
  throw new TypeError('zip entry data must be a Buffer, string, or ArrayBuffer view');
}

/** JS Date → DOS 时间/日期两个 16 位字段（ZIP 规范用本地时间，1980 年起） */
export function dosDateTime(value) {
  const d = value instanceof Date ? value : value != null ? new Date(value) : new Date();
  const dd = Number.isNaN(d.getTime()) ? new Date() : d;
  let year = dd.getFullYear();
  if (year < 1980) year = 1980;
  if (year > 2107) year = 2107;
  const date = ((year - 1980) << 9) | ((dd.getMonth() + 1) << 5) | dd.getDate();
  const time = (dd.getHours() << 11) | (dd.getMinutes() << 5) | (dd.getSeconds() >> 1);
  return { date, time };
}

/**
 * 把 entries 打成 ZIP 的 Buffer。
 * @param {{name: string, data?: Buffer|string, mtime?: Date|number|string}[]} entries
 * @returns {Buffer}
 */
export function createZipBuffer(entries) {
  if (!Array.isArray(entries)) throw new TypeError('createZipBuffer(entries) expects an array');
  if (entries.length > 0xffff) throw new RangeError('ZIP 条目数超过 65535（未实现 ZIP64）');

  const used = new Set();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] || {};
    const name = dedupeZipName(normalizeZipName(e.name), used);
    const nameBuf = Buffer.from(name, 'utf8');
    const data = toBuffer(e.data);
    const crc = crc32(data);

    let method = 0;
    let payload = data;
    if (data.length > 0) {
      const deflated = zlib.deflateRawSync(data, { level: zlib.constants.Z_DEFAULT_COMPRESSION });
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { date, time } = dosDateTime(e.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length

    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(VERSION_MADE_BY, 4);
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0o100644 * 0x10000, 38); // external attrs: Unix -rw-r--r--
    central.writeUInt32LE(offset, 42);

    localChunks.push(local, nameBuf, payload);
    centralChunks.push(central, nameBuf);
    offset += 30 + nameBuf.length + payload.length;
    if (offset > 0xffffffff) throw new RangeError('ZIP 总大小超过 4GB（未实现 ZIP64）');
  }

  const centralOffset = offset;
  const centralSize = centralChunks.reduce((n, b) => n + b.length, 0);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

export class ZipLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZipLimitError';
    this.code = code;
  }
}

/**
 * 从磁盘路径收集一套 ZIP 条目（读入内存）。
 *
 * items: 字符串（绝对磁盘路径，条目名取 basename）或 `{abs, name}`。
 *   `name` 是条目的根名：文件就是文件名本身；目录会以它为前缀递归。
 * 目录递归：排序后遍历，跳过符号链接与非常规文件（记入 skipped）。
 * 超 limit 抛 ZipLimitError（code = ZIP_TOO_MANY_ENTRIES / ZIP_TOO_LARGE）。
 *
 * @returns {Promise<{entries: {name: string, data: Buffer, mtime: Date}[], totalBytes: number, skipped: {path: string, reason: string}[]}>}
 */
export async function collectZipEntries(items, options = {}) {
  const maxEntries = options.maxEntries ?? ZIP_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? ZIP_MAX_BYTES;
  const entries = [];
  const skipped = [];
  let totalBytes = 0;

  async function addFile(abs, name, st) {
    if (entries.length >= maxEntries) {
      throw new ZipLimitError('ZIP_TOO_MANY_ENTRIES', `打包条目超过 ${maxEntries} 个上限`);
    }
    if (totalBytes + st.size > maxBytes) {
      throw new ZipLimitError('ZIP_TOO_LARGE', `打包内容超过 ${maxBytes} 字节上限`);
    }
    let data;
    try {
      data = await fsp.readFile(abs);
    } catch (e) {
      skipped.push({ path: abs, reason: e.code || 'READ_FAILED' });
      return;
    }
    totalBytes += data.length;
    entries.push({ name, data, mtime: st.mtime });
  }

  async function walkDir(dir, prefix) {
    let list;
    try {
      list = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      skipped.push({ path: dir, reason: e.code || 'READ_FAILED' });
      return;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of list) {
      const abs = path.join(dir, d.name);
      if (d.isSymbolicLink()) {
        skipped.push({ path: abs, reason: 'SYMLINK' });
        continue;
      }
      if (d.isDirectory()) {
        await walkDir(abs, `${prefix}/${d.name}`);
        continue;
      }
      if (!d.isFile()) {
        skipped.push({ path: abs, reason: 'NOT_FILE' });
        continue;
      }
      const st = await fsp.stat(abs).catch(() => null);
      if (!st) {
        skipped.push({ path: abs, reason: 'GONE' });
        continue;
      }
      await addFile(abs, `${prefix}/${d.name}`, st);
    }
  }

  for (const item of items || []) {
    const spec = typeof item === 'string' ? { abs: item } : item;
    if (!spec || typeof spec.abs !== 'string' || !spec.abs) throw new TypeError('collectZipEntries: invalid item');
    const name = normalizeZipName(spec.name || path.basename(spec.abs));
    const st = await fsp.stat(spec.abs).catch(() => null);
    if (!st) {
      skipped.push({ path: spec.abs, reason: 'ENOENT' });
      continue;
    }
    if (st.isDirectory()) await walkDir(spec.abs, name);
    else if (st.isFile()) await addFile(spec.abs, name, st);
    else skipped.push({ path: spec.abs, reason: 'NOT_FILE' });
  }

  return { entries, totalBytes, skipped };
}
