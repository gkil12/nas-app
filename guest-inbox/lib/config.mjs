import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB，固定分片大小
export const MIB = 1024 * 1024;
export const GIB = 1024 * MIB;

export const DEV_DEFAULT_ADMIN_PASSWORD = 'shiguang-demo';

// 生产环境必须显式提供强口令；这些默认/常见口令一律拒绝。
const WEAK_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
  'admin', 'admin123', 'admin1234', 'administrator', 'root', 'toor',
  'qwerty', 'qwerty123', 'qwertyuiop', 'letmein', 'welcome', 'welcome123',
  'iloveyou', 'changeme', 'shiguang', 'shiguang-demo', 'demo', 'demo1234',
  '11111111', '00000000', 'abcdefgh', 'aaaaaa',
]);

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function asInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER, label = '数值' } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label}必须是 ${min}..${max} 之间的整数`);
  }
  return n;
}

function validateProductionPassword(password) {
  const lower = password.toLowerCase();
  if (password.length < 10) throw new Error('生产环境 ADMIN_PASSWORD 长度至少 10 位');
  if (WEAK_PASSWORDS.has(lower)) throw new Error('生产环境 ADMIN_PASSWORD 不能使用默认或常见弱口令');
  if (/^\d+$/.test(password)) throw new Error('生产环境 ADMIN_PASSWORD 不能是纯数字');
  if (new Set(password).size < 4) throw new Error('生产环境 ADMIN_PASSWORD 字符过于单一');
  for (const fragment of ['password', '123456', 'admin', 'demo', 'shiguang']) {
    if (lower.includes(fragment)) throw new Error('生产环境 ADMIN_PASSWORD 不能包含常见弱口令片段');
  }
}

/**
 * 读取并校验运行配置。相对路径以项目目录（shiguang-nas/）为基准，
 * 便于通过任意 cwd 启动以及 Docker 中固定 WORKDIR 使用。
 */
export function loadConfig(overrides = {}) {
  const env = overrides.env ?? process.env;
  const production = overrides.production ?? env.NODE_ENV === 'production';
  const warnings = [];

  const port = asInt(overrides.port ?? env.PORT ?? 3080, 3080, { min: 0, max: 65535, label: 'PORT' });
  const host = String(overrides.host ?? env.HOST ?? '127.0.0.1').trim();
  if (!host) throw new Error('HOST 不能为空');

  const dataDir = path.resolve(overrides.dataDir ?? env.DATA_DIR ?? path.join(projectRoot, 'data'));
  const uploadDir = path.resolve(overrides.uploadDir ?? env.UPLOAD_DIR ?? path.join(dataDir, 'files'));
  const publicDir = path.resolve(overrides.publicDir ?? env.PUBLIC_DIR ?? path.join(projectRoot, 'public'));
  // 大分片/part 文件可独立放到大容量卷（Docker 常设为 /uploads/.shiguang-parts），
  // 元数据仍固定保存在 DATA_DIR，便于单独备份。
  const envTmpDir = typeof env.TMP_DIR === 'string' ? env.TMP_DIR.trim() : '';
  const tmpDir = path.resolve(overrides.tmpDir ?? (envTmpDir || path.join(dataDir, 'tmp')));
  // 归档目录是独立挂载点（只用于把验收完的文件搬出收件区）；留空则退回同卷改名。
  const envArchive = typeof env.ARCHIVE_DIR === 'string' ? env.ARCHIVE_DIR.trim() : '';
  const archiveSetting = overrides.archiveDir ?? envArchive;
  const archiveDir = archiveSetting ? path.resolve(String(archiveSetting)) : '';
  const corsOrigins = String(overrides.corsOrigins ?? env.ADMIN_CORS_ORIGINS ?? '')
    .split(',').map((value) => value.trim()).filter(Boolean).map((value) => {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
        throw new Error('ADMIN_CORS_ORIGINS 必须是逗号分隔的完整 HTTP(S) 来源，不支持通配符或路径');
      }
      return url.origin;
    });

  let adminPassword = overrides.adminPassword ?? env.ADMIN_PASSWORD ?? '';
  adminPassword = String(adminPassword);
  const externalAdminAuth = Boolean(overrides.externalAdminAuth ?? false);
  let usingDefaultPassword = false;
  if (production) {
    if (!externalAdminAuth) {
      if (!adminPassword) throw new Error('生产环境必须设置 ADMIN_PASSWORD 环境变量');
      validateProductionPassword(adminPassword);
    }
  } else if (!adminPassword && !externalAdminAuth) {
    adminPassword = DEV_DEFAULT_ADMIN_PASSWORD;
    usingDefaultPassword = true;
    warnings.push('开发模式使用默认管理员口令，切勿用于生产环境');
  }

  if (!production && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    warnings.push(`服务监听在非本地地址 ${host}，请确认网络边界`);
  }

  const demo = overrides.demo ?? !production;
  if (demo && production) throw new Error('生产环境不允许开启演示数据');

  return Object.freeze({
    projectRoot,
    production,
    host,
    port,
    dataDir,
    uploadDir,
    tmpDir,
    archiveDir,
    corsOrigins,
    publicDir,
    metadataFile: path.join(dataDir, 'metadata.json'),
    adminPassword,
    externalAdminAuth,
    usingDefaultPassword,
    demo,
    // 生产环境绝不自动种子演示合集；开发环境默认种子。
    seedDemo: production ? false : (overrides.seedDemo ?? demo),
    chunkSize: CHUNK_SIZE,
    guestSessionTtlMs: asInt(overrides.guestSessionTtlMs, 30 * 24 * 60 * 60 * 1000, { label: 'guestSessionTtlMs' }),
    adminSessionTtlMs: asInt(overrides.adminSessionTtlMs, 24 * 60 * 60 * 1000, { label: 'adminSessionTtlMs' }),
    maxTotalUploadBytes: asInt(overrides.maxTotalUploadBytes ?? env.MAX_TOTAL_UPLOAD_BYTES, 500 * GIB, { min: 1, label: 'MAX_TOTAL_UPLOAD_BYTES' }),
    minFreeBytes: asInt(overrides.minFreeBytes ?? env.MIN_FREE_BYTES, 20 * GIB, { label: 'MIN_FREE_BYTES' }),
    maxUploadRecords: asInt(overrides.maxUploadRecords ?? env.MAX_UPLOAD_RECORDS, 50_000, { min: 1, max: 1_000_000, label: 'MAX_UPLOAD_RECORDS' }),
    maxGuestSessions: asInt(overrides.maxGuestSessions ?? env.MAX_GUEST_SESSIONS, 10_000, { min: 1, max: 100_000, label: 'MAX_GUEST_SESSIONS' }),
    maxConcurrentWrites: asInt(overrides.maxConcurrentWrites, 8, { min: 1, max: 64, label: 'maxConcurrentWrites' }),
    maxCollectionWrites: asInt(overrides.maxCollectionWrites, 4, { min: 1, max: 64, label: 'maxCollectionWrites' }),
    incompleteUploadTtlMs: asInt(overrides.incompleteUploadTtlHours ?? env.INCOMPLETE_UPLOAD_TTL_HOURS, 168, { min: 1, max: 8760, label: 'INCOMPLETE_UPLOAD_TTL_HOURS' }) * 3_600_000,
    cleanupIntervalMs: asInt(overrides.cleanupIntervalMs, 60 * 60_000, { min: 100, label: 'cleanupIntervalMs' }),
    jsonBodyLimit: asInt(overrides.jsonBodyLimit, 256 * 1024, { min: 1024, label: 'jsonBodyLimit' }),
    rateLimits: Object.freeze({
      sessionPerIp: asInt(overrides.sessionPerIp, 20, { min: 1 }),
      sessionPerCollection: asInt(overrides.sessionPerCollection, 60, { min: 1 }),
      uploadPerIp: asInt(overrides.uploadPerIp, 120, { min: 1 }),
      uploadPerCollection: asInt(overrides.uploadPerCollection, 240, { min: 1 }),
      loginAttempts: overrides.loginAttempts ?? 10,
      loginWindowMs: overrides.loginWindowMs ?? 10 * 60 * 1000,
      codeAttemptsPerIp: overrides.codeAttemptsPerIp ?? 10,
      codeWindowMs: overrides.codeWindowMs ?? 5 * 60 * 1000,
      codeAttemptsPerCollection: overrides.codeAttemptsPerCollection ?? 30,
      codeCollectionWindowMs: overrides.codeCollectionWindowMs ?? 10 * 60 * 1000,
    }),
    warnings,
  });
}
