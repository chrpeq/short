// Verified SQLite recovery snapshots for the short registry. The public route
// can only call backupLiveDatabase(); test/reseed callers supply their own
// isolated target explicitly.

import { Db } from './sqlite.js';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DB_PATH } from './db.js';
import { LIVE_DB, isWindows } from './paths.js';

/** This install's canonical registry: short.db in the state directory (paths.ts). */
export const LIVE_DB_PATH = LIVE_DB;
export const SNAPSHOT_KEEP = 14;

export type BackupResult = {
  path: string;
  entries: number;
  removed: number;
};

export type BackupHook = {
  /** Test-only seam: runs after VACUUM INTO and before verification. */
  afterSnapshot?: (path: string) => void;
};

export const backupDirectoryFor = (dbPath: string): string => join(dirname(dbPath), 'bk');
const lockDirectoryFor = (dbPath: string): string => join(dirname(dbPath), '.bk-lock');

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function ensureDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The reparse-point refusal holds on every platform: lstatSync reports a
  // Windows symlink or junction as a symbolic link, so a redirected backup
  // directory fails closed here exactly as it does on POSIX. Only the mode
  // clamp is POSIX-only — on NTFS the state directory's ACL carries that
  // property.
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`backup destination is not a real directory: ${dir}`);
  }
  if (!isWindows) chmodSync(dir, 0o700);
}

/** Snapshot and reseed share this lock. A live owner command must never take a
 * copy while reseed has passed its pre-wipe checkpoint. */
export function withBackupLock<T>(dbPath: string, work: () => T): T {
  const lock = lockDirectoryFor(dbPath);
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error('short backup or forced reseed is already running; no snapshot was made');
    throw error;
  }
  try {
    return work();
  } finally {
    rmdirSync(lock);
  }
}

function verify(path: string): number {
  const copy = new Db(path, { readOnly: true });
  try {
    const integrity = (copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined)?.integrity_check;
    if (integrity !== 'ok') throw new Error(`integrity_check returned ${String(integrity)}`);
    const entries = (copy.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n;
    if (entries <= 0) throw new Error('entry count is zero');
    return entries;
  } finally {
    copy.close();
  }
}

function retain(dir: string): number {
  const file = readdirSync(dir)
    .filter((name) => /^short-\d{6}-\d{6}\.db$/.test(name))
    .sort()
    .reverse();
  for (const name of file.slice(SNAPSHOT_KEEP)) rmSync(join(dir, name), { force: true });
  return Math.max(0, file.length - SNAPSHOT_KEEP);
}

/** The public filename grammar is second-resolution. Manual commands can still
 * land in the same second, so advance only the filename timestamp until an
 * unused canonical name is found; a suffix would break the retained-series
 * grammar and lexical ordering contract. */
function uniqueSnapshotPath(dir: string): string {
  const base = Date.now();
  for (let offset = 0; offset < 86_400; offset++) {
    const path = join(dir, `short-${stamp(new Date(base + offset * 1000))}.db`);
    if (!existsSync(path)) return path;
  }
  throw new Error(`no free snapshot name remains in ${dir} for the next 24 hours`);
}

/** Create and verify one snapshot. This lower-level export supports only
 * isolated tests and the reseed path; the owner command uses the live-only
 * wrapper below. */
export function createDatabaseBackup(
  db: Db,
  options: { dbPath: string; lockHeld?: boolean; hook?: BackupHook } = { dbPath: DB_PATH },
): BackupResult {
  const run = (): BackupResult => {
    const dir = backupDirectoryFor(options.dbPath);
    ensureDirectory(dir);
    const path = uniqueSnapshotPath(dir);
    let attempted = false;
    try {
      attempted = true;
      db.prepare('VACUUM INTO ?').run(path);
      if (!isWindows) chmodSync(path, 0o600);   // NTFS: the directory ACL covers it
      options.hook?.afterSnapshot?.(path);
      const entries = verify(path);
      return { path, entries, removed: retain(dir) };
    } catch (error) {
      if (attempted && existsSync(path)) rmSync(path, { force: true });
      throw new Error(`short backup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return options.lockHeld ? run() : withBackupLock(options.dbPath, run);
}

/** The sole owner-facing backup entry point. The short service must use its
 * canonical database; a late or hostile SHORT_DB value cannot redirect it. */
export function backupLiveDatabase(db: Db): BackupResult {
  if (DB_PATH !== LIVE_DB_PATH) {
    throw new Error(`refusing backup: short service DB is not canonical (${DB_PATH})`);
  }
  return createDatabaseBackup(db, { dbPath: LIVE_DB_PATH });
}
