import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_MAX_FILES, MAX_FILES } from './security.mjs';
import { GIB } from './config.mjs';
import {
  hashAccessCode,
  hashToken,
  safeEqualSecret,
  verifyAccessCode,
} from './auth.mjs';
import {
  HttpError,
  bad,
  conflict,
  forbidden,
  gone,
  insufficientStorage,
  notFound,
  rateLimited,
  tooLarge,
  unauthorized,
  unprocessable,
} from './errors.mjs';
import {
  applySecurityHeaders,
  assertSameOrigin,
  clientIp,
  getBearerToken,
  readJson,
  sendError,
  sendJson,
  serveStatic,
} from './http.mjs';
import { appendChunk, commitPart, partSize, receiveChunk, sha256File } from './chunks.mjs';
import {
  assertSafeExistingDirectory,
  ensureSafeDirectory,
  sanitizeRelativePath,
  sanitizeStoragePath,
  slugifyAscii,
} from './paths.mjs';

const CATEGORIES = new Set(['other', 'photography', 'baby', 'travel', 'project', 'wedding']);
const THEMES = new Set(['minimal', 'nature', 'warm', 'wedding']);
const DEFAULT_MAX_TOTAL_BYTES = 500 * GIB;
const DEFAULT_MAX_FILE_BYTES = 50 * GIB;

function nowIso() {
  return new Date().toISOString();
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isExpired(collection) {
  return Boolean(collection.expiresAt) && Date.parse(collection.expiresAt) <= Date.now();
}

function effectiveStatus(collection) {
  return collection.status === 'closed' || isExpired(collection) ? 'closed' : 'open';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '未知';
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

const AUTO_ORGANIZE_GROUPS = [
  { folder: '照片', exts: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tiff', 'tif', 'avif', 'svg'] },
  { folder: '视频', exts: ['mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'wmv', 'flv', '3gp', 'mts', 'ts'] },
  { folder: '音频', exts: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'opus'] },
  { folder: '文档', exts: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'rtf', 'odt', 'ods', 'odp'] },
  { folder: '压缩包', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'] },
];

/** 自动整理：按扩展名归入 照片/视频/音频/文档/压缩包/其他，保留访客上传的子目录。 */
function autoOrganizeDir(collection, relativePath) {
  if (!collection.autoOrganize) return '';
  const ext = path.posix.extname(relativePath).slice(1).toLowerCase();
  const group = AUTO_ORGANIZE_GROUPS.find((item) => item.exts.includes(ext));
  return group ? group.folder : '其他';
}

/** 公开合集：严格只暴露前端契约列出的字段，绝不包含 storagePath/统计。 */
function publicCollection(collection) {
  return {
    id: collection.id,
    slug: collection.slug,
    title: collection.title,
    subtitle: collection.subtitle,
    description: collection.description,
    recipientName: collection.recipientName,
    category: collection.category || 'other',
    theme: collection.theme || 'minimal',
    expiresAt: collection.expiresAt,
    maxTotalBytes: collection.maxTotalBytes,
    maxFileBytes: collection.maxFileBytes,
    maxFiles: collection.maxFiles ?? DEFAULT_MAX_FILES,
    acceptedExtensions: [...collection.acceptedExtensions],
    requiresCode: Boolean(collection.accessCodeHash),
    status: effectiveStatus(collection),
    allowFolders: collection.allowFolders !== false,
  };
}

function adminCollection(collection, store) {
  const usage = store.collectionUsage(collection.id);
  return {
    ...publicCollection(collection),
    // 管理端要显示“开关状态”；到期导致的公开关闭属于 effectiveStatus，不应覆盖管理端状态。
    status: collection.status,
    storagePath: collection.storagePath,
    archivePath: collection.archivePath || null,
    archiveTemplate: collection.archiveTemplate || '',
    archiveEnabled: Boolean(store.archiveRootReal),
    autoOrganize: Boolean(collection.autoOrganize),
    retentionDays: Number(collection.retentionDays || 0),
    createdAt: collection.createdAt,
    fileCount: usage.fileCount,
    totalBytes: usage.completeBytes,
    uploadingCount: usage.uploadingCount,
    archivedCount: usage.archivedCount,
    archivedBytes: usage.archivedBytes,
  };
}

function serializeUpload(upload) {
  const result = {
    id: upload.id,
    name: upload.name,
    relativePath: upload.relativePath,
    size: upload.size,
    lastModified: upload.lastModified,
    fingerprint: upload.fingerprint,
    offset: upload.offset,
    status: upload.status,
    createdAt: upload.createdAt,
  };
  if (upload.completedAt) result.completedAt = upload.completedAt;
  if (upload.storedName) result.storedName = upload.storedName;
  if (upload.storedPath) result.storedPath = upload.storedPath;
  return result;
}

function adminFile(upload) {
  return {
    id: upload.id,
    name: upload.name,
    relativePath: upload.relativePath,
    size: upload.size,
    status: upload.status,
    createdAt: upload.createdAt,
    completedAt: upload.completedAt || null,
    // 同名冲突时实际落盘名；未完成/旧数据可能没有，保持可选字段。
    ...(upload.storedName ? { storedName: upload.storedName } : {}),
    ...(upload.storedPath ? { storedPath: upload.storedPath } : {}),
    // 已整理移出的文件带归档位置，前端据此显示状态与真实路径。
    ...(upload.archivedAt ? { archivedAt: upload.archivedAt, archivedPath: upload.archivedPath } : {}),
  };
}

// ---------------------------------------------------------------- 字段校验

function requireText(value, label, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throw unprocessable('INVALID_FIELD', `${label}必须是文本`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw unprocessable('INVALID_FIELD', `${label}长度需为 ${min}-${max} 个字符`);
  }
  return trimmed;
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw unprocessable('INVALID_FIELD', `${label}必须是文本`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw unprocessable('INVALID_FIELD', `${label}不能超过 ${max} 个字符`);
  return trimmed;
}

function requireBytes(value, label, fallback) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw unprocessable('INVALID_FIELD', `${label}不能为空`);
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw unprocessable('INVALID_FIELD', `${label}必须是正整数`);
  }
  return value;
}

function normalizeExtensions(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw unprocessable('INVALID_FIELD', '允许的文件类型必须是数组');
  if (value.length > 30) throw unprocessable('INVALID_FIELD', '允许的文件类型过多');
  const result = [];
  for (const item of value) {
    if (typeof item !== 'string') throw unprocessable('INVALID_FIELD', '文件类型必须是字符串');
    const ext = item.trim().toLowerCase().replace(/^\./, '');
    if (!/^[a-z0-9]{1,10}$/.test(ext)) {
      throw unprocessable('INVALID_FIELD', `文件类型“${item}”格式不正确`);
    }
    if (!result.includes(ext)) result.push(ext);
  }
  return result;
}

function parseExpiresAt(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw unprocessable('INVALID_FIELD', '过期时间必须是 ISO 时间字符串或 null');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw unprocessable('INVALID_FIELD', '过期时间格式不正确');
  return new Date(ms).toISOString();
}

function validateAccessCode(value) {
  if (typeof value !== 'string') throw unprocessable('INVALID_FIELD', '访问码必须是文本');
  const code = value.trim();
  if (code.length < 4 || code.length > 64) {
    throw unprocessable('INVALID_FIELD', '访问码长度需为 4-64 个字符');
  }
  return code;
}

function parseStoragePathField(value, label = '存储子目录') {
  if (typeof value !== 'string') throw unprocessable('INVALID_FIELD', `${label}必须是文本`);
  try {
    return sanitizeStoragePath(value);
  } catch (err) {
    if (err instanceof HttpError) throw unprocessable(err.code, err.message);
    throw err;
  }
}

function storageSegments(storagePath) {
  return String(storagePath || '').split('/').filter(Boolean);
}

function isSegmentPrefix(prefix, value) {
  return prefix.length <= value.length
    && prefix.every((segment, index) => segment.toLowerCase() === value[index].toLowerCase());
}

function randomSlug() {
  return crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[-_]/g, '').slice(0, 12);
}

function methodNotAllowed(req, res, allowed) {
  if (allowed.includes(req.method)) return;
  res.setHeader('Allow', allowed.join(', '));
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', '请求方法不被支持');
}

function parseNewCollection(body) {
  const title = requireText(body.title, '合集标题', { max: 120 });
  const subtitle = optionalText(body.subtitle, '副标题', 200);
  const description = optionalText(body.description, '描述', 2000);
  const recipientName = optionalText(body.recipientName, '收件人称呼', 60);
  if (body.category !== undefined && !CATEGORIES.has(body.category)) {
    throw unprocessable('INVALID_FIELD', '合集分类必须是 other、photography、baby、travel、project 或 wedding');
  }
  if (body.theme !== undefined && !THEMES.has(body.theme)) {
    throw unprocessable('INVALID_FIELD', '页面主题必须是 minimal、nature、warm 或 wedding');
  }
  const maxTotalBytes = requireBytes(body.maxTotalBytes, '合集总容量', DEFAULT_MAX_TOTAL_BYTES);
  const maxFileBytes = requireBytes(body.maxFileBytes, '单文件大小上限', DEFAULT_MAX_FILE_BYTES);
  if (maxFileBytes > maxTotalBytes) {
    throw unprocessable('INVALID_FIELD', '单文件上限不能大于合集总容量');
  }
  if (body.allowFolders !== undefined && typeof body.allowFolders !== 'boolean') {
    throw unprocessable('INVALID_FIELD', 'allowFolders 必须是布尔值');
  }
  if (body.autoOrganize !== undefined && typeof body.autoOrganize !== 'boolean') {
    throw unprocessable('INVALID_FIELD', 'autoOrganize 必须是布尔值');
  }
  return {
    title,
    subtitle,
    description,
    recipientName,
    category: body.category || 'other',
    theme: body.theme || 'minimal',
    maxTotalBytes,
    maxFileBytes,
    maxFiles: parseMaxFiles(body.maxFiles),
    archiveTemplate: parseArchiveTemplate(body.archiveTemplate),
    acceptedExtensions: normalizeExtensions(body.acceptedExtensions),
    allowFolders: body.allowFolders !== false,
    autoOrganize: body.autoOrganize === true,
    retentionDays: body.retentionDays === undefined ? 0 : parseRetentionDays(body.retentionDays),
    expiresAt: has(body, 'expiresAt') ? parseExpiresAt(body.expiresAt) : null,
  };
}

/** 归档位置模板只是给管理端的建议值，支持 {yyyy} {MM} {dd} {category} {title} {slug} 占位符。 */
function parseArchiveTemplate(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > 200) throw unprocessable('INVALID_FIELD', '归档位置模板不能超过 200 个字符');
  if (/^[/\\]|^[a-zA-Z]:/.test(text) || /(^|[/\\])\.\.([/\\]|$)/.test(text)) {
    throw unprocessable('INVALID_FIELD', '归档位置模板必须是相对子目录，不能使用绝对路径或 ..');
  }
  return text;
}

function parseMaxFiles(value = DEFAULT_MAX_FILES) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_FILES) {
    throw unprocessable('INVALID_FIELD', '文件数量上限必须为 1-100000 的整数');
  }
  return value;
}

function parseRetentionDays(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 3650) {
    throw unprocessable('INVALID_FIELD', '保留天数必须是 0-3650 的整数（0 表示永久保留）');
  }
  return value;
}

function parseCollectionPatch(body) {
  const changes = {};
  if (has(body, 'title')) changes.title = requireText(body.title, '合集标题', { max: 120 });
  if (has(body, 'subtitle')) changes.subtitle = optionalText(body.subtitle, '副标题', 200);
  if (has(body, 'description')) changes.description = optionalText(body.description, '描述', 2000);
  if (has(body, 'recipientName')) changes.recipientName = optionalText(body.recipientName, '收件人称呼', 60);
  if (has(body, 'category')) {
    if (!CATEGORIES.has(body.category)) {
      throw unprocessable('INVALID_FIELD', '合集分类必须是 other、photography、baby、travel、project 或 wedding');
    }
    changes.category = body.category;
  }
  if (has(body, 'theme')) {
    if (!THEMES.has(body.theme)) {
      throw unprocessable('INVALID_FIELD', '页面主题必须是 minimal、nature、warm 或 wedding');
    }
    changes.theme = body.theme;
  }
  if (has(body, 'maxFiles')) changes.maxFiles = parseMaxFiles(body.maxFiles);
  if (has(body, 'archiveTemplate')) changes.archiveTemplate = parseArchiveTemplate(body.archiveTemplate);
  if (has(body, 'maxTotalBytes')) changes.maxTotalBytes = requireBytes(body.maxTotalBytes, '合集总容量');
  if (has(body, 'maxFileBytes')) changes.maxFileBytes = requireBytes(body.maxFileBytes, '单文件大小上限');
  if (has(body, 'acceptedExtensions')) changes.acceptedExtensions = normalizeExtensions(body.acceptedExtensions);
  if (has(body, 'allowFolders')) {
    if (typeof body.allowFolders !== 'boolean') {
      throw unprocessable('INVALID_FIELD', 'allowFolders 必须是布尔值');
    }
    changes.allowFolders = body.allowFolders;
  }
  if (has(body, 'autoOrganize')) {
    if (typeof body.autoOrganize !== 'boolean') {
      throw unprocessable('INVALID_FIELD', 'autoOrganize 必须是布尔值');
    }
    changes.autoOrganize = body.autoOrganize;
  }
  if (has(body, 'retentionDays')) changes.retentionDays = parseRetentionDays(body.retentionDays);
  if (has(body, 'expiresAt')) changes.expiresAt = parseExpiresAt(body.expiresAt);
  if (has(body, 'status')) {
    if (body.status !== 'open' && body.status !== 'closed') {
      throw unprocessable('INVALID_FIELD', 'status 只能是 open 或 closed');
    }
    changes.status = body.status;
  }
  if (has(body, 'storagePath')) {
    if (body.storagePath === null || String(body.storagePath).trim() === '') {
      throw unprocessable('INVALID_FIELD', '存储子目录不能为空');
    }
    changes.storagePath = parseStoragePathField(body.storagePath);
  }
  return changes;
}

// ---------------------------------------------------------------- 路由

export function createHandler({ config, store, log, rateLimiter, locks, stateLock, security, authorizeAdmin }) {
  const chunkSize = config.chunkSize;

  function assertCollectionUsable(collection) {
    if (isExpired(collection)) throw gone('COLLECTION_EXPIRED', '该分享已过期');
    if (collection.status === 'closed') throw forbidden('COLLECTION_CLOSED', '该分享已关闭');
  }

  async function requireGuest(req) {
    const token = getBearerToken(req);
    if (!token) throw unauthorized('UNAUTHORIZED', '请先通过分享链接进入');
    const session = store.findSessionByTokenHash(hashToken(token));
    if (!session || session.kind !== 'guest') {
      throw unauthorized('UNAUTHORIZED', '访问凭证无效，请重新进入');
    }
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      await store.deleteSession(session.id);
      await store.persist();
      throw unauthorized('TOKEN_EXPIRED', '访问凭证已过期，请重新进入');
    }
    const collection = store.getCollectionById(session.collectionId);
    if (!collection) throw unauthorized('UNAUTHORIZED', '分享不存在或已被删除');
    assertCollectionUsable(collection);
    return { session, collection };
  }

  async function requireAdmin(req) {
    if (authorizeAdmin) return authorizeAdmin(req);
    const token = getBearerToken(req);
    if (!token) throw unauthorized('ADMIN_UNAUTHORIZED', '请先登录管理后台');
    const session = store.findSessionByTokenHash(hashToken(token));
    if (!session || session.kind !== 'admin') {
      throw unauthorized('ADMIN_UNAUTHORIZED', '管理员登录无效，请重新登录');
    }
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      await store.deleteSession(session.id);
      await store.persist();
      throw unauthorized('TOKEN_EXPIRED', '管理员登录已过期，请重新登录');
    }
    return session;
  }

  async function requireGuestUpload(req, uploadId) {
    const { session, collection } = await requireGuest(req);
    const upload = store.getUpload(uploadId);
    if (!upload || upload.collectionId !== collection.id || upload.sessionId !== session.id) {
      throw notFound('UPLOAD_NOT_FOUND', '上传任务不存在');
    }
    return { session, collection, upload };
  }

  // -------------------------------------------------------------- 公开接口

  async function handleHealth(req, res) {
    methodNotAllowed(req, res, ['GET']);
    const storage = await store.storageInfo();
    sendJson(res, 200, {
      ok: true,
      storage: { available: storage.available },
      demo: config.demo,
    });
  }

  async function handlePublicCollection(req, res, slug) {
    methodNotAllowed(req, res, ['GET']);
    const collection = store.getCollectionBySlug(slug);
    if (!collection) throw notFound('COLLECTION_NOT_FOUND', '分享不存在或链接已失效');
    sendJson(res, 200, { collection: publicCollection(collection) });
  }

  async function handleGuestSession(req, res, slug) {
    methodNotAllowed(req, res, ['POST']);
    const collection = store.getCollectionBySlug(slug);
    if (!collection) throw notFound('COLLECTION_NOT_FOUND', '分享不存在或链接已失效');
    if (isExpired(collection)) throw gone('COLLECTION_EXPIRED', '该分享已过期');
    if (collection.status === 'closed') throw forbidden('COLLECTION_CLOSED', '该分享已关闭');

    const ip = clientIp(req);
    security.checkRate('session', ip, collection.id);
    const verifiedCodeHash = collection.accessCodeHash;
    const verifiedGeneration = collection.guestGeneration || 0;
    const ipKey = `code-ip:${ip}`;
    const collectionKey = `code-collection:${collection.id}`;
    if (collection.accessCodeHash) {
      const ipCheck = rateLimiter.check(
        ipKey,
        config.rateLimits.codeAttemptsPerIp,
        config.rateLimits.codeWindowMs,
      );
      if (!ipCheck.ok) throw rateLimited(ipCheck.retryAfter);
      const collectionCheck = rateLimiter.check(
        collectionKey,
        config.rateLimits.codeAttemptsPerCollection,
        config.rateLimits.codeCollectionWindowMs,
      );
      if (!collectionCheck.ok) throw rateLimited(collectionCheck.retryAfter);
    }

    const body = await readJson(req, config.jsonBodyLimit);
    if (collection.accessCodeHash) {
      const code = typeof body.code === 'string' ? body.code : '';
      const valid = await verifyAccessCode(code, collection.accessCodeHash);
      if (!valid) throw unauthorized('INVALID_CODE', '访问码不正确');
      rateLimiter.reset(ipKey);
      rateLimiter.reset(collectionKey);
    }

    const token = `g_${crypto.randomBytes(32).toString('base64url')}`;
    await stateLock.run(async () => {
      assertCollectionUsable(collection);
      if (collection.accessCodeHash !== verifiedCodeHash || (collection.guestGeneration || 0) !== verifiedGeneration) {
        throw unauthorized('INVALID_CODE', '访问授权已更新，请重新进入');
      }
      store.purgeExpiredSessions();
      if (store.state.sessions.filter(s => s.kind === 'guest').length >= config.maxGuestSessions) {
        throw rateLimited(60);
      }
      const session = await store.createSession({ kind: 'guest', collectionId: collection.id, ttlMs: config.guestSessionTtlMs });
      session.tokenHash = hashToken(token);
      await store.persist();
    });
    sendJson(res, 200, { token, collection: publicCollection(collection) });
  }

  async function handleSession(req, res) {
    methodNotAllowed(req, res, ['GET']);
    const { session, collection } = await requireGuest(req);
    const uploads = store.listUploadsBySession(session.id).map(serializeUpload);
    sendJson(res, 200, { collection: publicCollection(collection), uploads });
  }

  // -------------------------------------------------------------- 上传接口

  async function handleCreateUpload(req, res) {
    methodNotAllowed(req, res, ['POST']);
    const { session, collection } = await requireGuest(req);
    security.checkRate('upload', clientIp(req), collection.id);
    const body = await readJson(req, config.jsonBodyLimit);

    const name = sanitizeRelativePath(String(body.name ?? ''), { label: '文件名', maxSegments: 1 });
    const relativePath = sanitizeRelativePath(
      body.relativePath === undefined ? name : body.relativePath,
      { label: '文件相对路径' },
    );
    if (path.posix.basename(relativePath) !== name) throw bad('FILE_NAME_MISMATCH', '文件名与相对路径末尾必须一致');
    if (!collection.allowFolders && relativePath.includes('/')) {
      throw forbidden('FOLDERS_NOT_ALLOWED', '该分享不允许按文件夹上传');
    }
    const size = body.size;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw bad('INVALID_SIZE', '文件大小必须是合法的非负整数');
    }
    let lastModified = 0;
    if (body.lastModified !== undefined && body.lastModified !== null) {
      const n = Number(body.lastModified);
      if (!Number.isFinite(n) || n < 0) throw bad('INVALID_FIELD', '文件修改时间不合法');
      lastModified = Math.trunc(n);
    }
    const fingerprint = body.fingerprint;
    if (typeof fingerprint !== 'string' || !fingerprint || fingerprint.length > 200) {
      throw bad('INVALID_FINGERPRINT', '缺少有效的文件指纹');
    }

    if (size > collection.maxFileBytes) {
      throw tooLarge('FILE_TOO_LARGE', `单个文件不能超过 ${formatBytes(collection.maxFileBytes)}`);
    }
    const extensions = collection.acceptedExtensions;
    if (extensions.length > 0) {
      const ext = path.posix.extname(relativePath).slice(1).toLowerCase();
      if (!ext || !extensions.includes(ext)) {
        throw unprocessable('EXTENSION_NOT_ALLOWED', '该文件类型不在允许范围内');
      }
    }

    const existing = store.findUploadByFingerprint(
      collection.id,
      session.id,
      fingerprint,
      relativePath,
    );
    if (existing) {
      if (existing.size !== size) {
        throw conflict('FINGERPRINT_CONFLICT', '同名同指纹文件的大小不一致');
      }
      sendJson(res, 200, { upload: serializeUpload(existing), chunkSize });
      return;
    }

    let upload;
    await stateLock.run(async () => {
      await requireGuest(req);
      const duplicate = store.findUploadByFingerprint(collection.id, session.id, fingerprint, relativePath);
      if (duplicate) {
        if (duplicate.size !== size) throw conflict('FINGERPRINT_CONFLICT', '同名同指纹文件的大小不一致');
        upload = duplicate;
        return;
      }
      security.assertAdmission(collection, size);
      const usage = store.collectionUsage(collection.id);
      if (usage.usedBytes + size > collection.maxTotalBytes) {
        throw insufficientStorage(
          'QUOTA_EXCEEDED',
          `合集剩余空间不足（可用 ${formatBytes(Math.max(0, collection.maxTotalBytes - usage.usedBytes))}）`,
        );
      }
      await security.admitDisk(size, async () => {
        upload = await store.createUpload({ collectionId: collection.id, sessionId: session.id,
          name, relativePath, size, lastModified, fingerprint });
        await store.persist();
      });
    });

    sendJson(res, 201, { upload: serializeUpload(upload), chunkSize });
  }

  async function handleGetUpload(req, res, uploadId) {
    methodNotAllowed(req, res, ['GET']);
    const { upload } = await requireGuestUpload(req, uploadId);
    sendJson(res, 200, { upload: serializeUpload(upload), chunkSize });
  }

  async function handlePatchUpload(req, res, uploadId) {
    methodNotAllowed(req, res, ['PATCH']);
    const { upload, collection } = await requireGuestUpload(req, uploadId);

    const rawOffset = req.headers['upload-offset'];
    if (rawOffset === undefined) throw bad('MISSING_OFFSET', '缺少 Upload-Offset 请求头');
    const offsetText = String(rawOffset).trim();
    if (!/^\d{1,16}$/.test(offsetText)) throw bad('INVALID_OFFSET', 'Upload-Offset 必须是十进制整数');
    const requestedOffset = Number(offsetText);

    const rawSha = req.headers['x-chunk-sha256'];
    if (rawSha === undefined) throw bad('MISSING_CHECKSUM', '缺少 X-Chunk-SHA256 请求头');
    const expectedSha = String(rawSha).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw bad('INVALID_CHECKSUM_HEADER', 'X-Chunk-SHA256 必须是 64 位十六进制字符串');
    }

    if (upload.status === 'complete' || upload.offset === upload.size) {
      throw conflict('ALREADY_COMPLETE', '文件已接收完毕，请调用完成接口', { offset: upload.size });
    }
    if (requestedOffset !== upload.offset) {
      throw conflict('OFFSET_MISMATCH', '上传偏移不一致，请重新查询后继续', { offset: upload.offset });
    }

    const remaining = upload.size - upload.offset;
    const maxAllowed = Math.min(chunkSize, remaining);
    let declaredLength = null;
    const contentLength = req.headers['content-length'];
    if (contentLength !== undefined) {
      const text = String(contentLength).trim();
      if (!/^\d{1,16}$/.test(text)) throw bad('INVALID_OFFSET', 'Content-Length 不合法');
      declaredLength = Number(text);
      if (declaredLength <= 0 || declaredLength > maxAllowed) {
        throw tooLarge('CHUNK_TOO_LARGE', `本分片最多允许 ${formatBytes(maxAllowed)}`);
      }
    }

    // 分片先写 TMP_DIR；同盘 append 还会在写入过程中短暂占用额外空间。
    const bytesNeeded = declaredLength ?? maxAllowed;

    const release = locks.tryAcquire(`upload:${upload.id}`);
    if (!release) throw conflict('UPLOAD_BUSY', '该文件正在接收其他分片，请稍后重试');

    let tempPath = null;
    let releaseWrite;
    let payload;
    try {
      // 获取锁后再次确认状态，避免与其他请求交错。
      if (upload.status === 'complete' || upload.offset === upload.size) {
        throw conflict('ALREADY_COMPLETE', '文件已接收完毕，请调用完成接口', { offset: upload.size });
      }
      if (upload.offset !== requestedOffset) {
        throw conflict('OFFSET_MISMATCH', '上传偏移不一致，请重新查询后继续', { offset: upload.offset });
      }

      releaseWrite = await security.acquireWrite(collection.id, { tmp: bytesNeeded });
      await requireGuestUpload(req, uploadId);
      tempPath = store.chunkTempPath();
      const { bytes } = await receiveChunk(req, tempPath, {
        maxBytes: maxAllowed,
        declaredLength,
        expectedSha,
      });
      await stateLock.run(async () => {
        await requireGuestUpload(req, uploadId);
        const newOffset = await appendChunk(store.partPath(upload.id), tempPath, upload.offset, bytes);
        upload.offset = newOffset;
        upload.status = newOffset === upload.size ? 'ready' : 'uploading';
        upload.updatedAt = nowIso();
        await store.persist();
        payload = { upload: serializeUpload(upload), chunkSize };
      });
    } finally {
      // 先完成临时文件清理并释放锁，再返回响应；
      // 否则客户端收到 200 后立即 complete 可能撞上尚未释放的锁。
      if (tempPath) await fsp.rm(tempPath, { force: true }).catch(() => {});
      releaseWrite?.();
      release();
    }
    sendJson(res, 200, payload);
  }

  async function handleCompleteUpload(req, res, uploadId) {
    methodNotAllowed(req, res, ['POST']);
    const { upload, collection } = await requireGuestUpload(req, uploadId);
    if (upload.status === 'complete') {
      sendJson(res, 200, { upload: serializeUpload(upload) });
      return;
    }
    if (upload.offset !== upload.size) {
      throw conflict('OFFSET_MISMATCH', '文件尚未接收完整，不能完成', { offset: upload.offset });
    }

    const release = locks.tryAcquire(`upload:${upload.id}`);
    if (!release) throw conflict('UPLOAD_BUSY', '该文件正在接收其他分片，请稍后重试');

    let payload;
    let releaseWrite;
    let planned = false;
    let published = false;
    try {
      releaseWrite = await security.acquireWrite(collection.id, { target: upload.size * 2 });
      await requireGuestUpload(req, uploadId);
      // 上一次完成在“目标文件已链接、元数据未持久化”之间崩溃：先按日志收敛。
      if (upload.status === 'finalizing') {
        const outcome = await store.reconcileFinalizing(upload);
        await stateLock.run(() => store.persist());
        if (outcome === 'complete') {
          // complete 元数据已 durable，最后才清理 part。
          await fsp.rm(store.partPath(upload.id), { force: true }).catch(() => {});
          sendJson(res, 200, { upload: serializeUpload(upload) });
          return;
        }
        if (upload.offset !== upload.size) {
          throw conflict('INCOMPLETE_DATA', '服务器上的文件数据不完整，请重新查询后继续', {
            offset: upload.offset,
          });
        }
      }

      if (upload.status === 'complete') {
        payload = { upload: serializeUpload(upload) };
      } else {
        const segments = upload.relativePath.split('/');
        const autoDir = autoOrganizeDir(collection, upload.relativePath);
        const storedSegments = [...(autoDir ? [autoDir] : []), ...segments.slice(0, -1)];
        const directorySegments = [
          ...storageSegments(collection.storagePath),
          ...storedSegments,
        ];
        const destDir = await ensureSafeDirectory(store.uploadRootReal, directorySegments);
        const partPath = store.partPath(upload.id);

        if (upload.size === 0) {
          await fsp.writeFile(partPath, '');
        } else {
          const actual = await partSize(partPath);
          if (actual !== upload.size) {
            await stateLock.run(async () => {
              upload.offset = Math.min(actual, upload.size);
              upload.status = upload.offset === upload.size ? 'ready' : 'uploading';
              upload.updatedAt = nowIso();
              await store.persist();
            });
            throw conflict('INCOMPLETE_DATA', '服务器上的文件数据不完整，请重新查询后继续', {
              offset: upload.offset,
            });
          }
        }

        // 全文 SHA-256 作为目标文件的强身份：恢复时只有内容匹配才认领，
        // 避免外部同名同大小文件被误判为已提交。
        const contentSha256 = await sha256File(partPath);
        const tempName = `.shiguang-incoming-${upload.id}-${crypto.randomBytes(6).toString('hex')}.tmp`;
        const journalDestDir = path.relative(store.uploadRootReal, destDir) || '.';
        const assertPublishAllowed = async () => {
          await requireGuestUpload(req, uploadId);
          const ext = path.posix.extname(upload.relativePath).slice(1).toLowerCase();
          if (collection.acceptedExtensions.length && !collection.acceptedExtensions.includes(ext)) {
            throw unprocessable('EXTENSION_NOT_ALLOWED', '该文件类型不在允许范围内');
          }
        };
        await commitPart({
          partPath,
          destDir,
          fileName: segments[segments.length - 1],
          tempName,
          // Slow preparation copies run outside stateLock; publication and durable completion do not.
          onPlan: (plan) => stateLock.run(async () => {
            await assertPublishAllowed();
            upload.status = 'finalizing';
            upload.finalizing = { destDir: journalDestDir, storedName: plan.storedName, contentSha256, tempName };
            upload.updatedAt = nowIso();
            await store.persist();
            planned = true;
          }),
          withPublication: (publish, storedName) => stateLock.run(async () => {
            await assertPublishAllowed();
            await publish();
            published = true;
            upload.status = 'complete';
            upload.offset = upload.size;
            upload.completedAt = nowIso();
            upload.storedName = storedName;
            upload.storedPath = [...storedSegments, storedName].join('/');
            upload.finalizing = null;
            upload.updatedAt = nowIso();
            await store.persist();
          }),
        });
        // 元数据已 durable，part 才允许删除；顺序反过来就是此前丢数据的窗口。
        await fsp.rm(partPath, { force: true }).catch(() => {});
        payload = { upload: serializeUpload(upload) };
      }
    } catch (err) {
      if (planned && !published && [401, 403, 410, 422].includes(err.status)) {
        // Nothing was published. Keep the part for expiry cleanup or a later authorized retry.
        await stateLock.run(async () => {
          upload.status = upload.offset === upload.size ? 'ready' : 'uploading';
          upload.finalizing = null;
          upload.updatedAt = nowIso();
          await store.persist();
        });
      }
      throw err;
    } finally {
      releaseWrite?.();
      release();
    }
    sendJson(res, 200, payload);
  }

  async function handleDeleteUpload(req, res, uploadId) {
    methodNotAllowed(req, res, ['DELETE']);
    const { upload } = await requireGuestUpload(req, uploadId);
    if (upload.status === 'complete') {
      throw conflict('CANNOT_CANCEL_COMPLETED', '文件已完成，不能取消');
    }
    const release = locks.tryAcquire(`upload:${upload.id}`);
    if (!release) throw conflict('UPLOAD_BUSY', '该文件正在接收分片，请稍后重试');
    try {
      if (upload.status === 'complete') {
        throw conflict('CANNOT_CANCEL_COMPLETED', '文件已完成，不能取消');
      }
      if (upload.status === 'finalizing' || upload.finalizing) throw conflict('UPLOAD_BUSY', '文件正在保存，请稍后重试');
      await fsp.rm(store.partPath(upload.id), { force: true });
      await stateLock.run(async () => {
        await store.removeUpload(upload.id);
        await store.persist();
      });
      sendJson(res, 200, { ok: true });
    } finally {
      release();
    }
  }

  // -------------------------------------------------------------- 管理接口

  async function handleAdminLogin(req, res) {
    methodNotAllowed(req, res, ['POST']);
    const ip = clientIp(req);
    const key = `login:${ip}`;
    const check = rateLimiter.check(
      key,
      config.rateLimits.loginAttempts,
      config.rateLimits.loginWindowMs,
    );
    if (!check.ok) throw rateLimited(check.retryAfter);

    const body = await readJson(req, config.jsonBodyLimit);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!safeEqualSecret(password, config.adminPassword)) {
      throw unauthorized('INVALID_PASSWORD', '管理员口令不正确');
    }
    rateLimiter.reset(key);

    const token = `a_${crypto.randomBytes(32).toString('base64url')}`;
    const session = await store.createSession({ kind: 'admin', ttlMs: config.adminSessionTtlMs });
    session.tokenHash = hashToken(token);
    await store.persist();
    sendJson(res, 200, { token, expiresAt: session.expiresAt });
  }

  async function handleAdminLogout(req, res) {
    methodNotAllowed(req, res, ['POST']);
    const session = await requireAdmin(req);
    await store.deleteSession(session.id);
    await store.persist();
    sendJson(res, 200, { ok: true });
  }

  async function handleAdminCollections(req, res) {
    methodNotAllowed(req, res, ['GET', 'POST']);
    await requireAdmin(req);

    if (req.method === 'GET') {
      const collections = store.listCollections().map((c) => adminCollection(c, store));
      sendJson(res, 200, { collections });
      return;
    }

    const body = await readJson(req, config.jsonBodyLimit);
    const fields = parseNewCollection(body);
    let requestedStoragePath = null;
    if (body.storagePath !== undefined && body.storagePath !== null && String(body.storagePath).trim() !== '') {
      requestedStoragePath = parseStoragePathField(body.storagePath);
    }
    let accessCodeHash = null;
    if (body.accessCode !== undefined && body.accessCode !== null && String(body.accessCode).trim() !== '') {
      accessCodeHash = await hashAccessCode(validateAccessCode(body.accessCode));
    }

    let collection;
    await stateLock.run(async () => {
      let storagePath = requestedStoragePath;
      if (storagePath) {
        if (store.isReservedStoragePath(storagePath)) {
          throw unprocessable('INVALID_STORAGE_PATH', '该存储子目录与服务器内部目录冲突');
        }
        if (store.storagePathTaken(storagePath)) {
          throw conflict('STORAGE_PATH_IN_USE', '该存储子目录已被其他合集使用');
        }
        await assertSafeExistingDirectory(store.uploadRootReal, storageSegments(storagePath));
      } else {
        storagePath = await allocateStoragePath(fields.title);
      }
      await ensureSafeDirectory(store.uploadRootReal, storageSegments(storagePath));

      let slug = randomSlug();
      let guard = 0;
      while (store.slugExists(slug)) {
        slug = randomSlug();
        guard += 1;
        if (guard > 100) throw new Error('无法生成唯一分享链接');
      }
      collection = await store.createCollection({
        ...fields,
        slug,
        storagePath,
        accessCodeHash,
      });
      await store.persist();
    });

    sendJson(res, 201, { collection: adminCollection(collection, store) });
  }

  async function allocateStoragePath(title) {
    const base = slugifyAscii(title, 'album');
    for (let i = 1; i <= 1000; i += 1) {
      const candidate = i === 1 ? base : `${base}-${i}`;
      if (store.isReservedStoragePath(candidate)) continue;
      if (store.storagePathTaken(candidate)) continue;
      try {
        await fsp.access(path.join(store.uploadRootReal, candidate));
        continue; // 目录已存在（可能来自外部），换一个避免混入旧文件
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      return candidate;
    }
    throw conflict('NAME_COLLISION', '无法生成可用的存储子目录');
  }

  async function handleAdminCollectionItem(req, res, collectionId) {
    methodNotAllowed(req, res, ['PATCH']);
    await requireAdmin(req);
    const collection = store.getCollectionById(collectionId);
    if (!collection) throw notFound('COLLECTION_NOT_FOUND', '合集不存在');
    const body = await readJson(req, config.jsonBodyLimit);
    const changes = parseCollectionPatch(body);

    let accessCodeProvided = false;
    let nextAccessCodeHash;
    if (has(body, 'accessCode')) {
      accessCodeProvided = true;
      if (body.accessCode === null || String(body.accessCode).trim() === '') {
        nextAccessCodeHash = null;
      } else {
        nextAccessCodeHash = await hashAccessCode(validateAccessCode(body.accessCode));
      }
    }

    const requestedStoragePath = has(changes, 'storagePath') ? changes.storagePath : undefined;

    await stateLock.run(async () => {
      const nextMaxTotal = changes.maxTotalBytes ?? collection.maxTotalBytes;
      const nextMaxFile = changes.maxFileBytes ?? collection.maxFileBytes;
      if (nextMaxFile > nextMaxTotal) {
        throw unprocessable('INVALID_FIELD', '单文件上限不能大于合集总容量');
      }
      const usage = store.collectionUsage(collection.id);
      if ((changes.maxFiles ?? collection.maxFiles ?? DEFAULT_MAX_FILES) < usage.fileCount + usage.uploadingCount) throw conflict('QUOTA_BELOW_USAGE', '文件数量上限低于已有任务数量');
      if (nextMaxTotal < usage.usedBytes) {
        throw conflict(
          'QUOTA_BELOW_USAGE',
          `新的总容量低于已占用空间（${formatBytes(usage.usedBytes)}）`,
        );
      }
      for (const upload of store.listUploadsByCollection(collection.id)) {
        if (upload.status !== 'complete' && upload.size > nextMaxFile) {
          throw conflict('QUOTA_BELOW_USAGE', '新的单文件上限低于正在上传的文件大小');
        }
      }

      if (requestedStoragePath !== undefined && requestedStoragePath !== collection.storagePath) {
        if (store.isReservedStoragePath(requestedStoragePath)) {
          throw unprocessable('INVALID_STORAGE_PATH', '该存储子目录与服务器内部目录冲突');
        }
        if (store.listUploadsByCollection(collection.id).length > 0) {
          throw conflict('STORAGE_PATH_LOCKED', '已有上传记录，不能修改存储子目录');
        }
        if (store.storagePathTaken(requestedStoragePath, collection.id)) {
          throw conflict('STORAGE_PATH_IN_USE', '该存储子目录已被其他合集使用');
        }
        await assertSafeExistingDirectory(store.uploadRootReal, storageSegments(requestedStoragePath));
        await ensureSafeDirectory(store.uploadRootReal, storageSegments(requestedStoragePath));
      }

      const { storagePath, ...rest } = changes;
      Object.assign(collection, rest);
      if (storagePath !== undefined) collection.storagePath = storagePath;
      if (accessCodeProvided) {
        collection.accessCodeHash = nextAccessCodeHash;
        store.revokeGuestSessions(collection.id);
      }
      collection.updatedAt = nowIso();
      await store.persist();
    });

    sendJson(res, 200, { collection: adminCollection(collection, store) });
  }

  async function handleAdminFiles(req, res, collectionId) {
    methodNotAllowed(req, res, ['GET']);
    await requireAdmin(req);
    const collection = store.getCollectionById(collectionId);
    if (!collection) throw notFound('COLLECTION_NOT_FOUND', '合集不存在');
    const files = store.listUploadsByCollection(collection.id).map(adminFile);
    sendJson(res, 200, { files });
  }

  /**
   * 整理归档。
   *
   * 配置了归档区（ARCHIVE_DIR）：把已完成文件逐份复制到归档区，校验 SHA-256 后删除收件区
   * 副本并释放配额；收件目录不变，新上传仍进收件区，归档目标可以是已存在的目录。
   * 未配置归档区：保持同卷 rename，整体改收件目录名，目标必须是空目录。
   */
  async function handleAdminArchive(req, res, collectionId) {
    methodNotAllowed(req, res, ['POST']);
    await requireAdmin(req);
    const body = await readJson(req, config.jsonBodyLimit);
    const target = parseStoragePathField(body.storagePath, '归档目标目录');
    const toSegments = storageSegments(target);
    if (toSegments.length === 0) {
      throw unprocessable('INVALID_STORAGE_PATH', '请填写归档目标子目录');
    }
    if (store.isReservedStoragePath(target)) {
      throw unprocessable('INVALID_STORAGE_PATH', '该存储子目录与服务器内部目录冲突');
    }

    let collection;
    let moved = 0;
    await stateLock.run(async () => {
      collection = store.getCollectionById(collectionId);
      if (!collection) throw notFound('COLLECTION_NOT_FOUND', '合集不存在');
      if (collection.archiving) throw conflict('ARCHIVE_IN_PROGRESS', '该邀请正在归档，请稍后再试');
      if (store.archiveRootReal) {
        // 归档区是独立挂载点：只校验目标路径，不要求空目录，允许把多批交付归到同一处。
        const parentSegments = toSegments.slice(0, -1);
        if (parentSegments.length > 0) {
          await assertSafeExistingDirectory(store.archiveRootReal, parentSegments);
          await ensureSafeDirectory(store.archiveRootReal, parentSegments);
        }
        const startedAt = new Date().toISOString();
        await store.archiveCollection(collection, target);
        moved = store
          .listUploadsByCollection(collection.id)
          .filter((upload) => upload.archivedAt && upload.archivedAt >= startedAt).length;
        return;
      }
      const from = collection.storagePath;
      if (target === from) throw unprocessable('INVALID_STORAGE_PATH', '归档目标与当前保存目录相同');
      if (store.storagePathTaken(target, collection.id)) {
        throw conflict('STORAGE_PATH_IN_USE', '该存储子目录已被其他邀请使用');
      }
      const fromSegments = storageSegments(from);
      if (isSegmentPrefix(fromSegments, toSegments) || isSegmentPrefix(toSegments, fromSegments)) {
        throw unprocessable('INVALID_STORAGE_PATH', '归档目标不能位于当前目录内，也不能是当前目录的上级');
      }
      // 目标直接位于收件根目录时没有父目录需要创建，避免把根目录自身当成越界。
      const parentSegments = toSegments.slice(0, -1);
      if (parentSegments.length > 0) {
        await assertSafeExistingDirectory(store.uploadRootReal, parentSegments);
        await ensureSafeDirectory(store.uploadRootReal, parentSegments);
      }

      const targetDir = path.join(store.uploadRootReal, ...toSegments);
      const existing = await fsp.readdir(targetDir).catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (existing && existing.length > 0) {
        throw conflict('STORAGE_TARGET_NOT_EMPTY', '目标目录里已有文件，请换一个空目录');
      }
      if (existing) await fsp.rmdir(targetDir);

      await store.archiveCollection(collection, target);
    });

    sendJson(res, 200, { collection: adminCollection(collection, store), moved });
  }

  async function handleAdminStorage(req, res) {
    methodNotAllowed(req, res, ['GET']);
    await requireAdmin(req);
    const info = await store.storageInfo();
    sendJson(res, 200, {
      storage: {
        available: info.available,
        totalBytes: info.totalBytes,
        freeBytes: info.freeBytes,
      },
      summary: store.summary(),
    });
  }

  async function handleAdminSecurity(req, res) {
    methodNotAllowed(req, res, ['GET']);
    await requireAdmin(req);
    sendJson(res, 200, security.report());
  }

  async function handleCleanup(req, res) {
    methodNotAllowed(req, res, ['POST']);
    await requireAdmin(req);
    const body = await readJson(req, config.jsonBodyLimit);
    if (typeof body.dryRun !== 'boolean') throw unprocessable('INVALID_FIELD', '请明确指定 dryRun');
    sendJson(res, 200, await security.cleanup({ dryRun: body.dryRun }));
  }

  async function handleRevoke(req, res, id) {
    methodNotAllowed(req, res, ['POST']);
    await requireAdmin(req);
    let revokedCount = 0;
    await stateLock.run(async () => {
      if (!store.getCollectionById(id)) throw notFound('COLLECTION_NOT_FOUND', '合集不存在');
      revokedCount = store.revokeGuestSessions(id);
      await store.persist();
    });
    sendJson(res, 200, { ok: true, revokedCount });
  }

  // -------------------------------------------------------------- 分发

  async function routeApi(req, res, pathname) {
    const parts = pathname
      .split('/')
      .filter(Boolean)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          throw bad('INVALID_PATH', '路径编码不合法');
        }
      });

    if (parts.length === 2 && parts[1] === 'health') {
      await handleHealth(req, res);
      return;
    }

    if (parts[1] === 'public' && parts[2] === 'collections' && parts[3]) {
      if (parts.length === 4) {
        await handlePublicCollection(req, res, parts[3]);
        return;
      }
      if (parts.length === 5 && parts[4] === 'session') {
        await handleGuestSession(req, res, parts[3]);
        return;
      }
    }

    if (parts.length === 2 && parts[1] === 'session') {
      await handleSession(req, res);
      return;
    }

    if (parts[1] === 'uploads') {
      if (parts.length === 2) {
        await handleCreateUpload(req, res);
        return;
      }
      if (parts.length === 3) {
        const uploadId = parts[2];
        if (req.method === 'GET') await handleGetUpload(req, res, uploadId);
        else if (req.method === 'PATCH') await handlePatchUpload(req, res, uploadId);
        else if (req.method === 'DELETE') await handleDeleteUpload(req, res, uploadId);
        else methodNotAllowed(req, res, ['GET', 'PATCH', 'DELETE']);
        return;
      }
      if (parts.length === 4 && parts[3] === 'complete') {
        await handleCompleteUpload(req, res, parts[2]);
        return;
      }
    }

    if (parts[1] === 'admin') {
      if (parts.length === 3 && parts[2] === 'security') return handleAdminSecurity(req, res);
      if (parts.length === 4 && parts[2] === 'maintenance' && parts[3] === 'cleanup') return handleCleanup(req, res);
      if (parts.length === 5 && parts[2] === 'collections' && parts[4] === 'revoke-sessions') return handleRevoke(req, res, parts[3]);
      if (parts.length === 3 && parts[2] === 'login') {
        if (authorizeAdmin) throw notFound('NOT_FOUND', '接口不存在');
        await handleAdminLogin(req, res);
        return;
      }
      if (parts.length === 3 && parts[2] === 'logout') {
        if (authorizeAdmin) throw notFound('NOT_FOUND', '接口不存在');
        await handleAdminLogout(req, res);
        return;
      }
      if (parts.length === 3 && parts[2] === 'storage') {
        await handleAdminStorage(req, res);
        return;
      }
      if (parts.length === 3 && parts[2] === 'collections') {
        await handleAdminCollections(req, res);
        return;
      }
      if (parts.length === 4 && parts[2] === 'collections' && parts[3]) {
        await handleAdminCollectionItem(req, res, parts[3]);
        return;
      }
      if (parts.length === 5 && parts[2] === 'collections' && parts[4] === 'files') {
        await handleAdminFiles(req, res, parts[3]);
        return;
      }
      if (parts.length === 5 && parts[2] === 'collections' && parts[4] === 'archive') {
        await handleAdminArchive(req, res, parts[3]);
        return;
      }
    }

    throw notFound('NOT_FOUND', '接口不存在');
  }

  return async function handle(req, res) {
    applySecurityHeaders(res);
    try {
      const pathname = new URL(req.url, 'http://internal.invalid').pathname;
      const adminApi = pathname.startsWith('/api/admin/');
      const allowedOrigins = adminApi ? config.corsOrigins : [];
      if (adminApi && allowedOrigins.includes(req.headers.origin)) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
          res.writeHead(204);
          res.end();
          return;
        }
      }
      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
        // 同源校验必须在读取请求体之前完成。
        assertSameOrigin(req, allowedOrigins);
      }
      const url = new URL(req.url, 'http://internal.invalid');
      let routePath = url.pathname;
      if (routePath.length > 1) routePath = routePath.replace(/\/+$/, '') || '/';

      if (routePath === '/api' || routePath.startsWith('/api/')) {
        await routeApi(req, res, routePath);
      } else {
        await serveStatic(req, res, routePath, config.publicDir);
      }
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof HttpError) {
        sendError(res, err);
        return;
      }
      if (err?.code === 'ECONNRESET' || err?.name === 'AbortError') {
        sendError(res, bad('INCOMPLETE_BODY', '上传连接中断，本分片未保存'));
        return;
      }
      log('error', '请求处理失败', {
        method: req.method,
        url: req.url,
        error: err?.message,
        stack: err?.stack,
      });
      sendError(res, err);
    }
  };
}
