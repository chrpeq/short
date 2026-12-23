// Shared fixture for the multi-format export tests.
//
// Deliberately built with raw SQL rather than through the API, for two reasons.
// First, the registry has no `candidate` entry — not in the seed and not in the
// live database — so the status axis the export contract spans cannot be
// reached any other way. Second, the export carries its own code and content
// defences precisely because rows CAN be written around the API, so the
// adversarial cases have to be inserted the way a real one would be.
//
// This module has no top-level side effects: it only exports constants and a
// builder taking a database handle, so executing it does nothing.

import type { Db } from '../core/sqlite.js';
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { LIVE_DB } from '../core/paths.js';
import { SCRATCH_MARKER, createScratchRoot, isCreatedRoot } from './scratch.js';

// Scratch roots live in scratch.ts, which imports nothing from core/, so a
// suite can create its root before it sets SHORT_DB and SHORT_STATE_DIR and
// before this module (which loads core/paths.js) is imported.
export { createScratchRoot, removeScratchRoot } from './scratch.js';

/** Machine-local references that must never survive portable mode. Each one is
 * a different shape the sanitiser has to catch. */
export const LEAK = {
  unixPath: '/var/lib/short/short.db',
  ctrlPath: '/srv/team/standards/naming.md',
  // The configured local hostname: every suite that builds this fixture sets
  // SHORT_LOCAL_HOSTNAMES to it before importing the core.
  host: 'devbox',
  url: 'https://example.com/private/endpoint',
  winPath: 'C:\\Users\\owner\\secret.txt',
  authority: '192.0.2.50:4780',
  scheme: 'ssh:box.local',
} as const;

/** Every leak sentinel, for sweeping an artifact. */
export const LEAK_VALUE: readonly string[] = Object.values(LEAK);

/** A closing script tag followed by a payload that sets a detectable global.
 * `alert()` is useless here: a headless browser silently discards a dialog
 * nobody listens for, so "no alert appeared" would pass trivially. A mutated
 * global is a positive, observable signal that execution happened. */
export const XSS_PAYLOAD = '</script><script>window.__xssExecuted=1</script>';

/** Values that a spreadsheet would evaluate as formulas unless guarded. */
export const FORMULA_VALUE: readonly string[] = [
  '=SUM(1,2)',
  '+1+1',
  '-2-3',
  '@SUM(A1)',
  ' =SUM(1,2)',            // leading space: readers trim before evaluating
  '\t=cmd|calc',           // leading tab, same reason
  '=HYPERLINK("http://x","y")',
];

/** A value already starting with an apostrophe is not a formula risk and is
 * emitted unguarded — a stated consequence of JSON being the exact format,
 * not a defect. */
export const APOSTROPHE_VALUE = "'already quoted";

/** Values exercising RFC-4180 quoting. */
export const QUOTED_VALUE: readonly string[] = [
  'has,comma', 'has"quote', 'has\nnewline', 'has\r\ncrlf', 'has "both", really',
];

export type FixtureCode = string;

/** Codes the fixture mints, with the status each carries. The export must
 * deliver every one of them in the three new formats. */
export const FIXTURE_STATUS: Record<FixtureCode, string> = {
  axa: 'active', axc: 'candidate', axr: 'reserved', axt: 'retired',
  'zz/leak': 'active', xss: 'active', big: 'active', sml: 'active',
  neg: 'active', zed: 'active', dta: 'active', csvq: 'active', csvr: 'active',
  csvg: 'active',
};

export const FIXTURE_CODE: readonly string[] = Object.keys(FIXTURE_STATUS);

/** Portable mode replaces a code failing the write-time grammar with this. */
export const INVALID_CODE_RENDER = '[invalid code]';

/** The exact code set each audience must deliver. They differ only in the one
 * code that cannot survive the grammar check. */
export const EXPECTED_LOCAL_CODE: readonly string[] = [...FIXTURE_CODE].sort();
export const EXPECTED_PORTABLE_CODE: readonly string[] =
  [...FIXTURE_CODE.map((c) => (c === 'zz/leak' ? INVALID_CODE_RENDER : c))].sort();

/** The exact code→status MAPPING each audience must deliver. Asserting the code
 * set and the status set separately is not enough: two entries with their
 * statuses swapped satisfy both and would ship a wrong registry. */
export const EXPECTED_LOCAL_STATUS: Readonly<Record<string, string>> = { ...FIXTURE_STATUS };
export const EXPECTED_PORTABLE_STATUS: Readonly<Record<string, string>> =
  Object.fromEntries(Object.entries(FIXTURE_STATUS)
    .map(([c, st]) => [c === 'zz/leak' ? INVALID_CODE_RENDER : c, st]));

type Row = {
  code: string; expansion: string; definition?: string | null; semantics?: string | null;
  type?: string; tier?: string; layer?: string; family?: string | null; scope?: string;
  status: string; standalone?: number; version?: number;
  created?: string; updated?: string;
  aliases?: { phrase: string; weight: number; source: string }[];
  usage?: { count: number; last_used: string | null; tool: string }[];
  benchmarkClass?: string | null;
};

const adversarial = (code: string, status: string, over: Partial<Row> = {}): Row => ({
  code,
  status,
  // Every string-bearing field of the contract carries a different leak shape,
  // so a renderer that forgets one field is caught by that field's own sentinel.
  expansion: `exp ${LEAK.unixPath} tail`,
  definition: `def ${LEAK.url} tail`,
  semantics: `sem ${LEAK.winPath} tail`,
  scope: `scope ${LEAK.host} tail`,
  aliases: [
    { phrase: `al-${code} ${LEAK.ctrlPath}`, weight: 1, source: `srcv ${LEAK.authority}` },
    { phrase: `al2-${code}`, weight: 0.5, source: 'registry' },
  ],
  usage: [{ count: 3, last_used: '2026-08-20', tool: 'cli' }],
  ...over,
});

const FIXTURE_ROW: Row[] = [
  // ── the four statuses, each adversarial in every string-bearing field ──────
  adversarial('axa', 'active', { type: 'expansion', tier: 'tail', layer: 'core', family: 'fam' }),
  adversarial('axc', 'candidate', { type: 'term', tier: 'standard', layer: 'domain', family: 'fam' }),
  adversarial('axr', 'reserved', { type: 'directive', tier: 'scarce', layer: 'personal' }),
  adversarial('axt', 'retired', { type: 'expansion', tier: 'premium', layer: 'native', standalone: 1 }),

  // A code that fails the write-time grammar, inserted around the API — proves
  // the export's own code defence rather than trusting the write path.
  { code: 'zz/leak', expansion: 'inserted around the grammar', status: 'active' },

  // Hostile markup, in fields the HTML renderer puts in a text node and in an
  // attribute (the search haystack) alike.
  { code: 'xss', expansion: `payload ${XSS_PAYLOAD}`, definition: `also ${XSS_PAYLOAD}`, status: 'active', type: 'term' },

  // Numeric sort boundaries. `usage.count` and `entry.version` are plain INTEGER
  // columns with no CHECK, so both large and negative values are representable.
  { code: 'big', expansion: 'large integers', status: 'active', version: 1000000000001,
    usage: [{ count: 1000000000000, last_used: '2026-08-30', tool: 'cli' }] },
  { code: 'sml', expansion: 'just below the boundary', status: 'active', version: 999999999999,
    usage: [{ count: 999999999999, last_used: '2026-08-29', tool: 'cli' }] },
  { code: 'neg', expansion: 'negative integers', status: 'active', version: -3,
    usage: [{ count: -5, last_used: '2026-08-28', tool: 'cli' }] },

  // Every nullable null, no aliases, no usage — the null-rendering path and the
  // usage_count-normalised-to-zero path.
  { code: 'zed', expansion: 'all nullables null', status: 'active' },

  // A timestamp written around the API carrying a path. This is why created_at
  // and updated_at are NOT exempted from the sanitiser.
  { code: 'dta', expansion: 'hostile timestamp', status: 'active',
    created: `${LEAK.unixPath}`, updated: '2026-08-31 22:15:00' },

  // CSV encoding and formula-guard material, all in one entry's alias list so a
  // single parse covers the quoting matrix.
  { code: 'csvq', expansion: QUOTED_VALUE[0], definition: QUOTED_VALUE[2], status: 'active', type: 'term',
    semantics: FORMULA_VALUE[0], scope: QUOTED_VALUE[1],
    aliases: [
      ...FORMULA_VALUE.map((v, i) => ({ phrase: `f${i}-${v}`, weight: 1, source: 'registry' })),
      { phrase: APOSTROPHE_VALUE, weight: 1, source: 'registry' },
    ] },
  // The remaining RFC-4180 shapes: a CRLF inside a field, and a value carrying
  // both a comma and an escaped quote.
  { code: 'csvr', expansion: QUOTED_VALUE[3], definition: QUOTED_VALUE[4], status: 'active', type: 'term' },

  // Formula-dangerous values that SURVIVE the sanitiser, so the guard can be
  // proven in portable mode too. Values containing `=` cannot serve: the
  // sanitiser truncates the whole field, so portable mode neutralises those
  // incidentally — and why local-full is the mode the
  // guard actually has to defend.
  { code: 'csvg', expansion: '-2-3', definition: '+1+1', semantics: '@SUM(A1)', status: 'active',
    type: 'term' },
];

/** The application's canonical registry — named explicitly so it is denied even
 * if some future path heuristic would have let it through. Resolved by
 * paths.ts for the platform the tests run on, so the guard always names the
 * registry that actually exists there. */
const CANONICAL_DB = LIVE_DB;

/** Refuses to touch anything this process did not create as scratch.
 *
 * Both builders below DELETE every registry row. `db.ts` captures DB_PATH at
 * MODULE LOAD time, so a test that imports it before setting SHORT_DB silently
 * gets the live registry — and the delete lands on real data. That has
 * happened: an earlier test destroyed a working registry this way, and it had
 * to be rebuilt from its generated views.
 *
 * Three versions of this guard were needed, and the first two were fail-open.
 * Accepting any path that LOOKED disposable (under `tmp`, or matching the test
 * naming pattern) wipes a real database that merely resembles a scratch one.
 * Accepting any directory a caller stamped is no better: the stamp can be put
 * on a directory that already holds data, which is precisely the bypass.
 * "Freshly empty" is closer but still lets an existing empty durable directory
 * be nominated.
 *
 * So authority is PROVENANCE, not description: the root must be one this
 * process created through `createScratchRoot()`, which the caller cannot
 * nominate. The marker file and the containment check remain as secondary
 * barriers, and both paths are compared after `realpath` so no symlink can
 * satisfy containment from outside. */
function assertScratchDatabase(db: Db, scratchRoot: string): void {
  const declared = resolve(scratchRoot);
  const refuse = (why: string): never => {
    throw new Error(
      `export fixture refused: ${why}. Database: ${db.name}; declared scratch root: ${declared}. `
      + 'Obtain the root from createScratchRoot() — it cannot be nominated — set SHORT_DB '
      + 'inside it BEFORE importing core/db.js (DB_PATH is captured at module load), and '
      + 'pass that same root here.',
    );
  };
  // Compare REAL paths on both sides. A symlink anywhere in either path would
  // otherwise let a database outside the root pass the containment test.
  let file: string, root: string;
  try { file = realpathSync(db.name); } catch { return refuse('the database path does not resolve'); }
  try { root = realpathSync(declared); } catch { return refuse('the declared scratch root does not resolve'); }

  if (file === realpathSyncSafe(CANONICAL_DB)) refuse('that is the live registry');

  // The load-bearing check: this process must have CREATED this root through
  // createScratchRoot(). An existing directory cannot qualify however empty it
  // is, and a marker copied into one does not help.
  if (!isCreatedRoot(root)) {
    refuse('that root was not created by createScratchRoot() in this process');
  }
  let marker;
  try { marker = lstatSync(join(root, SCRATCH_MARKER)); }
  catch { return refuse(`the declared scratch root carries no ${SCRATCH_MARKER} marker`); }
  if (!marker.isFile()) refuse(`the ${SCRATCH_MARKER} marker is not a regular file`);

  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) {
    refuse('the database is not inside the declared scratch root');
  }
}

/** realpath that tolerates a missing target, so the canonical-registry denial
 * still works on a machine where the app has never run. */
function realpathSyncSafe(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** Builds the fixture into an EMPTY database (schema applied, no seed). Returns
 * the codes minted, so a caller can assert the exact delivered set. */
export function buildExportFixture(db: Db, scratchRoot: string): readonly string[] {
  assertScratchDatabase(db, scratchRoot);
  db.exec(`DELETE FROM alias; DELETE FROM usage; DELETE FROM change_log;
           DELETE FROM benchmark; DELETE FROM entry; DELETE FROM family;`);

  db.prepare(`INSERT INTO family (root_code, grammar_note) VALUES (?, ?)`)
    .run('fam', `grammar ${LEAK.scheme} tail`);
  const famId = (db.prepare(`SELECT id FROM family WHERE root_code='fam'`).get() as { id: number }).id;

  const insEntry = db.prepare(
    `INSERT INTO entry (code, expansion, definition, semantics, type, tier, layer,
       family_id, scope, status, standalone_only, version, created_at, updated_at)
     VALUES (@code, @expansion, @definition, @semantics, @type, @tier, @layer,
       @family_id, @scope, @status, @standalone, @version, @created, @updated)`,
  );
  const insAlias = db.prepare(`INSERT INTO alias (entry_id, phrase, weight, source) VALUES (?, ?, ?, ?)`);
  const insUsage = db.prepare(`INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, ?, ?, ?)`);
  const insBench = db.prepare(
    `INSERT INTO benchmark (code, candidate_meaning, model, direction, class, tested_at)
     VALUES (?, 'fixture', 'test', 'both', ?, '2026-08-01 00:00:00')`);

  for (const r of FIXTURE_ROW) {
    insEntry.run({
      code: r.code,
      expansion: r.expansion,
      definition: r.definition ?? null,
      semantics: r.semantics ?? null,
      type: r.type ?? 'expansion',
      tier: r.tier ?? 'tail',
      layer: r.layer ?? 'core',
      family_id: r.family ? famId : null,
      scope: r.scope ?? 'global',
      status: r.status,
      standalone: r.standalone ?? 0,
      version: r.version ?? 1,
      created: r.created ?? '2026-08-01 09:00:00',
      updated: r.updated ?? '2026-08-02 10:30:00',
    });
    const id = (db.prepare(`SELECT id FROM entry WHERE code = ?`).get(r.code) as { id: number }).id;
    for (const a of r.aliases ?? []) insAlias.run(id, a.phrase, a.weight, a.source);
    for (const u of r.usage ?? []) insUsage.run(id, u.count, u.last_used, u.tool);
    if (r.benchmarkClass) insBench.run(r.code, r.benchmarkClass);
  }
  // One benchmarked code, so the class column has both a value and nulls.
  insBench.run('axa', 'B');
  return FIXTURE_CODE;
}

/** A synthetic registry of `n` entries, for the capacity envelope. Replaces the
 * fixture rows entirely. */
export function buildCapacityFixture(db: Db, n: number, scratchRoot: string): number {
  assertScratchDatabase(db, scratchRoot);
  db.exec(`DELETE FROM alias; DELETE FROM usage; DELETE FROM change_log;
           DELETE FROM benchmark; DELETE FROM entry; DELETE FROM family;`);
  const status = ['active', 'candidate', 'reserved', 'retired'];
  const insEntry = db.prepare(
    `INSERT INTO entry (code, expansion, definition, type, tier, layer, scope, status,
       standalone_only, version, created_at, updated_at)
     VALUES (?, ?, ?, 'expansion', 'tail', 'core', 'global', ?, 0, 1,
       '2026-08-01 09:00:00', '2026-08-02 10:30:00')`);
  const insAlias = db.prepare(`INSERT INTO alias (entry_id, phrase, weight, source) VALUES (?, ?, ?, 'registry')`);
  const insUsage = db.prepare(`INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, ?, '2026-08-20', 'cli')`);
  const run = db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const code = `cap${String(i).padStart(5, '0')}`;
      insEntry.run(code, `capacity expansion number ${i}`, `definition for entry ${i}`, status[i % 4]);
      const id = (db.prepare(`SELECT id FROM entry WHERE code = ?`).get(code) as { id: number }).id;
      insAlias.run(id, `capalias${i}`, 1);
      insUsage.run(id, i % 97);
    }
  });
  run();
  return n;
}
