// Seed short.db from the sample registry (seed-data.ts).
// Direct inserts by design: the seed IS the baseline, so it bypasses
// createEntry's collision guard (which exists to protect this baseline) while
// still writing full change_log provenance for every row. It also records the
// seed's usage as the shared-seed baseline, so two installs seeded from the
// same data count that usage once when they sync.
// Idempotent: refuses to run over an existing registry unless --force.

import { openDb, DB_PATH } from './db.js';
import { createDatabaseBackup, withBackupLock } from './backup.js';
import {
  seedEntry, seedFamily, seedChangeLog, SEED_BENCHMARK_MODEL, SEED_DATE, SEED_ID, SEED_USAGE_SOURCE,
} from './seed-data.js';
import { legacySyncId } from './sync-model.js';

export function runSeed(force = false): { entries: number; aliases: number; families: number; backup?: string } {
  const db = openDb();
  const existing = (db.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n;
  if (existing > 0 && !force) {
    throw new Error(`registry already seeded (${existing} entries) — pass --force to wipe and reseed`);
  }
  const work = (): { entries: number; aliases: number; families: number; backup?: string } => {
    // The pre-wipe copy has the same verification, retention, name, and
    // destination contract as `short bkup`. withBackupLock() below keeps a
    // service request from taking a concurrent copy mid-reseed.
    const backup = existing > 0
      ? createDatabaseBackup(db, { dbPath: DB_PATH, lockHeld: true }).path
      : undefined;
    const stats = { entries: 0, aliases: 0, families: 0 };
    const seedTx = db.transaction(() => {
      if (existing > 0) {
        for (const t of ['change_log', 'candidate', 'benchmark', 'usage', 'alias', 'entry', 'family',
          'sync_usage_baseline', 'sync_corpus_baseline', 'sync_meta']) {
          db.prepare(`DELETE FROM ${t}`).run();
        }
      }

      const famId = new Map<string, number>();
      for (const f of seedFamily) {
        const r = db.prepare(`INSERT INTO family (root_code, grammar_note) VALUES (?, ?)`).run(f.root, f.note);
        famId.set(f.root, Number(r.lastInsertRowid));
        stats.families++;
      }

      const insertEntry = db.prepare(
        `INSERT INTO entry (sync_id, code, expansion, definition, semantics, type, tier, layer, family_id, scope, status, standalone_only)
         VALUES (@syncId, @code, @expansion, @definition, @semantics, @type, @tier, @layer, @familyId, 'global', @status, @standalone)`
      );
      const insertAlias = db.prepare(`INSERT INTO alias (entry_id, phrase, weight, source) VALUES (?, ?, 1.0, 'sample-seed')`);
      const insertUsage = db.prepare(`INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, ?, ?, ?)`);
      const insertBaseline = db.prepare(`INSERT INTO sync_usage_baseline (code, count) VALUES (?, ?)`);
      const insertBench = db.prepare(
        `INSERT INTO benchmark (code, candidate_meaning, model, model_version, direction, result, class, tested_at)
         VALUES (?, ?, ?, NULL, 'both', 'seed aggregate class', ?, ?)`
      );
      const insertLog = db.prepare(`INSERT INTO change_log (entry_id, old, new, reason, approved_by) VALUES (?, ?, ?, ?, ?)`);

      for (const s of seedEntry) {
        const r = insertEntry.run({
          syncId: legacySyncId(s.code), code: s.code, expansion: s.expansion, definition: s.definition ?? null,
          semantics: s.semantics ?? null, type: s.type, tier: s.tier, layer: s.layer,
          familyId: s.family ? famId.get(s.family) ?? null : null,
          status: s.status, standalone: s.standaloneOnly ? 1 : 0,
        });
        const id = Number(r.lastInsertRowid);
        stats.entries++;
        for (const a of s.aliases ?? []) {
          insertAlias.run(id, a);
          stats.aliases++;
        }
        if (s.fPerWeek) {
          insertUsage.run(id, s.fPerWeek, SEED_DATE, SEED_USAGE_SOURCE);
          insertBaseline.run(s.code, s.fPerWeek);
        }
        if (s.class) insertBench.run(s.code, s.expansion, SEED_BENCHMARK_MODEL, s.class, SEED_DATE);
        insertLog.run(id, null, `${s.code} = ${s.expansion} (${s.type}, ${s.status})`, 'sample seed', 'sample seed');
      }

      for (const c of seedChangeLog) {
        const row = db.prepare(`SELECT id FROM entry WHERE code = ?`).get(c.code) as { id: number } | undefined;
        insertLog.run(row?.id ?? null, c.old, c.new_, c.reason, c.approvedBy);
      }
      db.prepare(`INSERT INTO sync_meta (key, value) VALUES ('shared_seed', ?)`).run(SEED_ID);
    });
    seedTx();
    return { ...stats, backup };
  };
  return existing > 0 ? withBackupLock(DB_PATH, work) : work();
}

const invokedDirectly = process.argv[1]?.endsWith('seed.js') || process.argv[1]?.endsWith('seed.ts');
if (invokedDirectly) {
  const force = process.argv.includes('--force');
  try {
    const s = runSeed(force);
    if (s.backup) console.log(`pre-reseed backup: ${s.backup}`);
    console.log(`seeded ${DB_PATH}: ${s.entries} entries, ${s.aliases} aliases, ${s.families} families`);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}
