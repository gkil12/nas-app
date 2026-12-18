import path from 'node:path';
import { createNasServer as createInboxDomain } from '../../guest-inbox/server.mjs';
import { forbidden } from '../../guest-inbox/lib/errors.mjs';

export async function createGuestInbox({ logger = () => {} } = {}) {
  const app = await createInboxDomain({
    host: '127.0.0.1',
    port: 0,
    production: true,
    externalAdminAuth: true,
    demo: false,
    seedDemo: false,
    dataDir: process.env.GUEST_INBOX_DATA_DIR || '/guest-inbox-data',
    uploadDir: process.env.GUEST_INBOX_UPLOAD_DIR || '/uploads',
    tmpDir: process.env.GUEST_INBOX_TMP_DIR || '/uploads/.shiguang-parts',
    archiveDir: process.env.GUEST_INBOX_ARCHIVE_DIR || '',
    publicDir: path.resolve(import.meta.dirname, '../../guest-inbox/public'),
    authorizeAdmin(req) {
      if (req.principal?.kind === 'root' || req.principal?.kind === 'admin') return req.principal;
      throw forbidden('ROOT_ONLY', '该操作需要 NAS 管理员会话');
    },
    logger,
  });
  return app;
}
