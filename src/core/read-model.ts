// Shared read-model fragments — one definition of each derived figure, so the
// registry, exports, views, statistics, optimiser and peer capture cannot
// disagree about the same number.

import type { Db } from './sqlite.js';

/** Effective usage of entry `e`: this seat's count plus the peer's count
 * above the shared seed baseline, so seed history present in both databases
 * is counted once. `e` must be the entry alias in the enclosing query. */
export const EFFECTIVE_USAGE_SQL = `(COALESCE((SELECT SUM(count) FROM usage u WHERE u.entry_id = e.id), 0)
  + MAX(0,
    COALESCE((SELECT SUM(count) FROM peer_usage p WHERE p.code = e.code), 0)
    - COALESCE((SELECT count FROM sync_usage_baseline b WHERE b.code = e.code), 0)
  ))`;

/** Latest use on either seat. The aggregate MAX skips NULLs, which scalar
 * max(a, b) would not. */
export const EFFECTIVE_LAST_USED_SQL = `(SELECT MAX(d) FROM (
    SELECT last_used AS d FROM usage u WHERE u.entry_id = e.id
    UNION ALL SELECT last_used FROM peer_usage p WHERE p.code = e.code))`;

/** Latest aggregate benchmark class for every code in one read. Same ordering
 * as rule.latestClass (tested_at DESC, then id DESC) and the same ASCII case
 * folding as its COLLATE NOCASE match. Keyed by lower-cased code. */
export function latestClassByCode(db: Db): Map<string, string> {
  const rows = db.prepare(
    `SELECT k, class FROM (
       SELECT lower(code) AS k, class,
              ROW_NUMBER() OVER (PARTITION BY lower(code) ORDER BY tested_at DESC, id DESC) AS rn
         FROM benchmark WHERE class IS NOT NULL)
     WHERE rn = 1`,
  ).all() as { k: string; class: string }[];
  return new Map(rows.map((r) => [r.k, r.class]));
}

/** The current corpus snapshot: for each ISO week, ONE run is authoritative —
 * the run that observed that week most fully (largest total for the week; ties
 * go to the latest run). Repeat runs therefore replace rather than add. A
 * later run that sees a week only partly, because one transcript source was
 * pruned while another still covers it, cannot shrink the week, and a week no
 * run sees any more keeps its fullest observation. Rows of every run stay
 * stored. Written without a CTE so it can sit inside FROM (...) in any caller. */
export function corpusSnapshotSql(): string {
  return `SELECT t.term, t.week, t.count FROM corpus_term t
    JOIN (SELECT week, run_id FROM (
            SELECT week, run_id,
                   ROW_NUMBER() OVER (PARTITION BY week ORDER BY SUM(count) DESC, run_id DESC) AS rn
              FROM corpus_term GROUP BY week, run_id)
          WHERE rn = 1) c
      ON c.week = t.week AND c.run_id = t.run_id`;
}

export type CorpusRow = { term: string; week: string; count: number };

export function corpusSnapshot(db: Db): CorpusRow[] {
  return db.prepare(`${corpusSnapshotSql()} ORDER BY t.term, t.week`).all() as CorpusRow[];
}
