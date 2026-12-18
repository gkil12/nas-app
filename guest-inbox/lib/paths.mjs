// 路径安全：所有来自客户端的相对路径都必须经过这里。
// 设计目标：拒绝穿越（..、绝对路径、盘符、UNC）、Windows 非法字符/保留名、
// 以及最终落盘目录内的符号链接（含 Windows junction）。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { bad, unprocessable } from './errors.mjs';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// 内部临时目录名，任何存储子目录/访客相对路径都不能占用。
const INTERNAL_SEGMENTS = new Set(['.shiguang-parts']);
// Windows 下这些字符无法作为文件名；服务端固定按 Windows 语义做最严格校验。
const ILLEGAL_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;

function fail(code, message, status = 400) {
  return status === 422 ? unprocessable(code, message) : bad(code, message);
}

/**
 * 把客户端提供的相对路径规范化为 posix 形式的 "a/b/c"。
 * 允许反斜杠作为分隔符（Windows 客户端 webkitRelativePath 可能混用）。
 */
export function sanitizeRelativePath(input, { label = '文件相对路径', maxLength = 1024, maxSegments = 32, allowEmpty = false } = {}) {
  if (typeof input !== 'string') throw fail('INVALID_PATH', `${label}必须是字符串`);
  let value = input.trim();
  if (!value) {
    if (allowEmpty) return '';
    throw fail('INVALID_PATH', `${label}不能为空`);
  }
  if (value.length > maxLength) throw fail('INVALID_PATH', `${label}过长`);
  if (value.includes('\u0000')) throw fail('INVALID_PATH', `${label}包含非法字符`);

  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.startsWith('//') || /^[a-zA-Z]:/.test(normalized)) {
    throw fail('INVALID_PATH', `${label}必须是相对路径`);
  }
  const segments = normalized.split('/');
  if (segments.length > maxSegments) throw fail('INVALID_PATH', `${label}层级过深`);
  for (const segment of segments) {
    validateSegment(segment, label);
  }
  return segments.join('/');
}

function validateSegment(segment, label) {
  if (!segment || segment === '.' || segment === '..') {
    throw fail('INVALID_PATH', `${label}包含非法路径片段`);
  }
  if (segment.length > 255) throw fail('INVALID_PATH', `${label}中单个名称过长`);
  if (ILLEGAL_SEGMENT_CHARS.test(segment)) throw fail('INVALID_PATH', `${label}包含非法字符`);
  if (INTERNAL_SEGMENTS.has(segment.toLowerCase())) {
    throw fail('INVALID_PATH', `${label}使用了服务端内部保留目录名`);
  }
  // Windows 会静默去掉结尾的点和空格，可能造成同名覆盖。
  if (/[. ]$/.test(segment)) throw fail('INVALID_PATH', `${label}中名称不能以点或空格结尾`);
  if (WINDOWS_RESERVED.test(segment)) throw fail('INVALID_PATH', `${label}使用了系统保留名称`);
}

/** 存储子目录（NAS 指定位置）使用同一套规则，但层级/长度限制更宽。 */
export function sanitizeStoragePath(input) {
  return sanitizeRelativePath(input, { label: '存储子目录', maxLength: 512, maxSegments: 16, allowEmpty: true });
}

/** 生成的存储子目录名只含小写字母、数字和连字符，干净可预测。 */
export function slugifyAscii(text, fallback = 'album') {
  const base = String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return base ? (WINDOWS_RESERVED.test(base) ? `${base}-album` : base) : fallback;
}

/** 校验相对路径解析后是否仍位于 root 内（返回绝对路径）。 */
export function resolveInside(root, segments) {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...segments);
  const rel = path.relative(resolvedRoot, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw fail('INVALID_PATH', '路径超出允许的存储目录');
  }
  return target;
}

function assertInside(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw fail('INVALID_PATH', '路径超出允许的存储目录');
  }
}

/**
 * 逐级创建并校验目录：任何一级是符号链接/junction 都拒绝，
 * 防止通过预先放置的链接把文件写到 UPLOAD_DIR 之外。
 * 返回目标目录绝对路径（其真实路径已确认位于 root 内）。
 */
export async function ensureSafeDirectory(root, segments) {
  const rootReal = await fsp.realpath(root);
  let current = rootReal;
  for (const segment of segments) {
    current = path.join(current, segment);
    let st;
    try {
      st = await fsp.lstat(current);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      try {
        await fsp.mkdir(current);
      } catch (mkdirErr) {
        if (mkdirErr.code !== 'EEXIST') throw mkdirErr;
      }
      st = await fsp.lstat(current);
    }
    if (st.isSymbolicLink()) throw bad('SYMLINK_REJECTED', '目标目录包含符号链接，已拒绝写入');
    if (!st.isDirectory()) throw bad('NOT_A_DIRECTORY', '目标路径中存在同名文件，无法创建目录');
    // 每一级都做真实路径校验：Windows junction 的 lstat 可能显示为普通目录，
    // 必须在继续下探/创建之前确认它仍然位于 root 内，避免先在外侧建目录。
    assertInside(rootReal, await fsp.realpath(current));
  }
  const real = await fsp.realpath(current);
  assertInside(rootReal, real);
  return real;
}

/** 只检查已存在的目录链，不创建；用于管理端提前验证 storagePath。 */
export async function assertSafeExistingDirectory(root, segments) {
  const rootReal = await fsp.realpath(root);
  let current = rootReal;
  for (const segment of segments) {
    current = path.join(current, segment);
    let st;
    try {
      st = await fsp.lstat(current);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    if (st.isSymbolicLink()) throw unprocessable('SYMLINK_REJECTED', '存储子目录包含符号链接，已拒绝');
    if (!st.isDirectory()) throw unprocessable('NOT_A_DIRECTORY', '存储子目录与已有文件冲突');
  }
  assertInside(rootReal, await fsp.realpath(current));
}

/** 文件名去重：a.jpg -> a (1).jpg -> a (2).jpg ... */
export function withCollisionSuffix(fileName, index) {
  if (index <= 0) return fileName;
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return `${stem} (${index})${ext}`;
}

/** 在已确认安全的目录里找一个尚不存在的文件名。 */
export async function uniqueFileName(dir, fileName, { maxAttempts = 2000 } = {}) {
  for (let i = 0; i < maxAttempts; i += 1) {
    const candidate = withCollisionSuffix(fileName, i);
    try {
      await fsp.lstat(path.join(dir, candidate));
    } catch (err) {
      if (err.code === 'ENOENT') return candidate;
      throw err;
    }
  }
  throw bad('NAME_COLLISION', '同名文件过多，无法生成唯一文件名');
}
