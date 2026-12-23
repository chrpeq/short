import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../core/sqlite.js';

const scratch = mkdtempSync(join(tmpdir(), 'short-sync-migration-'));
const path = join(scratch, 'legacy.db');
process.env.SHORT_SEAT = 'linux';
process.env.SHORT_DB = path;
process.env.SHORT_STATE_DIR = scratch;   // config and default locations stay in scratch
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');

// Exact pre-repair shapes of the four migrated tables. The normal schema loader
// creates every unrelated table around these before migrate() runs.
const legacy = new Db(path);
legacy.exec(`
  PRAGMA foreign_keys=ON;
  CREATE TABLE entry (
    id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, expansion TEXT NOT NULL,
    definition TEXT, semantics TEXT,
    type TEXT NOT NULL CHECK(type IN ('expansion','term','directive')),
    tier TEXT NOT NULL CHECK(tier IN ('premium','scarce','standard','tail')),
    layer TEXT NOT NULL CHECK(layer IN ('native','core','personal','domain')),
    family_id INTEGER, scope TEXT NOT NULL DEFAULT 'global',
    status TEXT NOT NULL CHECK(status IN ('active','candidate','reserved','retired')),
    standalone_only INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE candidate (
    id INTEGER PRIMARY KEY, meaning TEXT NOT NULL, candidate_code TEXT NOT NULL,
    utility_score REAL, component_scores TEXT,
    status TEXT NOT NULL DEFAULT 'proposed', decided_by TEXT, decided_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    UNIQUE(candidate_code,meaning)
  );
  CREATE TABLE change_log (
    id INTEGER PRIMARY KEY, entry_id INTEGER REFERENCES entry(id), old TEXT, new TEXT,
    reason TEXT NOT NULL, approved_by TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE deletion_event (
    id INTEGER PRIMARY KEY, code TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  INSERT INTO entry (id,code,expansion,type,tier,layer,status) VALUES (7,'zzmig','migration row','expansion','tail','personal','active');
  CREATE VIRTUAL TABLE entry_fts USING fts5(code,expansion,definition,semantics,content='entry',content_rowid='id');
  INSERT INTO entry_fts(rowid,code,expansion,definition,semantics) VALUES (7,'zzmig','migration row',NULL,NULL);
  INSERT INTO change_log (id,entry_id,old,new,reason,approved_by) VALUES (41,7,NULL,'zzmig = migration row (expansion, active)','legacy','owner');
  INSERT INTO deletion_event (id,code,actor,reason) VALUES (11,'zzold','owner','legacy delete');
`);
legacy.close();

const { openDb, closeDb } = await import('../core/db.js');

after(() => {
  closeDb();
  rmSync(scratch, { recursive: true, force: true });
});

test('a failed migration leaves no open handle, and the retry has foreign keys on', () => {
  // A leftover rebuild table makes the change_log rebuild fail inside migrate().
  const blocker = new Db(path);
  blocker.exec('CREATE TABLE change_log_next (id INTEGER)');
  blocker.close();
  assert.throws(() => openDb(), /change_log_next/);
  assert.throws(() => openDb(), /change_log_next/, 'the failed handle was not cached: the retry migrates again');

  const repair = new Db(path);
  repair.exec('DROP TABLE change_log_next');
  repair.close();
  const db = openDb();
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  closeDb();
});

test('legacy peer schema migrates repeatably without losing ids or reusing event ids', () => {
  let db = openDb();
  const entry = db.prepare("SELECT id,sync_id FROM entry WHERE code='zzmig'").get() as { id: number; sync_id: string };
  assert.equal(entry.id, 7);
  assert.match(entry.sync_id, /^legacy-[0-9a-f]{64}$/);
  assert.match((db.prepare("SELECT sql FROM sqlite_master WHERE name='change_log'").get() as { sql: string }).sql, /AUTOINCREMENT/);
  assert.match((db.prepare("SELECT sql FROM sqlite_master WHERE name='deletion_event'").get() as { sql: string }).sql, /AUTOINCREMENT/);
  assert.equal((db.prepare('SELECT id,origin FROM change_log').get() as { id: number; origin: string }).id, 41);
  assert.equal((db.prepare('SELECT origin FROM change_log').get() as { origin: string }).origin, 'linux');
  assert.equal((db.prepare('SELECT id,origin FROM deletion_event').get() as { id: number; origin: string }).id, 11);

  const a = Number(db.prepare("INSERT INTO change_log (entry_id,old,new,reason,approved_by,origin) VALUES (7,'{}','{}','a','owner','linux')").run().lastInsertRowid);
  db.prepare('DELETE FROM change_log WHERE id=?').run(a);
  const b = Number(db.prepare("INSERT INTO change_log (entry_id,old,new,reason,approved_by,origin) VALUES (7,'{}','{}','b','owner','linux')").run().lastInsertRowid);
  assert.ok(b > a);

  closeDb();
  db = openDb();
  assert.equal((db.prepare("SELECT sync_id FROM entry WHERE code='zzmig'").get() as { sync_id: string }).sync_id, entry.sync_id);
  assert.match((db.prepare("SELECT sql FROM sqlite_master WHERE name='change_log'").get() as { sql: string }).sql, /AUTOINCREMENT/);
});
