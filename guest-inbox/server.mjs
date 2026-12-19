import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { Store } from './lib/store.mjs';
import { RateLimiter } from './lib/auth.mjs';
import { KeyedLocks, SerialLock } from './lib/locks.mjs';
import { Security } from './lib/security.mjs';
import { createHandler } from './lib/routes.mjs';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

function defaultLogger(level, message, meta = {}) {
  const line = { time: new Date().toISOString(), level, message, ...meta };
  const target = level === 'error' ? console.error : console.log;
  target(JSON.stringify(line));
}

/**
 * 创建（但不监听）NAS HTTP 服务。供 node:test 直接使用：
 *
 *   const app = await createNasServer({ dataDir, uploadDir, adminPassword });
 *   await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
 *   ...
 *   await app.close();
 *
 * @param {object} [overrides] 覆盖配置（host/port/dataDir/uploadDir/publicDir/
 *   adminPassword/production/demo/seedDemo/env/logger）。
 * @returns {Promise<{server: import('node:http').Server, config: object,
 *   store: Store, url: string|null, close: () => Promise<void>}>}
 */
export async function createNasServer(overrides = {}) {
  const logger = overrides.logger ?? defaultLogger;
  const config = loadConfig(overrides);

  for (const warning of config.warnings) logger('warn', warning);

  const store = new Store(config, logger);
  await store.init();
  if (config.externalAdminAuth) {
    const revoked = store.revokeAdminSessions();
    if (revoked) await store.persist();
  }
  if (config.seedDemo) await store.ensureDemoCollection();

  const rateLimiter = new RateLimiter();
  const locks = new KeyedLocks();
  const stateLock = new SerialLock();

  const security = new Security({ config, store, locks, stateLock, rateLimiter });
  const handler = createHandler({
    security,
    config,
    store,
    log: logger,
    rateLimiter,
    locks,
    stateLock,
    authorizeAdmin: overrides.authorizeAdmin,
  });

  const server = http.createServer(handler);
  server.requestTimeout = 0; // 上传分片可能较慢，不使用全局请求超时
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  const cleanupTimer = setInterval(() => {
    void security.cleanup({ dryRun: false }).catch(err => logger('warn', '闲置分片清理未完成', { error: err.message }));
  }, config.cleanupIntervalMs);
  cleanupTimer.unref();
  let closing = null;
  async function close() {
    if (closing) return closing;
    clearInterval(cleanupTimer);
    closing = (async () => {
      if (!server.listening) return;
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // 测试/重启场景下不必等待 keep-alive 空闲连接自然过期。
        server.closeAllConnections?.();
      });
    })();
    return closing;
  }

  const address = server.address();
  const url = address
    ? `http://${formatHost(config.host)}:${address.port}`
    : null;

  return { server, handle: handler, config, store, security, locks, stateLock, url, close };
}

function formatHost(host) {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

