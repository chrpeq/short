// Peer sync — change-log pull replay between two installs (seats).
//
// THE MODEL. Two seats that are never running at the same time (the two
// operating systems of a dual-boot machine, say) cannot be clients of each
// other, so there is no live link to keep them equal. What they can share is a
// disk each can read while the other is down. Every mutation already writes a
// change_log row (the no-silent-remapping invariant), so that log IS the
// replication stream, and sync is a pull: open the peer's database, replay the
// rows it made that we have not seen, record how far we got.
//
// FOUR PROPERTIES THIS FILE EXISTS TO HOLD:
//
//  1. Never writes to the peer. The peer's three SQLite files are COPIED to a
//     temporary directory and opened there. The copy is also what makes reading a
//     WAL-mode database safe while its own seat is down.
//  2. No ping-pong. Every replayed change is recorded with the ORIGIN it had on
//     the peer, not with this seat's id, so the peer's next sync sees its own
//     origin on those rows and skips them.
//  3. Replays operations, never rows. `entry.id` is per-seat and means nothing
//     across a peer, and change_log does not carry the code in a machine-readable
//     field — so every row is resolved to a CODE against the peer's own entry
//     table, and applied locally through the ordinary guards in rule.ts and
//     lifecycle.ts. A replayed change passes exactly the checks an owner's change
//     passes.
//  4. Never resolves a conflict. If the local entry is not in the state the peer's
//     row expected, the change becomes a `candidate` row for the owner to decide.
//     Silently picking a winner is the one thing a registry of agreed meanings
//     must not do.

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from './config.js';
import { SEAT } from './db.js';
import { peer as configuredPeer, type Seat } from './paths.js';
import { createEntry, type EntryRow } from './rule.js';
import { corpusSnapshotSql, type CorpusRow } from './read-model.js';
import { applyLifecycle, LifecycleError } from './lifecycle.js';
import { Db } from './sqlite.js';
import {
  sameSyncShape, syncShape, syncShapeDigest, type SyncConflictPayload, type SyncShape,
} from './sync-model.js';

export type SyncReport = {
  seat: Seat;
  /** The peer's seat id, or null when none is configured or discoverable. */
  peer: Seat | null;
  peerDir: string | null;
  reachable: boolean;
  /** change_log rows examined (peer-origin, above the watermark). */
  examined: number;
  /** Changes applied to this registry. */
  replayed: number;
  /** Rows that needed nothing — the change was already present here. */
  alreadyPresent: number;
  /** Rows the owner has to decide: written to `candidate`, never auto-resolved. */
  conflicts: number;
  deletionsReplayed: number;
  benchmarkAdded: number;
  candidatesCarried: number;
  usageRows: number;
  corpusRows: number;
  baselineReady: boolean;
  baselineCopied: boolean;
  watermark: { changeLog: number; deletionEvent: number; benchmark: number };
  note?: string;
};

type ChangeRow = { id: number; entry_id: number | null; old: string | null; new: string | null; reason: string; approved_by: string; origin: string };
const CREATION = /^(\S+) = ([\s\S]*) \((expansion|term|directive), (active|candidate|reserved|retired)\)$/;

const attributesOf = (row: EntryRow | undefined): SyncConflictPayload['attributes'] => row ? ({
  type: row.type,
  tier: row.tier,
  layer: row.layer,
  scope: row.scope,
  standaloneOnly: Boolean(row.standalone_only),
}) : null;

/** Which peer to pull from. The configured peer by default; `peerDir`
 * overrides the directory, and the seat id then comes from the configuration
 * or, failing that, from the peer's own config.json. */
export function resolvePeer(opts: { peerDir?: string } = {}): { seat: Seat | null; dir: string | null; note?: string } {
  const configured = configuredPeer();
  const dir = opts.peerDir ?? configured?.stateDir ?? null;
  if (!dir) {
    return { seat: null, dir: null, note: 'no peer configured — set "peer": { "seat", "stateDir" } in the config file, or pass --peer <state-dir>' };
  }
  if (configured && (!opts.peerDir || opts.peerDir === configured.stateDir)) return { seat: configured.seat, dir };
  const peerConfig = join(dir, 'config.json');
  if (existsSync(peerConfig)) {
    try {
      return { seat: parseConfig(readFileSync(peerConfig, 'utf8'), peerConfig).seat, dir };
    } catch (e) {
      return { seat: null, dir, note: `cannot read the peer's seat id: ${(e as Error).message}` };
    }
  }
  if (configured) return { seat: configured.seat, dir };
  return { seat: null, dir, note: `no seat id for the peer at ${dir} — configure peer.seat, or give the peer a config.json` };
}

/** Pull the peer's changes into this registry.
 *
 * Returns a report rather than throwing when the peer is simply unreachable:
 * a peer's disk that is not mounted right now is a normal state of the world,
 * not a failure. */
export function syncFromPeer(db: Db, opts: { peerDir?: string } = {}): SyncReport {
  const me = SEAT;
  const target = resolvePeer(opts);
  const base: SyncReport = {
    seat: me, peer: target.seat, peerDir: target.dir, reachable: false, examined: 0, replayed: 0, alreadyPresent: 0,
    conflicts: 0, deletionsReplayed: 0, benchmarkAdded: 0, candidatesCarried: 0,
    usageRows: 0, corpusRows: 0, baselineReady: false, baselineCopied: false,
    watermark: { changeLog: 0, deletionEvent: 0, benchmark: 0 },
  };
  if (!target.seat || !target.dir) return { ...base, note: target.note };
  if (target.seat === me) {
    return { ...base, note: `the peer's seat id "${target.seat}" is this seat's own — refusing to replay our own changes` };
  }
  const peer = target.seat;
  const peerDb = join(target.dir, 'short.db');
  if (!existsSync(peerDb)) {
    return { ...base, note: `no peer registry at ${peerDb} — the peer has no registry yet, or its disk is not mounted` };
  }

  // Copy first, always. Opening the peer's live files would write to the other
  // seat's disk (a WAL recovery is a write) and defeats the one-writer rule.
  const temp = mkdtempSync(join(tmpdir(), 'short-sync-'));
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const from = `${peerDb}${suffix}`;
      if (existsSync(from)) copyFileSync(from, join(temp, `short.db${suffix}`));
    }
    const src = new Db(join(temp, 'short.db'), { mustExist: true });
    try {
      return replay(db, src, { ...base, reachable: true }, peer);
    } finally {
      src.close();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function replay(db: Db, src: Db, report: SyncReport, peer: Seat): SyncReport {
  const state = db.prepare('SELECT * FROM peer WHERE seat = ?').get(peer) as
    { last_change_log_id: number; last_deletion_event_id: number; last_benchmark_id: number } | undefined;
  const mark = {
    changeLog: state?.last_change_log_id ?? 0,
    deletionEvent: state?.last_deletion_event_id ?? 0,
    benchmark: state?.last_benchmark_id ?? 0,
  };

  // The peer's entry table is how an incoming row's entry_id becomes a CODE.
  // Rows whose entry has since been hard-deleted there do not exist: applyDelete
  // removes an entry's change_log rows inside the delete transaction.
  const peerEntry = new Map<number, EntryRow>();
  for (const row of src.prepare('SELECT * FROM entry').all() as EntryRow[]) peerEntry.set(row.id, row);

  const peerHasOrigin = (src.prepare('PRAGMA table_info(change_log)').all() as { name: string }[])
    .some((c) => c.name === 'origin');
  // A peer that has not yet run this migration has no origin column; every row in
  // it predates peering and is therefore its own. Treat them all as peer-origin.
  const incoming = (peerHasOrigin
    ? src.prepare('SELECT * FROM change_log WHERE origin = ? AND id > ? ORDER BY id').all(peer, mark.changeLog)
    : src.prepare('SELECT * FROM change_log WHERE id > ? ORDER BY id').all(mark.changeLog)) as ChangeRow[];

  const findLocal = (code: string): EntryRow | undefined =>
    db.prepare('SELECT * FROM entry WHERE code = ?').get(code) as EntryRow | undefined;

  const flagConflict = (
    code: string,
    why: string,
    row: { reason: string; approved_by: string },
    payload: Omit<SyncConflictPayload, 'version' | 'peer' | 'code'>,
  ): void => {
    const full: SyncConflictPayload = { version: 1, peer, code, ...payload };
    db.prepare(
      `INSERT OR IGNORE INTO candidate (meaning, candidate_code, status, kind, payload)
       VALUES (?, ?, 'proposed', 'sync_conflict', ?)`,
    ).run(`sync conflict (${peer}): ${why} — peer reason "${row.reason}", approved by ${row.approved_by}`, code, JSON.stringify(full));
    report.conflicts++;
  };

  const tx = db.transaction(() => {
    for (const row of incoming) {
      report.examined++;
      const peerRow = row.entry_id === null ? undefined : peerEntry.get(row.entry_id);

      // ── creation ─────────────────────────────────────────────────────────
      if (row.old === null) {
        const parsed = CREATION.exec(row.new ?? '');
        const code = parsed?.[1] ?? peerRow?.code;
        if (!code) continue;                                   // unparseable and the entry is gone
        const local = findLocal(code);
        if (local) {
          const expansion = parsed?.[2] ?? peerRow?.expansion ?? '';
          if (peerRow?.sync_id && local.sync_id !== peerRow.sync_id) {
            flagConflict(
              code,
              'the code was created independently on both seats',
              row,
              { operation: 'create', syncId: peerRow.sync_id, expected: null, proposed: syncShape(peerRow), attributes: attributesOf(peerRow) },
            );
            continue;
          }
          // Three ways this is NOT a conflict, and the third is the one a naive
          // comparison gets wrong. A code created on the peer and later edited
          // there has a creation row whose text is its ORIGINAL meaning, while
          // both registries now hold the edited one — that is agreement, not
          // divergence. So the creation text is only evidence of a conflict when
          // the peer's CURRENT row also disagrees with ours.
          if (local.expansion === expansion) { report.alreadyPresent++; continue; }
          if (peerRow && sameSyncShape(syncShape(local), syncShape(peerRow))) { report.alreadyPresent++; continue; }
          flagConflict(
            code,
            `added on both seats with different meanings ("${local.expansion}" here, "${peerRow?.expansion ?? expansion}" there)`,
            row,
            { operation: 'create', syncId: peerRow?.sync_id ?? null, expected: null, proposed: peerRow ? syncShape(peerRow) : null, attributes: attributesOf(peerRow) },
          );
          continue;
        }
        // Prefer the recorded creation text; fall back to the peer's current row
        // when the free-text form does not parse (it is not a machine field).
        try {
          createEntry(db, {
            code,
            expansion: parsed?.[2] ?? peerRow?.expansion ?? '',
            type: (parsed?.[3] ?? peerRow?.type ?? 'expansion') as EntryRow['type'],
            status: parsed?.[4] ?? peerRow?.status ?? 'active',
            definition: peerRow?.definition ?? undefined,
            semantics: peerRow?.semantics ?? undefined,
            standaloneOnly: Boolean(peerRow?.standalone_only),
            tier: peerRow?.tier, layer: peerRow?.layer, scope: peerRow?.scope,
            syncId: peerRow?.sync_id,
          }, { reason: row.reason, approvedBy: row.approved_by, origin: peer });
          report.replayed++;
        } catch (e) {
          flagConflict(code, `could not be created here: ${(e as Error).message}`, row, {
            operation: 'create', syncId: peerRow?.sync_id ?? null, expected: null,
            proposed: peerRow ? syncShape(peerRow) : null, attributes: attributesOf(peerRow),
          });
        }
        continue;
      }

      // ── edit / retire / restore ──────────────────────────────────────────
      const code = peerRow?.code;
      if (!code) continue;
      let before: SyncShape; let after: SyncShape;
      try {
        before = JSON.parse(row.old) as SyncShape;
        after = JSON.parse(row.new ?? '{}') as SyncShape;
      } catch {
        continue;                                              // not a shape row; nothing to apply
      }
      const local = findLocal(code);
      if (!local) {
        flagConflict(code, 'changed on the peer but absent here', row, {
          operation: 'update', syncId: peerRow?.sync_id ?? null, expected: before, proposed: after, attributes: attributesOf(peerRow),
        });
        continue;
      }
      if (sameSyncShape(syncShape(local), after)) { report.alreadyPresent++; continue; }
      if (peerRow?.sync_id && local.sync_id !== peerRow.sync_id) {
        flagConflict(code, 'the code identifies different logical entries on the two seats', row, {
          operation: 'update', syncId: peerRow.sync_id, expected: before, proposed: after, attributes: attributesOf(peerRow),
        });
        continue;
      }
      if (!sameSyncShape(syncShape(local), before)) {
        flagConflict(code, 'changed on both seats from different starting states', row, {
          operation: 'update', syncId: peerRow?.sync_id ?? null, expected: before, proposed: after, attributes: attributesOf(peerRow),
        });
        continue;
      }

      const auth = { reason: row.reason, approvedBy: row.approved_by, confirm: code, origin: peer };
      try {
        if (before.status !== after.status) {
          const action = after.status === 'retired' ? 'retire' : after.status === 'active' ? 'restore' : null;
          if (!action) {
            flagConflict(code, `status change ${before.status} → ${after.status} has no replayable action`, row, {
              operation: 'update', syncId: peerRow?.sync_id ?? null, expected: before, proposed: after, attributes: attributesOf(peerRow),
            });
            continue;
          }
          applyLifecycle(db, { action, code, ...auth });
        } else {
          const patch: Record<string, string | null> = {};
          if (before.expansion !== after.expansion) patch.expansion = after.expansion;
          if ((before.definition ?? null) !== (after.definition ?? null)) patch.definition = after.definition;
          if ((before.semantics ?? null) !== (after.semantics ?? null)) patch.semantics = after.semantics;
          applyLifecycle(db, { action: 'edit', code, ...auth, patch, expectedVersion: local.version });
        }
        report.replayed++;
      } catch (e) {
        const why = e instanceof LifecycleError ? e.message : (e as Error).message;
        flagConflict(code, `replay refused by the guards: ${why}`, row, {
          operation: 'update', syncId: peerRow?.sync_id ?? null, expected: before, proposed: after, attributes: attributesOf(peerRow),
        });
      }
    }
    mark.changeLog = incoming.length ? incoming[incoming.length - 1].id : mark.changeLog;

    // ── hard deletes ───────────────────────────────────────────────────────
    // A deleted entry leaves no change_log trail anywhere — that is the lifecycle
    // lock's intent — so deletion_event is its own stream with its own watermark.
    const deletionColumns = new Set((src.prepare('PRAGMA table_info(deletion_event)').all() as { name: string }[]).map((c) => c.name));
    const deletionHasOrigin = deletionColumns.has('origin');
    const deletions = (deletionHasOrigin
      ? src.prepare('SELECT * FROM deletion_event WHERE origin = ? AND id > ? ORDER BY id').all(peer, mark.deletionEvent)
      : src.prepare('SELECT * FROM deletion_event WHERE id > ? ORDER BY id').all(mark.deletionEvent)) as
      { id: number; code: string; sync_id: string | null; shape_hash: string | null; actor: string; reason: string }[];
    for (const d of deletions) {
      const local = findLocal(d.code);
      if (local) {
        const localDigest = syncShapeDigest(syncShape(local));
        if (!d.sync_id || !d.shape_hash || local.sync_id !== d.sync_id || localDigest !== d.shape_hash) {
          flagConflict(
            d.code,
            'deleted on the peer, but the local logical entry or state differs',
            { reason: d.reason, approved_by: d.actor },
            {
              operation: 'delete', syncId: d.sync_id ?? null, expected: null, proposed: null,
              expectedDigest: d.shape_hash ?? null,
            },
          );
        } else {
          try {
            applyLifecycle(db, { action: 'delete', code: d.code, confirm: d.code, reason: d.reason, approvedBy: d.actor, origin: peer });
            report.deletionsReplayed++;
          } catch (e) {
            flagConflict(d.code, `deleted on the peer, refused here: ${(e as Error).message}`, { reason: d.reason, approved_by: d.actor }, {
              operation: 'delete', syncId: d.sync_id, expected: null, proposed: null, expectedDigest: d.shape_hash,
            });
          }
        }
      }
      mark.deletionEvent = d.id;
    }

    // ── shared seed baseline + aggregates ──────────────────────────────────
    // The baseline is the usage both registries started from (the seed records
    // it). Once one seat has it, the other copies it through this same
    // read-only peer path. If neither has one, aggregate import stays closed:
    // summing two copies of the same seed history would count it twice.
    const srcHasBaseline = Boolean(src.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_meta'",
    ).get()) && Boolean(src.prepare("SELECT 1 FROM sync_meta WHERE key='shared_seed'").get());
    const localHasBaseline = Boolean(db.prepare("SELECT 1 FROM sync_meta WHERE key='shared_seed'").get());
    if (!localHasBaseline && srcHasBaseline) {
      db.prepare('DELETE FROM sync_usage_baseline').run();
      const insBaseUse = db.prepare('INSERT INTO sync_usage_baseline (code,count) VALUES (?,?)');
      for (const b of src.prepare('SELECT code,count FROM sync_usage_baseline ORDER BY code').all() as { code: string; count: number }[]) {
        insBaseUse.run(b.code, b.count);
      }
      db.prepare('DELETE FROM sync_corpus_baseline').run();
      const insBaseTerm = db.prepare('INSERT INTO sync_corpus_baseline (term,week,count) VALUES (?,?,?)');
      for (const b of src.prepare('SELECT term,week,count FROM sync_corpus_baseline ORDER BY term,week').all() as { term: string; week: string; count: number }[]) {
        insBaseTerm.run(b.term, b.week, b.count);
      }
      const meta = src.prepare("SELECT value FROM sync_meta WHERE key='shared_seed'").get() as { value: string };
      db.prepare("INSERT INTO sync_meta (key,value) VALUES ('shared_seed',?)").run(meta.value);
      report.baselineCopied = true;
    } else if (localHasBaseline && srcHasBaseline) {
      const localUsage = db.prepare('SELECT code,count FROM sync_usage_baseline ORDER BY code').all();
      const peerUsage = src.prepare('SELECT code,count FROM sync_usage_baseline ORDER BY code').all();
      const localCorpus = db.prepare('SELECT term,week,count FROM sync_corpus_baseline ORDER BY term,week').all();
      const peerCorpus = src.prepare('SELECT term,week,count FROM sync_corpus_baseline ORDER BY term,week').all();
      if (JSON.stringify(localUsage) !== JSON.stringify(peerUsage) || JSON.stringify(localCorpus) !== JSON.stringify(peerCorpus)) {
        throw new Error('shared-seed baseline differs between seats — sync refused before aggregate import');
      }
    }
    report.baselineReady = Boolean(db.prepare("SELECT 1 FROM sync_meta WHERE key='shared_seed'").get());

    // The peer's CURRENT totals, stored per seat and REPLACED on every run, so a
    // second sync changes nothing. Keyed by code and term — never by row id.
    if (report.baselineReady) {
      db.prepare('DELETE FROM peer_usage WHERE seat = ?').run(peer);
      const usage = src.prepare(
        'SELECT e.code AS code, u.source_tool AS source_tool, u.count AS count, u.last_used AS last_used FROM usage u JOIN entry e ON e.id = u.entry_id',
      ).all() as { code: string; source_tool: string; count: number; last_used: string | null }[];
      const insUsage = db.prepare('INSERT OR REPLACE INTO peer_usage (seat, code, source_tool, count, last_used) VALUES (?, ?, ?, ?, ?)');
      for (const u of usage) { insUsage.run(peer, u.code, u.source_tool, u.count, u.last_used); report.usageRows++; }

      // The peer's current snapshot, on the same basis this seat's own totals
      // use — not the sum over its runs, which grew with every identical re-run.
      db.prepare('DELETE FROM peer_corpus_term WHERE seat = ?').run(peer);
      const terms = src.prepare(corpusSnapshotSql()).all() as CorpusRow[];
      const insTerm = db.prepare('INSERT OR REPLACE INTO peer_corpus_term (seat, term, week, count) VALUES (?, ?, ?, ?)');
      for (const t of terms) { insTerm.run(peer, t.term, t.week, t.count); report.corpusRows++; }
    }

    // benchmark rows are facts with timestamps: they append, above a watermark.
    const bench = src.prepare('SELECT * FROM benchmark WHERE id > ? ORDER BY id').all(mark.benchmark) as
      { id: number; code: string; candidate_meaning: string; model: string; model_version: string | null; direction: string; result: string | null; flip_adversarial: number | null; class: string | null; tested_at: string }[];
    const insBench = db.prepare(
      `INSERT INTO benchmark (code, candidate_meaning, model, model_version, direction, result, flip_adversarial, class, tested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const b of bench) {
      const dup = db.prepare(
        'SELECT 1 FROM benchmark WHERE code = ? AND candidate_meaning = ? AND model = ? AND tested_at = ?',
      ).get(b.code, b.candidate_meaning, b.model, b.tested_at);
      if (!dup) { insBench.run(b.code, b.candidate_meaning, b.model, b.model_version, b.direction, b.result, b.flip_adversarial, b.class, b.tested_at); report.benchmarkAdded++; }
      mark.benchmark = b.id;
    }

    // open proposals carry over; UNIQUE(candidate_code, meaning) dedupes a re-run
    const peerCandidateColumns = new Set((src.prepare('PRAGMA table_info(candidate)').all() as { name: string }[]).map((c) => c.name));
    const cand = src.prepare(peerCandidateColumns.has('kind')
      ? "SELECT meaning, candidate_code, utility_score, component_scores, kind, payload FROM candidate WHERE status = 'proposed'"
      : "SELECT meaning, candidate_code, utility_score, component_scores, 'proposal' AS kind, NULL AS payload FROM candidate WHERE status = 'proposed'").all() as
      { meaning: string; candidate_code: string; utility_score: number | null; component_scores: string | null; kind: string; payload: string | null }[];
    const insCand = db.prepare(
      `INSERT OR IGNORE INTO candidate (meaning, candidate_code, utility_score, component_scores, status, kind, payload)
       VALUES (?, ?, ?, ?, 'proposed', ?, ?)`,
    );
    for (const c of cand) {
      if (insCand.run(c.meaning, c.candidate_code, c.utility_score, c.component_scores, c.kind, c.payload).changes) report.candidatesCarried++;
    }

    db.prepare(
      `INSERT INTO peer (seat, last_change_log_id, last_deletion_event_id, last_benchmark_id, synced_at, note)
       VALUES (@seat, @cl, @de, @bm, datetime('now','localtime'), @note)
       ON CONFLICT(seat) DO UPDATE SET
         last_change_log_id = @cl, last_deletion_event_id = @de, last_benchmark_id = @bm,
         synced_at = datetime('now','localtime'), note = @note`,
    ).run({
      seat: peer, cl: mark.changeLog, de: mark.deletionEvent, bm: mark.benchmark,
      note: `${report.replayed} replayed, ${report.conflicts} conflict(s)`
        + (report.baselineReady ? '' : ', aggregate baseline unavailable'),
    });
  });
  tx();

  report.watermark = mark;
  return report;
}

/** Peer state for `short stat` and the generated stat view. */
export function peerState(db: Db): { seat: string; last_change_log_id: number; synced_at: string | null; note: string | null }[] {
  return db.prepare('SELECT seat, last_change_log_id, synced_at, note FROM peer ORDER BY seat').all() as
    { seat: string; last_change_log_id: number; synced_at: string | null; note: string | null }[];
}
