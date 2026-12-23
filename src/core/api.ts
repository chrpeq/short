import { existsSync, readFileSync } from 'node:fs';
import type { Db } from './sqlite.js';
import {
  collisionGuard, createEntry, latestClass, latestClassFor, meaningCollisionGuard, meaningSignature, normalizedMeaningText,
  resolveText, resolveToken, validCode,
  type Conflict, type EntryRow, type MutationAuth,
} from './rule.js';
import { corpusSnapshotSql, EFFECTIVE_LAST_USED_SQL, EFFECTIVE_USAGE_SQL, latestClassByCode } from './read-model.js';
import { applyAcceptedSyncShape, applyLifecycle, listDeletionEvent, type LifecycleInput, type LifecycleResult } from './lifecycle.js';
import { availableActions, unavailableKind, PREMIUM_CAP } from './lifecycle-availability.js';
import { paths } from './paths.js';
import { SEAT } from './db.js';
import { peerState } from './sync.js';
import { syncShape, type SyncConflictPayload } from './sync-model.js';

// The six-op API (resolve, entry, search, usage, conflict, family), plus the
// registry/candidate/stat operations the UI and optimiser need. This module is
// the only business-logic surface; HTTP/MCP/CLI are thin transports over it.

export type ResolveResult =
  | { found: true; code: string; expansion: string; type: string; definition?: string | null; semantics?: string | null; standaloneOnly: boolean; derived?: boolean }
  | { found: false; code: string; guess?: { word: string; note: string } };

// The word list that keeps derivation guesses off ordinary English words
// (paths.ts: the system dictionary on POSIX, a copy in the state directory on
// Windows). An absent file is handled: an empty dictionary simply yields no
// guesses.
const DICT = paths.dict;
let dictCache: string[] | null = null;
function dictionary(): string[] {
  if (dictCache) return dictCache;
  dictCache = existsSync(DICT)
    ? readFileSync(DICT, 'utf8').split('\n').filter((w) => /^[a-z]{4,}$/.test(w))
    : [];
  return dictCache;
}
const dropVowel = (w: string) => w[0] + w.slice(1).replace(/[aeiou]/g, '');

// resolve is strictly read-only: public GET must not touch any mutable table.
// Derivation guesses (grammar rule 4) are returned to the caller only. Filing a
// proposal is a separate, explicit owner act (proposeCandidate, `short propose`);
// no lookup files one on the owner's behalf.
export function resolve(db: Db, code: string): ResolveResult {
  const row = resolveToken(db, code.trim(), true);
  if (row) {
    return {
      found: true, code: row.code, expansion: row.expansion, type: row.type,
      definition: row.definition, semantics: row.semantics, standaloneOnly: !!row.standalone_only,
    };
  }
  const c = code.trim().toLowerCase();
  if (c.length >= 3 && /^[a-z]+$/.test(c)) {
    // An ordinary word is its own "guess" (`review` → review); that is not a
    // derivation and must never be offered as one.
    const hit = dictionary().find((w) => w !== c && dropVowel(w) === c)
      ?? dictionary().find((w) => w !== c && w.startsWith(c) && w.length <= c.length + 3);
    if (hit) {
      return { found: false, code: c, guess: { word: hit, note: 'derivation guess (vowel-drop/truncation) — to propose it, run: short propose <code> <meaning>' } };
    }
  }
  return { found: false, code: code.trim() };
}

export type ProposalSource = 'owner-proposal' | 'derivation-guess';

/** File a proposal for the owner's decision. Refused, with nothing written,
 * when it would be noise: an invalid code, an empty meaning, a meaning that is
 * the code itself, or a code that is not free (already registered, an alias,
 * class X or a protocol token). A repeat of an open proposal is ignored by the
 * table's UNIQUE (code, meaning). */
export function proposeCandidate(
  db: Db, code: string, meaning: string, source: ProposalSource = 'derivation-guess',
): { logged: boolean; refused?: string } {
  const c = String(code ?? '').trim().toLowerCase();
  const m = String(meaning ?? '').trim();
  if (!validCode(c)) return { logged: false, refused: `invalid code "${c}"` };
  if (!meaningSignature(m)) return { logged: false, refused: 'meaning must contain at least one letter or number' };
  if (normalizedMeaningText(m) === normalizedMeaningText(c)) {
    return { logged: false, refused: `"${m}" is the code itself, not a meaning for it` };
  }
  const conflicts = collisionGuard(db, c);
  if (conflicts.length) {
    return { logged: false, refused: `${c} is not free — ${conflicts.map((x) => `${x.meaning} [${x.source}]`).join('; ')}` };
  }
  const r = db.prepare(
    `INSERT OR IGNORE INTO candidate (meaning, candidate_code, status, component_scores)
     VALUES (?, ?, 'proposed', json_object('source', ?))`
  ).run(m, c, source);
  return { logged: r.changes > 0 };
}

/** What a candidate row is, from metadata it already carries: a sync conflict
 * (`kind`), a scored optimiser proposal (`utility_score`), a raw derivation
 * guess or an owner proposal (`component_scores.source`). */
export type ProposalKind = 'sync conflict' | 'scored proposal' | 'raw guess' | 'owner proposal';

export function proposalKind(row: { kind: string; utility_score: number | null; component_scores: string | null }): ProposalKind {
  if (row.kind === 'sync_conflict') return 'sync conflict';
  if (row.utility_score !== null) return 'scored proposal';
  let source: unknown = null;
  try { source = (JSON.parse(row.component_scores ?? 'null') as { source?: unknown } | null)?.source; } catch { /* not JSON */ }
  return source === 'derivation-guess' ? 'raw guess' : 'owner proposal';
}

type CandidateRow = {
  id: number; meaning: string; candidate_code: string; utility_score: number | null; component_scores: string | null;
  status: string; decided_by: string | null; decided_at: string | null; created_at: string; kind: string; payload: string | null;
};

/** The candidate queue every surface shows: open rows first, each labelled. */
export function listCandidates(db: Db, limit = 200): (CandidateRow & { proposal_kind: ProposalKind })[] {
  const rows = db.prepare(
    `SELECT * FROM candidate ORDER BY status = 'proposed' DESC, utility_score DESC NULLS LAST, created_at DESC, id DESC LIMIT ?`,
  ).all(limit) as CandidateRow[];
  return rows.map((r) => ({ ...r, proposal_kind: proposalKind(r) }));
}

export function getEntry(db: Db, code: string) {
  const row = db.prepare(
    `SELECT e.* FROM entry e WHERE e.code = ? COLLATE NOCASE
     UNION ALL
     SELECT e.* FROM entry e JOIN alias a ON a.entry_id = e.id WHERE a.phrase = ? COLLATE NOCASE
     LIMIT 1`
  ).get(code, code) as EntryRow | undefined;
  if (!row) return null;
  const family = row.family_id
    ? db.prepare(`SELECT * FROM family WHERE id = ?`).get(row.family_id)
    : null;
  const aliases = db.prepare(`SELECT phrase, weight, source FROM alias WHERE entry_id = ?`).all(row.id);
  const usage = db.prepare(`SELECT count, last_used, source_tool FROM usage WHERE entry_id = ?`).all(row.id);
  const changeLog = db.prepare(`SELECT old, new, reason, approved_by, at FROM change_log WHERE entry_id = ? ORDER BY at DESC, id DESC LIMIT 20`).all(row.id);
  return { ...row, class: latestClass(db, row.code), family, aliases, usage, change_log: changeLog, lifecycle: entryLifecycle(db, row) };
}

/** Which lifecycle actions this entry can actually take, decided HERE — where
 * status, benchmark class, live premium capacity, and active meaning owners
 * are all known at once.
 *
 * Clients render straight from this. A client that assembled the same answer
 * from separate calls would be wrong for as long as any of them was still in
 * flight, and would offer a control the core then refuses. Detail is re-fetched
 * after every lifecycle action, so what the panel shows is never stale. */
export function lifecycleFor(db: Db, code: string) {
  const row = db.prepare(`SELECT * FROM entry WHERE code = ? COLLATE NOCASE`).get(code.trim()) as EntryRow | undefined;
  return row ? entryLifecycle(db, row) : null;
}

function entryLifecycle(db: Db, row: EntryRow) {
  const premiumStandaloneActive = (db.prepare(
    `SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1 AND id != ?`,
  ).get(row.id) as { n: number }).n;
  const meaningConflicts = row.status === 'retired'
    ? meaningCollisionGuard(db, row.expansion, row.family_id, row.id)
    : [];
  const state = {
    status: row.status, class: latestClass(db, row.code),
    tier: row.tier, standaloneOnly: row.standalone_only,
    meaningValid: Boolean(meaningSignature(row.expansion)),
    meaningBlocked: meaningConflicts.length > 0,
  };
  const capacity = { premiumStandaloneActive };
  return {
    available: availableActions(state, capacity),
    unavailable: unavailableKind(state, capacity),
    meaningConflicts,
    premiumStandaloneActive,
    premiumCap: PREMIUM_CAP,
  };
}

export function searchMeaning(db: Db, text: string): { code: string; expansion: string; score: number; via: string }[] {
  const q = text.trim();
  if (!q) return [];
  const out = new Map<string, { code: string; expansion: string; score: number; via: string }>();
  // Stage 1 — alias/code exact
  const exact = db.prepare(
    `SELECT e.code, e.expansion FROM entry e WHERE e.status='active' AND (e.code = ? COLLATE NOCASE OR e.expansion = ? COLLATE NOCASE)
     UNION
     SELECT e.code, e.expansion FROM entry e JOIN alias a ON a.entry_id = e.id WHERE e.status='active' AND a.phrase = ? COLLATE NOCASE`
  ).all(q, q, q) as { code: string; expansion: string }[];
  for (const r of exact) out.set(r.code, { ...r, score: 100, via: 'exact' });
  // Stage 2 — FTS over expansion/definition/semantics
  try {
    const fts = db.prepare(
      `SELECT e.code, e.expansion, bm25(entry_fts) AS rank FROM entry_fts
       JOIN entry e ON e.id = entry_fts.rowid
       WHERE entry_fts MATCH ? AND e.status='active' ORDER BY rank LIMIT 20`
    ).all(q.replace(/[^\w\s]/g, ' ').trim().split(/\s+/).map((t) => `"${t}"`).join(' OR ')) as { code: string; expansion: string; rank: number }[];
    for (const r of fts) if (!out.has(r.code)) out.set(r.code, { code: r.code, expansion: r.expansion, score: Math.max(1, 50 + r.rank), via: 'fts' });
  } catch { /* malformed FTS query — fall through to LIKE */ }
  // Stage 3 — substring fallback
  const like = db.prepare(
    `SELECT code, expansion FROM entry WHERE status='active' AND (expansion LIKE ? OR definition LIKE ? OR semantics LIKE ?) LIMIT 20`
  ).all(`%${q}%`, `%${q}%`, `%${q}%`) as { code: string; expansion: string }[];
  for (const r of like) if (!out.has(r.code)) out.set(r.code, { ...r, score: 10, via: 'substring' });
  return [...out.values()].sort((a, b) => b.score - a.score);
}

export function recordUsage(db: Db, code: string, sourceTool = 'unknown'): { ok: boolean } {
  const row = resolveToken(db, code, true);
  if (!row) return { ok: false };
  db.prepare(
    `INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, 1, date('now','localtime'), ?)
     ON CONFLICT (entry_id, source_tool) DO UPDATE SET count = count + 1, last_used = date('now','localtime')`
  ).run(row.id, sourceTool);
  return { ok: true };
}

export function listConflicts(db: Db, code: string): Conflict[] {
  return collisionGuard(db, code.trim());
}

export function getFamily(db: Db, root: string) {
  const fam = db.prepare(`SELECT * FROM family WHERE root_code = ? COLLATE NOCASE`).get(root) as { id: number; root_code: string; grammar_note: string } | undefined;
  if (!fam) return null;
  const members = db.prepare(`SELECT code, expansion, type, tier, status, standalone_only FROM entry WHERE family_id = ? ORDER BY code`).all(fam.id);
  return { root: fam.root_code, grammar_note: fam.grammar_note, members };
}

// ── Registry-level operations (UI / views / CLI) ─────────────────────────────

export function listRegistry(db: Db, status?: string) {
  const rows = db.prepare(
    `SELECT e.*, f.root_code AS family_root,
       -- Usage is the OWNER's usage, and the owner works on both seats. The local
       -- count alone would under-report a code by however much it is used on the
       -- other one, and the hot list is ranked by this number. peer_usage holds
       -- the other seat's current totals, keyed by code (sync.ts: entry ids
       -- are per-seat and mean nothing across a peer).
       -- One definition shared with the exports (read-model.ts).
       ${EFFECTIVE_USAGE_SQL} AS usage_count,
       ${EFFECTIVE_LAST_USED_SQL} AS usage_last_used,
       (SELECT GROUP_CONCAT(phrase, ', ') FROM alias a WHERE a.entry_id = e.id) AS alias_list
     FROM entry e LEFT JOIN family f ON f.id = e.family_id
     ${status ? 'WHERE e.status = @status' : ''}
     ORDER BY e.status, LENGTH(e.code), e.code`
  ).all(status ? { status } : {}) as (EntryRow & {
    family_root: string | null; usage_count: number | null; usage_last_used: string | null; alias_list: string | null;
  })[];
  // One class read for the whole set instead of one per entry (measured: the
  // per-entry reads were 60 of 73 ms at 2,000 entries); same ordering and
  // result as latestClass.
  const cls = latestClassByCode(db);
  return rows.map((r) => ({ ...r, class: cls.get(r.code.toLowerCase()) ?? null }));
}

export function addEntry(db: Db, input: Parameters<typeof createEntry>[1], auth: MutationAuth): EntryRow {
  return createEntry(db, input, auth);
}

// Every mutation of an EXISTING entry — edit, retire, restore, hard delete —
// goes through the one lifecycle contract. There is deliberately no second,
// looser patch path: a status change that skipped the confirmation/transition
// guard would make the model unauthoritative.
export function lifecycle(db: Db, input: LifecycleInput): LifecycleResult {
  return applyLifecycle(db, input);
}

export function deletionLog(db: Db, limit?: number) {
  return listDeletionEvent(db, limit);
}

export function decideCandidate(db: Db, id: number, decision: 'ratified' | 'rejected', decidedBy: string) {
  const cand = db.prepare(`SELECT * FROM candidate WHERE id = ?`).get(id) as
    { id: number; meaning: string; candidate_code: string; status: string; kind: string; payload: string | null } | undefined;
  if (!cand) throw new Error(`no candidate ${id}`);
  if (cand.status !== 'proposed') throw new Error(`candidate ${id} already ${cand.status}`);
  if (cand.kind === 'sync_conflict') {
    const payload = JSON.parse(cand.payload ?? 'null') as SyncConflictPayload | null;
    if (!payload || payload.version !== 1 || payload.code !== cand.candidate_code) {
      throw new Error(`sync candidate ${id} has an invalid payload`);
    }
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM entry WHERE code = ?`).get(payload.code) as EntryRow | undefined;
      let result: EntryRow | LifecycleResult | null = current ?? null;
      const reason = `sync conflict candidate ${id}: ${decision === 'ratified' ? 'accept peer' : 'keep local'}`;

      if (decision === 'ratified') {
        if (payload.operation === 'delete') {
          if (current) {
            result = applyLifecycle(db, {
              action: 'delete', code: current.code, confirm: current.code,
              reason, approvedBy: decidedBy, origin: payload.peer,
            });
          }
        } else {
          if (!payload.proposed || !payload.syncId || !payload.attributes) {
            throw new Error(`sync candidate ${id} cannot accept peer: proposed entry data is incomplete`);
          }
          if (!current) {
            result = createEntry(db, {
              code: payload.code, expansion: payload.proposed.expansion,
              definition: payload.proposed.definition ?? undefined,
              semantics: payload.proposed.semantics ?? undefined,
              status: payload.proposed.status, syncId: payload.syncId,
              type: payload.attributes.type, tier: payload.attributes.tier,
              layer: payload.attributes.layer, scope: payload.attributes.scope,
              standaloneOnly: payload.attributes.standaloneOnly,
            }, { reason, approvedBy: decidedBy, origin: payload.peer });
          } else {
            result = applyAcceptedSyncShape(db, current, payload.proposed, payload.syncId, {
              reason, approvedBy: decidedBy, origin: payload.peer,
            });
          }
        }
      } else {
        if (!current) throw new Error(`sync candidate ${id} cannot keep local: ${payload.code} is absent`);
        if (payload.operation === 'delete') {
          db.prepare(
            `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin)
             VALUES (?, NULL, ?, ?, ?, ?)`,
          ).run(
            current.id,
            `${current.code} = ${current.expansion} (${current.type}, ${current.status})`,
            reason, decidedBy, SEAT,
          );
        } else {
          db.prepare(
            `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin)
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            current.id,
            JSON.stringify(payload.proposed ?? payload.expected ?? syncShape(current)),
            JSON.stringify(syncShape(current)), reason, decidedBy, SEAT,
          );
        }
      }

      db.prepare(`UPDATE candidate SET status = ?, decided_by = ?, decided_at = datetime('now','localtime') WHERE id = ?`)
        .run(decision, decidedBy, id);
      return result;
    });
    return tx();
  }
  // Admission rule: ratification requires CURRENT benchmark evidence for this
  // exact (code, meaning) pair — evidence for the same code under a different
  // meaning does not qualify — and any current class X blocks outright.
  if (decision === 'ratified') {
    const pairCls = latestClassFor(db, cand.candidate_code, cand.meaning);
    if (!pairCls) throw new Error(`ratification requires benchmark evidence for ${cand.candidate_code} = "${cand.meaning}" — run \`short benchmark ${cand.candidate_code}\` first`);
    if (pairCls === 'X' || latestClass(db, cand.candidate_code) === 'X') {
      throw new Error(`candidate code ${cand.candidate_code} is benchmark class X (poisoned) — cannot ratify`);
    }
  }
  // Atomic: the status change and the registry entry stand or fall together —
  // a collision rejection must leave the candidate 'proposed'.
  const tx = db.transaction(() => {
    db.prepare(`UPDATE candidate SET status = ?, decided_by = ?, decided_at = datetime('now','localtime') WHERE id = ?`)
      .run(decision, decidedBy, id);
    if (decision === 'ratified') {
      return createEntry(db, { code: cand.candidate_code, expansion: cand.meaning, type: 'expansion' }, {
        reason: `candidate ${id} ratified`, approvedBy: decidedBy,
      });
    }
    return null;
  });
  return tx();
}

export function stat(db: Db) {
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  // Both seats' usage counts, for the same reason listRegistry sums them: the
  // saving is the owner's, and the owner types on both.
  // Same effective usage the registry and exports show (read-model.ts).
  const keystrokes = one(
    `SELECT COALESCE(SUM((LENGTH(e.expansion) - LENGTH(e.code)) * ${EFFECTIVE_USAGE_SQL}), 0) AS n
     FROM entry e WHERE e.status = 'active'`,
  );
  const usageBaseline = one(`SELECT COALESCE(SUM(count),0) AS n FROM sync_usage_baseline`);
  const corpusBaseline = one(`SELECT COALESCE(SUM(count),0) AS n FROM sync_corpus_baseline`);
  // The current snapshot, not the sum over every run: an identical
  // re-run replaces its weeks instead of adding them again.
  const corpusLocal = one(`SELECT COALESCE(SUM(count),0) AS n FROM (${corpusSnapshotSql()})`);
  const peerUsageDelta = one(
    `SELECT COALESCE(SUM(MAX(0,p.count-COALESCE(b.count,0))),0) AS n
       FROM (SELECT code,SUM(count) count FROM peer_usage GROUP BY code) p
       LEFT JOIN sync_usage_baseline b ON b.code=p.code`,
  );
  const peerCorpusDelta = one(
    `SELECT COALESCE(SUM(MAX(0,p.count-COALESCE(b.count,0))),0) AS n
       FROM peer_corpus_term p
       LEFT JOIN sync_corpus_baseline b ON b.term=p.term AND b.week=p.week`,
  );
  return {
    entry: {
      active: one(`SELECT COUNT(*) AS n FROM entry WHERE status='active'`),
      reserved: one(`SELECT COUNT(*) AS n FROM entry WHERE status='reserved'`),
      retired: one(`SELECT COUNT(*) AS n FROM entry WHERE status='retired'`),
      candidate: one(`SELECT COUNT(*) AS n FROM entry WHERE status='candidate'`),
    },
    premiumUsed: one(`SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`),
    premiumCap: PREMIUM_CAP,
    alias: one(`SELECT COUNT(*) AS n FROM alias`),
    family: one(`SELECT COUNT(*) AS n FROM family`),
    candidateOpen: one(`SELECT COUNT(*) AS n FROM candidate WHERE status='proposed'`),
    usageTotal: one(`SELECT COALESCE(SUM(count),0) AS n FROM usage`) + peerUsageDelta,
    usageLocal: one(`SELECT COALESCE(SUM(count),0) AS n FROM usage`),
    usageBaseline,
    corpusBaseline,
    corpusLocal,
    corpusTotal: corpusLocal + peerCorpusDelta,
    baselineReady: Boolean(db.prepare(`SELECT 1 FROM sync_meta WHERE key='shared_seed'`).get()),
    keystrokesSaved: keystrokes,
    changeLogRows: one(`SELECT COUNT(*) AS n FROM change_log`),
    deletionEvent: one(`SELECT COUNT(*) AS n FROM deletion_event`),
    seat: SEAT,
    peer: peerState(db),
  };
}

export { resolveText };
export { authoringAdvisory } from './advisory.js';
