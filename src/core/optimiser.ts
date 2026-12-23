// Optimiser — the proposal rule: a term earns a code proposal at
// F >= 3/week sustained over 4 consecutive weeks. Proposals land as candidate
// rows (status=proposed) and are NEVER auto-applied — the owner decides.

import type { Db } from './sqlite.js';
import { collisionGuard, latestClass } from './rule.js';
import { corpusSnapshot } from './read-model.js';

const F_THRESHOLD = 3;      // uses/week
const WEEKS_REQUIRED = 4;   // consecutive weeks at or above threshold
const MIN_UTILITY = 25;     // proposal floor — below this, savings don't justify a new code
const MAX_PROPOSAL_PER_RUN = 25;   // owner reviews the queue; don't flood it

const R_INTERP: Record<string, number> = { A: 1.0, B: 0.9, C: 0.6, D: 0.3, X: 0 };

// English function/filler words are never command intents — a code for "should"
// or "whether" saves keystrokes but carries no instruction value. Content nouns
// and verbs pass through.
const STOPWORD = new Set([
  'should', 'whether', 'without', 'through', 'unless', 'another', 'anything',
  'already', 'actually', 'exactly', 'including', 'include', 'entirely',
  'genuinely', 'explicitly', 'concisely', 'currently', 'especially', 'because',
  'against', 'between', 'before', 'after', 'around', 'inside', 'outside',
  'something', 'everything', 'nothing', 'someone', 'everyone', 'anyone',
  'however', 'therefore', 'instead', 'though', 'although', 'really', 'rather',
  'needed', 'wanted', 'getting', 'having', 'making', 'taking', 'coming',
  'existing', 'missing', 'related', 'relevant', 'required', 'possible',
]);

const dropVowel = (w: string) => w[0] + w.slice(1).replace(/[aeiou]/g, '');

/** Absolute week index for an ISO week key (yyyy-Www), so calendar adjacency is
 * checkable across year boundaries (2025-W52 → 2026-W01 differ by exactly 1). */
export function isoWeekIndex(key: string): number | null {
  const m = /^(\d{4})-W(\d{2})$/.exec(key);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  // ISO week 1 always contains 4 January; its Monday anchors the year.
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Day = new Date(jan4).getUTCDay() || 7;
  const week1Monday = jan4 - (jan4Day - 1) * 86400000;
  return Math.round((week1Monday + (week - 1) * 7 * 86400000) / (7 * 86400000));
}

/** True when the given ISO week keys contain a run of `n` CONSECUTIVE calendar
 * weeks ending at the most recent key. */
export function hasConsecutiveRecentWeeks(keys: string[], n: number): boolean {
  const idx = keys.map(isoWeekIndex).filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (idx.length < n) return false;
  const tail = idx.slice(-n);
  return tail.every((v, i) => i === 0 || v === tail[i - 1] + 1);
}

function proposeCode(db: Db, term: string): string | null {
  // Derivation rule: vowel-drop first, then truncation to three, then four
  // characters — the shortest form a reader is likely to recognise comes first.
  const attempts = [dropVowel(term), term.slice(0, 3), term.slice(0, 4)];
  for (const code of attempts) {
    if (code.length < 2 || code === term) continue;
    if (collisionGuard(db, code).length === 0) return code;
  }
  return null;
}

export function runOptimiser(db: Db): { proposed: { term: string; code: string; utility: number }[]; examined: number } {
  // Terms already covered by the registry (as code, expansion word, or alias) are skipped.
  const covered = new Set<string>();
  for (const r of db.prepare(`SELECT code, expansion FROM entry`).all() as { code: string; expansion: string }[]) {
    covered.add(r.code.toLowerCase());
    for (const w of r.expansion.toLowerCase().split(/\W+/)) covered.add(w);
  }
  for (const a of db.prepare(`SELECT phrase FROM alias`).all() as { phrase: string }[]) covered.add(a.phrase.toLowerCase());

  // The current corpus snapshot (read-model.ts) — the same weekly frequencies
  // the statistics report; most recent WEEKS_REQUIRED weeks per term.
  const rows = corpusSnapshot(db).filter((r) => r.week !== 'unknown');
  if (!rows.length) return { proposed: [], examined: 0 };

  const byTerm = new Map<string, { week: string; count: number }[]>();
  for (const r of rows) {
    if (r.term.length < 6) continue;               // short words don't earn codes (savings below threshold)
    if (covered.has(r.term)) continue;
    if (STOPWORD.has(r.term)) continue;
    if (!/^[a-z][a-z-]+$/.test(r.term)) continue;
    (byTerm.get(r.term) ?? byTerm.set(r.term, []).get(r.term)!).push({ week: r.week, count: r.count });
  }

  const qualifying: { term: string; code: string; utility: number; components: string }[] = [];

  for (const [term, weeks] of byTerm) {
    // Sustained rule: the most recent WEEKS_REQUIRED weeks must be CONSECUTIVE
    // calendar weeks (no gaps, year boundaries handled) and all >= threshold.
    const qualifyingWeeks = weeks.filter((w) => w.count >= F_THRESHOLD).map((w) => w.week);
    if (!hasConsecutiveRecentWeeks(qualifyingWeeks, WEEKS_REQUIRED)) continue;
    const recent = weeks.sort((a, b) => a.week.localeCompare(b.week)).filter((w) => w.count >= F_THRESHOLD).slice(-WEEKS_REQUIRED);

    const code = proposeCode(db, term);
    if (!code) continue;
    const F = recent.reduce((s, w) => s + w.count, 0) / recent.length;
    const sKeys = term.length - code.length;
    const sRecall = 1;                               // derived by standard rule
    const cls = latestClass(db, code) ?? 'D';        // unbenchmarked new code: teachable
    const r = R_INTERP[cls] ?? 0.3;
    const utility = F * (sKeys + sRecall) * r;       // no family/collision terms: guard already passed
    if (utility < MIN_UTILITY) continue;
    qualifying.push({
      term, code, utility,
      components: JSON.stringify({ F, S_keys: sKeys, S_recall: sRecall, R_interp: r, class: cls, rule: 'F>=3/wk x 4wk' }),
    });
  }

  // Top-N by utility per run — the rest requalify next run if they hold up.
  qualifying.sort((a, b) => b.utility - a.utility);
  const kept = qualifying.slice(0, MAX_PROPOSAL_PER_RUN);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO candidate (meaning, candidate_code, utility_score, component_scores, status)
     VALUES (?, ?, ?, ?, 'proposed')`
  );
  for (const k of kept) insert.run(k.term, k.code, k.utility, k.components);
  return { proposed: kept.map(({ term, code, utility }) => ({ term, code, utility })), examined: byTerm.size };
}
