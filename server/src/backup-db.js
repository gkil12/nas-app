import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config, hardenDb } from './config.js';

/** All backup state lives in its own SQLite file; the main metadata DB is untouched. */
export function openBackupDb(file = process.env.NAS_BACKUP_DB || path.join(config.dataDir, 'backup.db')) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS backup_configs (
        token_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, device_id TEXT NOT NULL,
        data TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS backup_runs (
        id TEXT PRIMARY KEY, token_key TEXT NOT NULL, owner_id TEXT NOT NULL, device_id TEXT NOT NULL,
        checked_at INTEGER NOT NULL, listed INTEGER NOT NULL, skipped INTEGER NOT NULL,
        counts TEXT NOT NULL, target_dir TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS backup_runs_device ON backup_runs(token_key, checked_at DESC);
      CREATE TABLE IF NOT EXISTS backup_reports (
        run_id TEXT PRIMARY KEY, token_key TEXT NOT NULL, owner_id TEXT NOT NULL, device_id TEXT NOT NULL,
        uploaded INTEGER NOT NULL, skipped INTEGER NOT NULL, bytes REAL NOT NULL, failed TEXT NOT NULL, reported_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS backup_reports_device ON backup_reports(token_key, reported_at DESC);
      CREATE TABLE IF NOT EXISTS backup_plans (
        run_id TEXT NOT NULL REFERENCES backup_runs(id), entry_no INTEGER NOT NULL, item TEXT NOT NULL,
        state TEXT NOT NULL, error TEXT, PRIMARY KEY (run_id, entry_no)
      );
    `);
    return db;
  } catch (e) {
    try { db.close(); } catch {}
    throw e;
  } finally { hardenDb(file); }
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
