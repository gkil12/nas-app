import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';

const serverDir = path.resolve(import.meta.dirname, '..');
const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'nas-autobackup-'));
try {
  await fsp.mkdir(path.join(directory, 'data'), { recursive: true });
  await fsp.mkdir(path.join(directory, 'disk'), { recursive: true });
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'backup-harness.mjs')], {
    cwd: serverDir, env: { ...process.env, NODE_OPTIONS: '', NAS_TOKEN: crypto.randomBytes(32).toString('base64url'), NAS_DATA_DIR: path.join(directory, 'data'), NAS_BACKUP_DB: path.join(directory, 'data', 'backup.db'), NAS_CONFIG: path.join(directory, 'absent.json'), NAS_ROOTS: JSON.stringify([{ virtual: '/v', disk: path.join(directory, 'disk') }]), NAS_PORT: '0', NAS_HOST: '127.0.0.1', NAS_AUTOSTART: 'false', GUEST_INBOX_DATA_DIR: path.join(directory, 'guest') }, stdio: 'inherit',
  });
  let code;
  try { [code] = await once(child, 'exit'); }
  finally { if (child.exitCode === null) child.kill(); }
  if (code !== 0) throw new Error(`backup harness failed with exit code ${code}`);
  const { DatabaseSync } = await import('node:sqlite');
  const state = new DatabaseSync(path.join(directory, 'data', 'backup.db'), { readOnly: true });
  try {
    assert.equal(state.prepare('SELECT COUNT(*) AS n FROM backup_runs').get().n, 6);
    assert.equal(state.prepare('SELECT COUNT(*) AS n FROM backup_reports').get().n, 4);
    assert.equal(state.prepare('SELECT COUNT(*) AS n FROM backup_configs').get().n, 2);
    assert.equal(state.prepare('SELECT bytes FROM backup_reports WHERE run_id=?').get('manual:front:1').bytes, 99);
    assert.equal(state.prepare('SELECT COUNT(*) AS n FROM backup_plans WHERE run_id=?').get('manual:front:1').n, 0);
  } finally { state.close(); }
  console.log('Backup persistence: 29 API assertions; 6 runs / 4 reports from the live instance; manual report persisted');
} finally {
  assert.equal(path.dirname(directory), os.tmpdir());
  assert.match(path.basename(directory), /^nas-autobackup-/);
  for (let i = 0; ; i++) {
    try { await fsp.rm(directory, { recursive: true, force: true }); break; }
    catch (e) { if (e.code !== 'EBUSY' || i >= 20) throw e; await new Promise(r => setTimeout(r, 150)); }
  }
}
