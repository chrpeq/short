import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWindows, paths, seat } from './paths.js';
import { Db } from './sqlite.js';
import { legacySyncId } from './sync-model.js';

/** The registry this process uses, resolved ONCE at module load. A test must
 * set SHORT_DB before anything imports this module; see the test-safety rules
 * in src/fixture/export-fixture.ts. */
export const DB_PATH = paths.db;

/** This install's seat id, resolved once. Stamped on every change_log row so a
 * peer can tell our changes from its own and never replays a row back at us. */
export const SEAT = seat();

const here = dirname(fileURLToPath(import.meta.url));

let db: Db | null = null;

/** Owner-only permissions on the DB directory and every SQLite file
 * (db/wal/shm): corpus aggregates are owner-sensitive, so nothing here is
 * world-readable.
 *
 * NTFS has no mode bits, so on win32 this is a no-op and the property must
 * come from the state directory's ACL. Calling chmodSync there would silently
 * succeed while changing nothing, which is worse than not calling it: it would
 * read as a guard that holds. */
function clampPermissions(): void {
  if (isWindows) return;
  const dir = dirname(DB_PATH);
  chmodSync(dir, 0o700);
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${DB_PATH}${suffix}`;
    if (existsSync(p)) chmodSync(p, 0o600);
  }
}

export function openDb(): Db {
  if (db) return db;
  mkdirSync(dirname(DB_PATH), { recursive: true, mode: 0o700 });
  const handle = new Db(DB_PATH);
  try {
    // Connection pragmas live here, not in schema.sql: WAL is persistent in the
    // file and foreign_keys is per connection, so one place sets both.
    handle.exec('PRAGMA journal_mode = WAL');
    handle.exec('PRAGMA foreign_keys = ON');
    // schema.sql ships beside the compiled module (copied by the build script).
    handle.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
    migrate(handle);
  } catch (err) {
    // A schema or migration failure must not leave a half-migrated handle
    // behind for the next openDb() to return.
    handle.close();
    throw err;
  }
  db = handle;
  clampPermissions();
  return db;
}

/** Upgrades for databases created by earlier schema versions — a restored
 * snapshot or a peer's registry may predate the current schema.sql.
 *
 * `ALTER TABLE … ADD COLUMN` has no IF NOT EXISTS form, and schema.sql runs on
 * EVERY open, so the guards live in code. Adding a column rather than
 * rewriting the table leaves the change_log rows — the audit trail — byte for
 * byte as they were.
 *
 * The origin DEFAULT is this seat's id, baked at migration time: every
 * pre-existing row is then correctly attributed, because before peering
 * existed every change in a database was made on the seat holding it. Insert
 * sites still name the origin explicitly, so a database seeded from another
 * seat cannot lend its baked default to rows written here. */
function columns(database: Db, table: string): Set<string> {
  return new Set((database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

function tableSql(database: Db, table: string): string {
  return (database.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(table) as { sql: string } | undefined)?.sql ?? '';
}

function rebuildEventTable(database: Db, table: 'change_log' | 'deletion_event'): void {
  if (/AUTOINCREMENT/i.test(tableSql(database, table))) return;
  // Foreign keys must be off while the table is dropped and renamed; the
  // pragma cannot be changed inside a transaction, so it is re-enabled in a
  // finally block — a failed rebuild must not leave the handle running with
  // enforcement off.
  database.exec('PRAGMA foreign_keys = OFF');
  try {
    rebuildEventTableInTx(database, table);
  } finally {
    database.exec('PRAGMA foreign_keys = ON');
  }
}

function rebuildEventTableInTx(database: Db, table: 'change_log' | 'deletion_event'): void {
  const tx = database.transaction(() => {
    if (table === 'change_log') {
      database.exec(`
        CREATE TABLE change_log_next (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entry_id INTEGER REFERENCES entry(id), old TEXT, new TEXT,
          reason TEXT NOT NULL, approved_by TEXT NOT NULL,
          at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
          origin TEXT NOT NULL DEFAULT 'unknown'
        );
        INSERT INTO change_log_next (id, entry_id, old, new, reason, approved_by, at, origin)
          SELECT id, entry_id, old, new, reason, approved_by, at, origin FROM change_log ORDER BY id;
        DROP TABLE change_log;
        ALTER TABLE change_log_next RENAME TO change_log;
      `);
    } else {
      database.exec(`
        CREATE TABLE deletion_event_next (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT NOT NULL, sync_id TEXT, shape_hash TEXT,
          actor TEXT NOT NULL, reason TEXT NOT NULL,
          at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
          origin TEXT NOT NULL DEFAULT 'unknown'
        );
        INSERT INTO deletion_event_next (id, code, sync_id, shape_hash, actor, reason, at, origin)
          SELECT id, code, sync_id, shape_hash, actor, reason, at, origin FROM deletion_event ORDER BY id;
        DROP TABLE deletion_event;
        ALTER TABLE deletion_event_next RENAME TO deletion_event;
        CREATE INDEX deletion_event_code_idx ON deletion_event(code);
      `);
    }
  });
  tx();
}

function migrate(database: Db): void {
  const entry = columns(database, 'entry');
  if (!entry.has('sync_id')) database.exec('ALTER TABLE entry ADD COLUMN sync_id TEXT');
  const setSyncId = database.prepare('UPDATE entry SET sync_id = ? WHERE id = ?');
  for (const row of database.prepare('SELECT id, code FROM entry WHERE sync_id IS NULL').all() as { id: number; code: string }[]) {
    setSyncId.run(legacySyncId(row.code), row.id);
  }
  database.exec('CREATE UNIQUE INDEX IF NOT EXISTS entry_sync_id_idx ON entry(sync_id)');

  const candidate = columns(database, 'candidate');
  if (!candidate.has('kind')) database.exec("ALTER TABLE candidate ADD COLUMN kind TEXT NOT NULL DEFAULT 'proposal'");
  if (!candidate.has('payload')) database.exec('ALTER TABLE candidate ADD COLUMN payload TEXT');

  // SEAT is interpolated into DDL (a DEFAULT cannot be bound as a parameter).
  // It is safe only because config.ts's SEAT_ID grammar admits
  // `[a-z][a-z0-9-]{0,31}` — no quote can appear — and seat() refuses anything
  // else before this module loads.
  const changeLog = columns(database, 'change_log');
  if (!changeLog.has('origin')) {
    database.exec(`ALTER TABLE change_log ADD COLUMN origin TEXT NOT NULL DEFAULT '${SEAT}'`);
  }

  const deletion = columns(database, 'deletion_event');
  if (!deletion.has('sync_id')) database.exec('ALTER TABLE deletion_event ADD COLUMN sync_id TEXT');
  if (!deletion.has('shape_hash')) database.exec('ALTER TABLE deletion_event ADD COLUMN shape_hash TEXT');
  if (!deletion.has('origin')) {
    database.exec(`ALTER TABLE deletion_event ADD COLUMN origin TEXT NOT NULL DEFAULT '${SEAT}'`);
  }

  rebuildEventTable(database, 'change_log');
  rebuildEventTable(database, 'deletion_event');
}

export function closeDb(): void {
  db?.close();
  db = null;
}
