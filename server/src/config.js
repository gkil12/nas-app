import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeVirtual } from './safe-path.js';
import { parseAccessRoutes } from './access.js';

const SERVER_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 读配置文件。两处刻意「宁可启动失败也不静默回落」的设计：
 *
 * ① 路径存在但是**目录** → 明确报错。
 *    docker-compose 里写了 `- ./config.json:/app/config.json` 而宿主上还没这个文件时，
 *    Docker 会**自动创建同名空目录**（和挂载幽灵目录是同一类坑）。若此时静默回落到
 *    默认 roots，服务会一切正常地跑起来，文件却全落到默认位置 —— 这是最难排查的故障。
 *    所以这里直接抛错，把问题顶到启动日志第一屏。
 * ② JSON 语法错误同样抛错。半份配置比没有配置更危险：用户以为生效了，其实没有。
 */
function loadJsonConfig() {
  const p = process.env.NAS_CONFIG || path.join(SERVER_DIR, 'config.json');
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return {}; // 不存在属正常：可能纯用环境变量配置，或走内置默认
  }
  if (st.isDirectory()) {
    throw new Error(
      `配置路径 ${p} 是目录而不是文件。\n` +
        `  常见原因：compose 里挂载了 config.json，但宿主机上还没有这个文件，Docker 自动建了同名空目录。\n` +
        `  处理（二选一）：\n` +
        `    a) 进入 compose 所在目录执行  node src/cli.js init  生成 config.json，再重启容器；\n` +
        `    b) 删掉那条 config.json 挂载，改用环境变量 NAS_ROOTS 指定落点（见 docker-compose.yml）。`,
    );
  }
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new Error(`配置文件 ${p} 解析失败，已中止启动：${e.message}`);
  }
}

const file = loadJsonConfig();
const pick = (envKey, fileKey, fallback) =>
  process.env[envKey] !== undefined ? process.env[envKey] : file[fileKey] !== undefined ? file[fileKey] : fallback;

const dataDir = path.resolve(SERVER_DIR, pick('NAS_DATA_DIR', 'dataDir', './data'));

// 虚拟路径 → 磁盘路径映射。
// 客户端永远使用 /volume1/... 这类 NAS 原生路径；服务端负责映射到磁盘。
// 生产环境（Docker）把 NAS 的卷挂进来，virtual 与 disk 都是 /volume1。
// 开发环境默认映射到 server/data/storage，方便本机跑通全链路。
const defaultRoots = [{ virtual: '/volume1', disk: path.join(dataDir, 'storage') }];

/**
 * 从环境变量解析根映射，给「不想编辑配置文件」的场景（典型是群晖 Container Manager）。
 * 两种写法都认：
 *
 *   NAS_ROOTS=/media:/volume2/media                  ← 简写，逗号分隔多条
 *   NAS_ROOTS=[{"virtual":"/media","disk":"/volume2/media"}]
 *
 * 简写按**第一个**冒号切分。容器内一律是 Linux 路径，不存在盘符歧义。
 */
function parseRootsEnv(raw) {
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    let arr;
    try {
      arr = JSON.parse(s);
    } catch (e) {
      throw new Error(`NAS_ROOTS 不是合法 JSON：${e.message}`);
    }
    if (!Array.isArray(arr)) throw new Error('NAS_ROOTS 的 JSON 形式必须是数组');
    return arr;
  }
  return s
    .split(',')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((item) => {
      const i = item.indexOf(':');
      if (i <= 0 || i === item.length - 1) {
        throw new Error(`NAS_ROOTS 每条应为 virtual:disk 形式，收到：${item}`);
      }
      return { virtual: item.slice(0, i).trim(), disk: item.slice(i + 1).trim() };
    });
}

const envRoots = parseRootsEnv(process.env.NAS_ROOTS || '');
/**
 * 根目录映射：virtual 是「用户视角的 NAS 路径」，disk 是「容器内实际能看到的路径」。
 *
 * 为什么必须分开：群晖的共享文件夹 /photo 物理上在 /volume1/photo，而
 * /volume2/media 在另一块存储空间上。Docker 只能看到被显式挂载进来的路径，
 * 所以每个根都要有一条独立的挂载声明，virtual 则负责把它们翻译成
 * 用户在 DSM File Station 里看到的那个样子。
 *
 * 例：
 *   { virtual: '/photo',     disk: '/volume1/photo'   }   // 共享文件夹
 *   { virtual: '/media',     disk: '/volume2/media'   }   // 另一块卷
 *   { virtual: '/backup',    disk: '/volume1/docker/nas-sync/incoming' }
 */
// 优先级：环境变量 > 配置文件 > 内置默认。
// 环境变量优先是有意的：容器编排里改一行 env 比改挂载文件快，也更容易回滚。
const roots = (envRoots || file.roots || defaultRoots).map((r) => {
  let virtual;
  try {
    virtual = normalizeVirtual(r.virtual);
  } catch (e) {
    throw new Error(`config.roots 里的 virtual 不合法（${r.virtual}）：${e.message}`);
  }
  if (!r.disk) throw new Error(`config.roots 缺少 disk：${JSON.stringify(r)}`);
  return {
    virtual,
    disk: path.resolve(r.disk),
    label: r.label || path.posix.basename(virtual) || virtual,
  };
});
if (!roots.length) throw new Error('config.roots 至少需要配置一个根目录');

/**
 * 收紧权限。
 *
 * 数据目录、分片暂存、令牌文件、元数据库里装着用户文件的明文分片和全部元数据，
 * 默认权限取决于宿主机的 umask —— 群晖上很容易落成 0755，
 * 于是同宿主机的其他容器/用户都能读。这里显式收一遍。
 *
 * Windows 上 chmod 近乎空操作，所以失败只记不抛：
 * 在开发机上因为权限收紧不了而起不来，比权限宽一点更糟。
 */
export function harden(target, mode) {
  try {
    fs.chmodSync(target, mode);
    return true;
  } catch (e) {
    // 文件还没生成（WAL 的 -shm / -wal 在空闲时会被删掉）不算问题
    if (e.code === 'ENOENT') return false;
    if (process.platform !== 'win32') {
      console.warn(`[config] 收紧权限失败：${target} → ${mode.toString(8)}（${e.message}）`);
    }
    return false;
  }
}

/** 把元数据库连同 WAL 附属文件一起收紧。SQLite 是懒创建的，所以要在启动后再调一次 */
export function hardenDb(dbFile) {
  return ['', '-wal', '-shm'].map((sfx) => harden(dbFile + sfx, 0o600));
}

/** 首次启动生成设备令牌并落盘，避免每次重启都要重新配对。 */
function resolveToken() {
  if (process.env.NAS_TOKEN) return process.env.NAS_TOKEN;
  if (file.token) return file.token;
  const p = path.join(dataDir, 'token.txt');
  if (fs.existsSync(p)) {
    // 老部署里这个文件可能是 0644（旧版本没显式设过）——读到就顺手修一次
    harden(p, 0o600);
    return fs.readFileSync(p, 'utf8').trim();
  }
  const t = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(p, t, { mode: 0o600 });
  harden(p, 0o600);
  return t;
}

fs.mkdirSync(dataDir, { recursive: true });
harden(dataDir, 0o700);

/**
 * 解析配额。三种写法都认：
 *   NAS_QUOTA=1099511627776      字节
 *   NAS_QUOTA=1TB / 500GB / 200MB   人类可读
 *   0 或不给                     = 不限
 * 用人类可读写法是因为没人愿意手算 1 TB 是多少字节，而算错一个数量级
 * 的后果是第一次备份就被拦下来。
 */
function parseQuota(v) {
  if (v === undefined || v === null || v === '' || v === 0 || v === '0') return 0;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^([\d.]+)\s*(tb|gb|mb|kb|t|g|m|k)?$/i.exec(s);
  if (!m) throw new Error(`NAS_QUOTA 无法解析：${v}（可写 1TB / 500GB / 纯字节数，0 表示不限）`);
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) throw new Error(`NAS_QUOTA 数值不合法：${v}`);
  const unit = (m[2] || 'b').toLowerCase()[0];
  const mul = { t: 1024 ** 4, g: 1024 ** 3, m: 1024 ** 2, k: 1024, b: 1 }[unit];
  return Math.round(n * mul);
}

/**
 * TLS 加固参数。
 *
 * 只给 key+cert 时，Node 会用一组「兼容性优先」的默认值 —— 含 TLS 1.0/1.1
 * 与若干已不推荐的老套件。家用 NAS 会长期放在内网，也可能被反代暴露到公网，
 * 这里显式收到 **TLS 1.2 起步**，并把 TLS1.2 套件限制为前向保密的 AEAD。
 * （TLS 1.3 的套件由协议固定，不受 `ciphers` 影响；想更严就设 NAS_TLS_MIN=TLSv1.3。）
 *
 * 抽成独立函数是为了可测：它不读文件、不碰环境，给个字符串就能断言。
 */
export const TLS_MIN_VERSIONS = ['TLSv1.2', 'TLSv1.3'];
export function secureTlsOptions(minVersion = 'TLSv1.2') {
  if (!TLS_MIN_VERSIONS.includes(minVersion)) {
    throw new Error(`NAS_TLS_MIN 只能是 ${TLS_MIN_VERSIONS.join(' 或 ')}，收到：${minVersion}`);
  }
  return {
    minVersion,
    // 全部前向保密（ECDHE/DHE）+ AEAD（GCM/ChaCha20），无 CBC、无 RSA 密钥交换
    ciphers: [
      'ECDHE-ECDSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES128-GCM-SHA256',
      'ECDHE-ECDSA-AES256-GCM-SHA384',
      'ECDHE-RSA-AES256-GCM-SHA384',
      'ECDHE-ECDSA-CHACHA20-POLY1305',
      'ECDHE-RSA-CHACHA20-POLY1305',
      'DHE-RSA-AES128-GCM-SHA256',
      'DHE-RSA-AES256-GCM-SHA384',
    ].join(':'),
    honorCipherOrder: true,
  };
}

/** 解析布尔型环境变量/配置项。只认 true / 1（大小写不敏感） */
const parseBool = (v) => v === true || /^(true|1)$/i.test(String(v ?? '').trim());

/** 解析正数配置项，非法值回落到默认 —— 一个手滑的 NAS_AUTH_FAIL_LIMIT=abc 不该把限速关掉 */
const posInt = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/**
 * 解析 CORS 白名单。
 *
 * 默认 `['*']` —— **保持既有行为不动**：H5 端连本机服务端必须跨域，
 * 而鉴权走 `Authorization: Bearer`（不是 Cookie），浏览器也不会自动带上凭据，
 * 所以 `*` 在这里并不构成「打开网页就被盗数据」。真正的收口是**可配置**：
 * 想收紧就设 NAS_CORS_ORIGIN=https://a.example,https://b.example。
 */
function parseOrigins(v) {
  if (v === undefined || v === null || v === '') return ['*'];
  const arr = Array.isArray(v) ? v : String(v).split(',');
  const out = arr.map((s) => String(s).trim()).filter(Boolean);
  return out.length ? out : ['*'];
}

/**
 * 内置 TLS（边界表第 3 项）。
 *
 * 默认关闭 —— 群晖上更推荐用 DSM 反向代理统一管证书，续期也不用管。
 * 但「只能用反代」对那些直接跑容器、或者想端到端加密到容器的人来说是个硬限制，
 * 所以这里给一个可选的直连 HTTPS：给了 key+cert 就用 https，否则仍旧 http。
 *
 * 只读文件路径，不把内容塞进环境变量：私钥塞进 env 会出现在
 * `docker inspect` 的输出里，也会被一些日志采集器抓走。
 */
function resolveTls() {
  const key = pick('NAS_TLS_KEY', 'tlsKey', null);
  const cert = pick('NAS_TLS_CERT', 'tlsCert', null);
  const ca = pick('NAS_TLS_CA', 'tlsCa', null);
  if (!key && !cert) return null;
  if (!key || !cert) {
    throw new Error(
      '内置 TLS 需要同时提供证书与私钥：\n' +
        '  NAS_TLS_KEY=/data/certs/server.key\n' +
        '  NAS_TLS_CERT=/data/certs/server.crt\n' +
        '只给其中一个，服务连监听都起不来；这里提前报错，而不是让你去猜握手为什么失败。',
    );
  }
  for (const [name, p] of [['NAS_TLS_KEY', key], ['NAS_TLS_CERT', cert]]) {
    if (!fs.existsSync(p)) throw new Error(`内置 TLS：${name} 指向的文件不存在：${p}`);
  }
  if (ca && !fs.existsSync(ca)) throw new Error(`内置 TLS：NAS_TLS_CA 指向的文件不存在：${ca}`);
  return {
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert),
    ca: ca ? fs.readFileSync(ca) : undefined,
    keyPath: key,
    certPath: cert,
    options: secureTlsOptions(String(pick('NAS_TLS_MIN', 'tlsMinVersion', 'TLSv1.2')).trim()),
  };
}

/**
 * 照片引擎（PiGallery2）接入。见 docs/PHOTO-MANAGER-PLAN.md。
 *
 * 两条设计与本项目一贯口径一致：
 *
 * ① **未配置就不存在这一层。** 没设 `ENGINE_URL` 时 `config.engine === null`，
 *    照片代理接口一律如实回「未接入」，不部署引擎的老部署行为**一个字节都不变**。
 *    这才是「静默跳过」的正确含义 —— 不是「偷偷用一个默认引擎地址」。
 *
 * ② **配了引擎却不给管理员凭据 → 启动就失败。**
 *    member 模式要拿管理员凭据去引擎里给每位成员建账号、设路径权限（§4.2 自动建号建库）。
 *    缺了它，每个成员第一次点开画廊都会失败 —— 而且只在**运行时**、只在家人那侧失败，
 *    管理员这边一片正常。与其让「装了引擎但画廊永远是空的」，不如顶到启动第一屏
 *    （同一条纪律见本文件开头 loadJsonConfig 的两条注释）。
 */
export const ENGINE_MODES = ['member', 'admin'];

function resolveEngine() {
  const url = pick('ENGINE_URL', 'engineUrl', null);
  if (!url) return null;

  let parsed;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    throw new Error(`ENGINE_URL 不是合法 URL：${url}（形如 http://192.0.2.189:9842）`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`ENGINE_URL 只支持 http/https，收到：${parsed.protocol}`);
  }
  // 去掉尾斜杠：后面所有接口都是 `base + '/api/...'` 拼出来的，
  // 多一个斜杠就会拼出 `//api/...`，而某些反代会把它当另一条路径。
  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;

  const mode = String(pick('ENGINE_MODE', 'engineMode', 'member')).trim();
  if (!ENGINE_MODES.includes(mode)) {
    throw new Error(`ENGINE_MODE 只能是 ${ENGINE_MODES.join(' / ')}，收到：${mode}`);
  }

  const adminUser = pick('ENGINE_ADMIN_USER', 'engineAdminUser', null);
  const adminPassword = pick('ENGINE_ADMIN_PASSWORD', 'engineAdminPassword', null);
  if (!adminUser || !adminPassword) {
    throw new Error(
      'ENGINE_URL 已配置，但缺少引擎管理员凭据。\n' +
        '  ENGINE_ADMIN_USER=<引擎里的管理员账号>\n' +
        '  ENGINE_ADMIN_PASSWORD=<它的口令>\n' +
        '  为什么必须给：成员第一次看画廊时要用它去引擎里建账号并设路径权限（自动建号建库）。\n' +
        '  不给的话画廊会一直空着，而报错只在家人点开相册时出现 —— 所以这里提前拦住。\n' +
        '  确实不想引入这份凭据管理：设 ENGINE_MODE=admin（单层隔离，由服务端自己做路径过滤）。',
    );
  }

  const rawApiPath = String(pick('ENGINE_API_PATH', 'engineApiPath', '/pgapi')).trim();
  const apiPath = '/' + rawApiPath.replace(/^\/+|\/+$/g, '') || '/pgapi';

  return {
    url: base,
    apiPath,
    mode,
    adminUser: String(adminUser),
    adminPassword: String(adminPassword),
    /**
     * 我们自己缓存引擎会话的时长。**刻意短于**引擎的 `Users.sessionTimeout`
     * （默认 604800000 ms = 7 天）：在引擎主动踢掉我们之前先自己换一次，
     * 免得出现「凭据还在我们缓存里、引擎已经不认了」这种半死状态。
     */
    sessionTtlMs: posInt(pick('ENGINE_SESSION_TTL_MS', 'engineSessionTtlMs', 6 * 3600_000), 6 * 3600_000),
    /** 单次转发超时。引擎与我们在同一台 NAS 上，内网几十毫秒；15 秒不出结果说明它卡住了 */
    timeoutMs: posInt(pick('ENGINE_TIMEOUT_MS', 'engineTimeoutMs', 15_000), 15_000),
  };
}

/**
 * 内建服务器中转（server/src/relay.js）的 NAS 侧配置。
 *
 * 三项都设了才启用：NAS_RELAY_PUBLIC_URL（公网 relay 基址）、NAS_RELAY_ROOM、
 * NAS_RELAY_TOKEN。启用后 start() 会主动起 RelayAgent（outbound WebSocket 连 relay），
 * /api/v1/ping 的 access.routes 自动多一条 kind:'relay' 的地址 —— 客户端不用手填。
 * 不设就完全不起作用，老部署行为不变。
 */
function resolveRelay() {
  const publicUrl = String(pick('NAS_RELAY_PUBLIC_URL', 'relayPublicUrl', '') ?? '').trim();
  const room = String(pick('NAS_RELAY_ROOM', 'relayRoom', '') ?? '').trim();
  const token = String(pick('NAS_RELAY_TOKEN', 'relayToken', '') ?? '').trim();
  if (!publicUrl && !room && !token) return null;
  if (!publicUrl || !room || !token) {
    throw new Error('NAS_RELAY_PUBLIC_URL / NAS_RELAY_ROOM / NAS_RELAY_TOKEN 要一起设（缺一个都无法中转）');
  }
  let u;
  try { u = new URL(publicUrl); } catch { throw new Error(`NAS_RELAY_PUBLIC_URL 不是合法 URL：${publicUrl}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('NAS_RELAY_PUBLIC_URL 只支持 http/https');
  if (token.length < 16) throw new Error('NAS_RELAY_TOKEN 至少 16 个字符（它是公网中转端口的唯一凭据，别用短的口号）');
  return {
    publicUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`,
    room, token,
    /** 可选：relay 转回的本地 nas-sync 基址。默认自动用 127.0.0.1:<NAS_PORT>（见 index.js）. */
    targetUrl: String(pick('NAS_RELAY_TARGET', 'relayTarget', '') ?? '').trim() || null,
  };
}

/**
 * P2P 打洞信令（UDP rendezvous）。设 NAS_P2P_PORT 就在同一进程起一个 UDP rendezvous，
 * 并作为 access.capabilities.p2pRendezvous 公布给客户端；设 NAS_P2P_RENDEZVOUS 也可以
 * 指向外部已部署的 rendezvous（只公告不自建）。
 */
function resolveP2P() {
  const rawPort = pick('NAS_P2P_PORT', 'p2pPort', '');
  const port = rawPort === '' || rawPort === undefined ? 0 : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`NAS_P2P_PORT 不是合法端口：${rawPort}`);
  const rendezvous = String(pick('NAS_P2P_RENDEZVOUS', 'p2pRendezvous', '') ?? '').trim() || null;
  const token = String(pick('NAS_P2P_TOKEN', 'p2pToken', '') ?? '').trim();
  return { port, rendezvous, token };
}

export const config = {
  serverDir: SERVER_DIR,
  port: Number(pick('NAS_PORT', 'port', 8686)),
  host: pick('NAS_HOST', 'host', '0.0.0.0'),
  dataDir,
  tmpDir: path.join(dataDir, 'tmp'),
  dbFile: path.join(dataDir, 'meta.db'),
  roots,
  /**
   * 唯一可写根。单根模型：成员只能写在它的子目录里（见 docs/MODE-REFACTOR-PLAN.md 3.6）。
   * 保留 `roots` 数组是为了兼容历史部署，但成员白名单一律以 roots[0] 为基准 ——
   * 多根下只对主令牌/管理员开放其余根，详见 index.js 启动提示。
   */
  root: roots[0],
  defaultTarget: pick('NAS_DEFAULT_TARGET', 'defaultTarget', roots[0].virtual + '/phone-backup'),
  chunkSize: Number(pick('NAS_CHUNK_SIZE', 'chunkSize', 4 * 1024 * 1024)),
  maxBodyBytes: 1024 * 1024,               // JSON 请求体上限 1 MB
  trashRetentionDays: Number(pick('NAS_TRASH_DAYS', 'trashRetentionDays', 30)),
  /** 僵尸上传任务回收阈值（毫秒）：超过这个时长没动静的 open 任务会被清掉分片 */
  staleUploadMs: posInt(pick('NAS_STALE_UPLOAD_MS', 'staleUploadMs', 24 * 3600_000), 24 * 3600_000),
  /** 归档总容量上限（字节）。0 = 不限 */
  quotaBytes: parseQuota(pick('NAS_QUOTA', 'quotaBytes', 0)),
  /** CORS 白名单。默认 ['*']（保持既有行为）；设 NAS_CORS_ORIGIN 可收紧 */
  corsOrigins: parseOrigins(pick('NAS_CORS_ORIGIN', 'corsOrigins', undefined)),
  /**
   * 接入端点目录。运维把已经存在的 IPv6 / P2P / Tailscale / Cloudflare Tunnel / 中转地址
   * 写在这里（NAS_ACCESS_ROUTES 或 config.json 的 accessRoutes），
   * /api/v1/ping 的 access 块会把它交给客户端；写错任意一条都拒绝启动。
   * 默认 [] —— 不配就没有「服务器告知的推荐地址」，老部署行为不变。
   */
  accessRoutes: parseAccessRoutes(pick('NAS_ACCESS_ROUTES', 'accessRoutes', undefined)),
  /** 内建服务器中转（null = 未配，不启动 RelayAgent） */
  relay: resolveRelay(),
  /** P2P 打洞 rendezvous（port=0 且在自建时 = 未启用） */
  p2p: resolveP2P(),
  /**
   * 是否信任反代传来的 X-Forwarded-For。**默认不信任**。
   * 不信任时 `clientIp` 用 socket 的真实地址；信任时取 XFF 第一段。
   * 这个开关与限速强相关：默认信任的话，任何客户端都能伪造成千上万个假 IP
   * 把限速绕过——那限速就等于没做。
   */
  trustProxy: parseBool(pick('NAS_TRUST_PROXY', 'trustProxy', false)),
  /** 认证失败限速：窗口内累计多少次失败就封锁多久 */
  authFailLimit: posInt(pick('NAS_AUTH_FAIL_LIMIT', 'authFailLimit', 20), 20),
  authFailWindowMs: posInt(pick('NAS_AUTH_FAIL_WINDOW', 'authFailWindowMs', 300_000), 300_000),
  authLockMs: posInt(pick('NAS_AUTH_LOCK', 'authLockMs', 60_000), 60_000),
  /**
   * 管理员会话有效期。默认 12 小时 —— 够「睡前改一次配置、第二天再看一眼」。
   * 做成配置项有两个实际用途：公网暴露的环境想收紧，测试要能把它调到几百毫秒
   * 去验证过期判定（不这么做就只能去改库，那是测不出来的）。
   */
  adminSessionTtlMs: posInt(pick('NAS_ADMIN_SESSION_TTL_MS', 'adminSessionTtlMs', 12 * 3600_000), 12 * 3600_000),
  /**
   * 播放签名直链的有效期。默认 5 分钟。
   *
   * 只要够「点开播放 → 浏览器把缓冲拉起来」，不需要更长：视频的后续请求
   * 是 Range 续传，播放器会在 403 时重签一次。设长只会让「URL 被粘到别处」
   * 这件事的暴露窗口变大。测试要验过期判定时把它调到几百毫秒（见 test/media.mjs）。
   */
  mediaLinkTtlMs: posInt(pick('NAS_MEDIA_LINK_TTL_MS', 'mediaLinkTtlMs', 300_000), 300_000),
  /** 照片引擎（PiGallery2）。null = 未接入，照片层整体不存在 */
  engine: resolveEngine(),
  tls: resolveTls(),
  token: resolveToken(),
};

fs.mkdirSync(config.tmpDir, { recursive: true });
// 分片暂存里是**用户文件的明文片段**（开启端到端加密的除外），权限必须比归档目录更紧
harden(config.tmpDir, 0o700);

// 刻意不创建 roots 目录。
// 落点是用户的 NAS 目录，由挂载决定它存不存在；服务端一旦「帮忙」建出来，
// 就会把「挂载没配对」这件事掩盖成「目录一切正常」——
// 而那正是群晖上最坑的一类故障（文件写进去了，DSM 里却找不到）。
// 根不存在时应该在启动自检里报出来，而不是悄悄补一个空目录。
