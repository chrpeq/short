// Multi-format registry export — structural, safety, and capacity regression.
//
// Runs against its own throwaway DB and port; never touches the live registry.
//
// Browser-only proofs — offline self-containment, exact control result sets,
// non-execution of hostile markup, and interaction at 2,000 entries — live in
// ui/test/export-html.test.ts, where a real DOM and a real parser exist. Static
// inspection cannot stand in for any of them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';

// The scratch root comes from the scratch helper, which creates it atomically —
// it cannot be nominated. The helper imports no core module, so every SHORT_*
// location below is set before core/paths.js and core/db.js resolve theirs at
// module load.
const { createScratchRoot, removeScratchRoot } = await import('../fixture/scratch.js');
const scratch = createScratchRoot('short-export-');
process.env.SHORT_DB = join(scratch, 'export.db');
// A state directory INSIDE scratch but not the scratch root itself: the fixture
// guard test below must see the "live" registry directory as somewhere the
// helper never created.
process.env.SHORT_STATE_DIR = join(scratch, 'state');
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_PORT = '47998';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');
process.env.SHORT_URL = 'http://127.0.0.1:47998';

const { openDb, closeDb } = await import('../core/db.js');
const ex = await import('../core/export.js');
const { exportRegistry } = await import('../core/view.js');
const { startServer } = await import('../core/server.js');
const fx = await import('../fixture/export-fixture.js');

let db: ReturnType<typeof openDb>;
let server: ReturnType<typeof startServer>;
const API = `http://127.0.0.1:${process.env.SHORT_PORT}/api/export`;

before(() => {
  db = openDb();
  fx.buildExportFixture(db, scratch);
  server = startServer();
});

after(() => {
  server.close();
  closeDb();
  removeScratchRoot(scratch, 'export evidence');
});

// ── helpers ──────────────────────────────────────────────────────────────────

const AUDIENCE = ['local-full', 'portable'] as const;
const NEW_FORMAT = ['csv', 'html', 'json'] as const;

const body = (format: string, portable: boolean, now?: Date): string =>
  ex.generateExport(db, { format: format as never, portable, now }).body;

/** The real local reference the fixture plants, used as the local-full sentinel. */
const LEAKY = fx.LEAK.unixPath;

/** Parse a CSV artifact with a real RFC-4180 parser, starting at line 1.
 * Default options are deliberate: an inconsistent field count throws rather
 * than being relaxed away, which is itself part of the CSV proof. */
const parseCsv = (text: string): string[][] => parse(text) as string[][];

const csvRecords = (text: string) => {
  const rows = parseCsv(text);
  return { header: rows[0], data: rows.slice(1) };
};

const jsonOf = (portable: boolean) => JSON.parse(body('json', portable)) as {
  schema_version: number; generated: string; audience: string;
  local_only: boolean; entry_count: number; entries: Record<string, unknown>[];
};

/** The CSV column index of a contract field. */
const col = (field: string): number => ex.EXPORT_FIELD.indexOf(field as never);

const unescape = (v: string): string => v
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** Parse the HTML artifact's ROWS into a code→status map. Structural, not a
 * substring search: each row's own `data-status` attribute is read against the
 * code in that same row's first cell, so a status attached to the wrong entry
 * cannot pass. (The header row is `<tr>` with no attributes and is not matched
 * by the `<tr ` split.) */
function htmlStatusMap(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const chunk of html.split('<tr ').slice(1)) {
    const status = /^[^>]*\sdata-status="([^"]*)"/.exec(chunk)?.[1];
    const code = /<td[^>]*>([^<]*)</.exec(chunk)?.[1];
    if (status !== undefined && code !== undefined) out[unescape(code)] = unescape(status);
  }
  return out;
}

const csvStatusMap = (text: string): Record<string, string> =>
  Object.fromEntries(csvRecords(text).data.map((r) => [r[col('code')], r[col('status')]]));

const jsonStatusMap = (j: { entries: Record<string, unknown>[] }): Record<string, string> =>
  Object.fromEntries(j.entries.map((e) => [e.code as string, e.status as string]));

// ═══ markdown is unchanged ══════════════════════════════════════════════

test('markdown dispatch delegates to the untouched generator, byte for byte', () => {
  // The strongest available statement of "unchanged": the dispatch returns
  // exactly what the pre-existing generator returns, so no wrapper, filter, or
  // audience step can have been inserted into the markdown path.
  assert.equal(body('md', false), exportRegistry(db));
  assert.equal(body('md', true), exportRegistry(db),
    'markdown ignores the audience axis — --portable is a no-op, not a variant');

  const doc = body('md', false);
  assert.match(doc, /^# Shorthand Codebook — portable export\n/, 'preamble heading unchanged');
  assert.match(doc, /## Instructions for the assistant/);
  assert.match(doc, /\| Code \| Expansion \| Notes \|/, 'three-column active table unchanged');
  assert.match(doc, /## Retired codes — no longer shorthand/, 'retired table unchanged');
  // markdown carries active + retired only, never candidate or reserved.
  assert.ok(!doc.includes('| axc |'), 'candidate codes stay out of the markdown export');
  assert.ok(!doc.includes('| axr |'), 'reserved codes stay out of the markdown export');
});

test('markdown keeps its legacy UTC filename at a UTC/local date boundary', () => {
  // A live-clock test proves nothing: for most of the day the UTC and local
  // dates agree and any basis passes. This instant is 19:06 UTC on the 31st and
  // 05:06 local on the 1st, so the two bases give different names.
  const boundary = new Date('2026-08-31T19:06:21Z');
  const legacy = `short-registry-${boundary.toISOString().slice(2, 10).replace(/-/g, '')}.md`;
  assert.equal(legacy, 'short-registry-260831.md', 'the boundary instant really does differ');

  const md = ex.generateExport(db, { format: 'md', now: boundary });
  assert.equal(md.filename, legacy, 'markdown filename is byte-for-byte the pre-change name');
  assert.equal(md.contentType, 'text/markdown; charset=utf-8');

  for (const f of NEW_FORMAT) {
    const r = ex.generateExport(db, { format: f, now: boundary });
    assert.equal(r.filename, `short-registry-260901.${f}`,
      `${f} uses the local basis, matching the date half of its own in-band stamp`);
    const p = ex.generateExport(db, { format: f, portable: true, now: boundary });
    assert.equal(p.filename, `short-registry-260901-portable.${f}`);
  }
});

// ═══ CSV ═══════════════════════════════════════════════════════════

test('formula guard matrix, including whitespace leads and apostrophe values', () => {
  for (const v of fx.FORMULA_VALUE) {
    assert.ok(ex.csvNeedsGuard(v), `guard triggers on ${JSON.stringify(v)}`);
    const cell = ex.csvCell(v);
    assert.ok(cell.startsWith('"\''), `${JSON.stringify(v)} is apostrophe-prefixed AND quoted`);
    // Exactly one apostrophe is added — the parsed cell must not gain two.
    const parsed = parseCsv(`${cell}\r\n`)[0][0];
    assert.equal(parsed, `'${v}`, `${JSON.stringify(v)} parses back with exactly one guard apostrophe`);
  }
  // An apostrophe-leading value is not a formula risk and stays unguarded.
  assert.ok(!ex.csvNeedsGuard(fx.APOSTROPHE_VALUE));
  assert.equal(parseCsv(`${ex.csvCell(fx.APOSTROPHE_VALUE)}\r\n`)[0][0], fx.APOSTROPHE_VALUE,
    'an authored leading apostrophe survives unchanged, with none added');
  // Ordinary values are untouched.
  for (const v of ['plain', '1', 'a=b', 'x-y']) assert.ok(!ex.csvNeedsGuard(v), `${v} needs no guard`);
  assert.ok(!ex.csvNeedsGuard(''), 'an empty value has no first character to guard');
});

test('the guard applies in BOTH audiences', () => {
  // A value containing `=` cannot prove this: the sanitiser truncates the whole
  // field in portable mode, so the guard is never reached. as documented,
  // and names local-full as the mode the guard genuinely defends. The honest
  // proof uses dangerous leads that SURVIVE sanitisation — `-`, `+`, `@`.
  for (const portable of [false, true]) {
    const mode = portable ? 'portable' : 'local-full';
    const { data } = csvRecords(body('csv', portable));
    const row = data.find((r) => r[col('code')] === 'csvg');
    assert.ok(row, 'the surviving-formula entry is present');
    assert.equal(row![col('expansion')], "'-2-3", `a leading - is guarded in ${mode}`);
    assert.equal(row![col('definition')], "'+1+1", `a leading + is guarded in ${mode}`);
    assert.equal(row![col('semantics')], "'@SUM(A1)", `a leading @ is guarded in ${mode}`);
  }
  // And the `=` case is genuinely neutralised rather than silently emitted.
  const portableRow = csvRecords(body('csv', true)).data.find((r) => r[col('code')] === 'csvq')!;
  assert.equal(portableRow[col('semantics')], '[local path]',
    'portable mode truncates an =-bearing value before the guard is needed');
  const localRow = csvRecords(body('csv', false)).data.find((r) => r[col('code')] === 'csvq')!;
  assert.ok(localRow[col('semantics')].startsWith("'="), 'local-full guards it instead');
});

test('CSV is RFC-4180 from line 1: 22 columns, one row per entry, exact round-trip', () => {
  const text = body('csv', false);
  assert.ok(!text.startsWith('#'), 'no preamble of any kind — the header IS line 1');

  const rows = parseCsv(text);
  const header = rows[0];
  assert.equal(header.length, 22, '19 record fields plus three export_* columns');
  assert.deepEqual(header, [...ex.EXPORT_FIELD, ...ex.EXPORT_META_FIELD]);

  const data = rows.slice(1);
  assert.equal(data.length, fx.FIXTURE_CODE.length, 'exactly one row per entry, no empty trailing record');
  for (const r of data) assert.equal(r.length, 22, 'every row has the full field count');

  // Round-trip of every RFC-4180 shape, exactly, through a real parser.
  const q = data.find((r) => r[col('code')] === 'csvq')!;
  assert.equal(q[col('expansion')], 'has,comma');
  assert.equal(q[col('definition')], 'has\nnewline');
  assert.equal(q[col('scope')], 'has"quote');
  const r2 = data.find((r) => r[col('code')] === 'csvr')!;
  assert.equal(r2[col('expansion')], 'has\r\ncrlf');
  assert.equal(r2[col('definition')], 'has "both", really');

  // Null renders empty, never the literal word; booleans render true/false.
  const zed = data.find((r) => r[col('code')] === 'zed')!;
  for (const f of ['definition', 'semantics', 'family_root', 'family_grammar_note', 'usage_last_used', 'class']) {
    assert.equal(zed[col(f)], '', `${f} renders as an empty field, not "null"`);
  }
  assert.equal(zed[col('usage_count')], '0', 'usage_count normalises NULL to 0');
  assert.equal(zed[col('aliases')], '', 'an empty alias list renders empty');
  assert.equal(data.find((r) => r[col('code')] === 'axt')![col('standalone_only')], 'true');
  assert.equal(zed[col('standalone_only')], 'false');
});

test('the exact code→status MAPPING is delivered by every new format, both audiences', () => {
  // The point: the reserved and candidate sets are exactly the ones that are
  // invisible today, and `candidate` exists in no seed and no live row, so only
  // a purpose-built fixture can prove it.
  //
  // The assertion is on the MAPPING, not on the code set plus the status set.
  // Two entries with their statuses swapped satisfy both of those separately
  // while shipping a wrong registry, so they are checked together per row.
  const statuses = new Set(Object.values(fx.FIXTURE_STATUS));
  assert.deepEqual([...statuses].sort(), ['active', 'candidate', 'reserved', 'retired']);

  for (const portable of [false, true]) {
    const mode = portable ? 'portable' : 'local-full';
    const expected = portable ? fx.EXPECTED_PORTABLE_STATUS : fx.EXPECTED_LOCAL_STATUS;
    assert.equal(Object.keys(expected).length, fx.FIXTURE_CODE.length);

    assert.deepEqual(csvStatusMap(body('csv', portable)), { ...expected },
      `CSV delivers the exact code→status mapping (${mode})`);
    assert.deepEqual(jsonStatusMap(jsonOf(portable)), { ...expected },
      `JSON delivers the exact code→status mapping (${mode})`);
    assert.deepEqual(htmlStatusMap(body('html', portable)), { ...expected },
      `HTML delivers the exact code→status mapping (${mode})`);
  }
});

test('the mapping assertion actually catches a swapped status', () => {
  // A guard on the guard: prove the check above would fail if two entries had
  // their statuses exchanged, so a passing result means something.
  const good = csvStatusMap(body('csv', false));
  const swapped = { ...good, axc: good.axr, axr: good.axc };
  assert.notDeepEqual(swapped, good, 'swapping two statuses produces a different mapping');
  assert.throws(() => assert.deepEqual(swapped, { ...fx.EXPECTED_LOCAL_STATUS }),
    'and that different mapping is rejected by the expected mapping');
});

// ═══ the in-band audience marker ═══════════════════════════════════════

test('CSV export_* columns are correct on EVERY row, both audiences', () => {
  for (const audience of AUDIENCE) {
    const { data } = csvRecords(body('csv', audience === 'portable'));
    assert.ok(data.length > 1, 'more than one row, so row-wide really means row-wide');
    const stamps = new Set(data.map((r) => r[19]));
    assert.equal(stamps.size, 1, 'export_generated is identical on every row');
    assert.match([...stamps][0], /^\d{6}-\d{6}$/, 'export_generated is a yymmdd-hhmmss stamp');
    for (const r of data) {
      assert.equal(r[20], audience, 'export_audience correct on this row');
      assert.equal(r[21], String(audience === 'local-full'), 'export_local_only correct on this row');
    }
  }
});

test('HTML and JSON self-identify, both audiences', () => {
  for (const audience of AUDIENCE) {
    const portable = audience === 'portable';

    const html = body('html', portable);
    assert.ok(html.includes(`<title>short registry — ${audience}</title>`), `HTML title states ${audience}`);
    assert.match(html, portable
      ? /class="banner portable">PORTABLE — sanitised for external sharing\./
      : /class="banner local">LOCAL-FULL — this file contains machine-local content\./,
      `HTML banner states ${audience}`);

    const json = jsonOf(portable);
    assert.equal(json.audience, audience);
    assert.equal(json.local_only, !portable);
  }
});

test('an EMPTY registry still self-identifies, in all three formats and both audiences', () => {
  // Six cases, not one. Reachable in production: hard delete removes entries
  // permanently, so no non-empty invariant exists to rely on.
  const stamp = '260901-121314';
  for (const audience of AUDIENCE) {
    const local = audience === 'local-full';

    const rows = parseCsv(ex.renderCsv([], audience, stamp));
    assert.equal(rows.length, 2, `${audience}: empty CSV is the header plus exactly one metadata row`);
    assert.deepEqual(rows[0], [...ex.EXPORT_FIELD, ...ex.EXPORT_META_FIELD]);
    const meta = rows[1];
    assert.equal(meta.length, 22);
    for (let i = 0; i < 19; i++) assert.equal(meta[i], '', `record field ${i} is empty on the metadata row`);
    assert.equal(meta[0], '', 'an empty code is unambiguously not an entry');
    assert.deepEqual(meta.slice(19), [stamp, audience, String(local)],
      `${audience}: the marker survives an empty registry`);

    const html = ex.renderHtml([], audience, stamp);
    assert.ok(html.includes(`<title>short registry — ${audience}</title>`), `${audience}: empty HTML title`);
    assert.ok(html.includes('0 entries'), `${audience}: empty HTML states its count`);
    assert.match(html, local ? /LOCAL-FULL —/ : /PORTABLE —/, `${audience}: empty HTML banner`);

    const json = JSON.parse(ex.renderJson([], audience, stamp));
    assert.equal(json.audience, audience);
    assert.equal(json.local_only, local);
    assert.equal(json.entry_count, 0);
    assert.deepEqual(json.entries, []);
  }
});

test('the empty case is reachable through the real read model, not just the renderers', () => {
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM alias; DELETE FROM usage; DELETE FROM entry;');
    assert.equal(ex.readExportRecord(db).length, 0);
    const rows = parseCsv(body('csv', false));
    assert.equal(rows.length, 2, 'header plus the metadata-only row');
    assert.equal(rows[1][20], 'local-full');
    assert.equal(JSON.parse(body('json', true)).entry_count, 0);
  } finally {
    db.exec('ROLLBACK');
  }
  assert.equal(ex.readExportRecord(db).length, fx.FIXTURE_CODE.length, 'fixture restored');
});

// ═══ the JSON envelope and record contract ══════════════════════════════

test('the JSON envelope shape is complete, both audiences', () => {
  for (const audience of AUDIENCE) {
    const portable = audience === 'portable';
    const j = jsonOf(portable);
    assert.deepEqual(Object.keys(j),
      ['schema_version', 'generated', 'audience', 'local_only', 'entry_count', 'entries'],
      'exactly the six declared keys, in order, and no others');
    assert.strictEqual(j.schema_version, 1, 'schema_version is strictly 1 — consumers negotiate on it');
    assert.match(j.generated, /^\d{6}-\d{6}$/, 'generated is a well-formed yymmdd-hhmmss stamp');
    assert.equal(j.audience, audience);
    assert.equal(typeof j.local_only, 'boolean');
    assert.equal(j.local_only, audience === 'local-full', 'local_only true exactly when audience is local-full');
    assert.equal(typeof j.entry_count, 'number');
    assert.ok(Array.isArray(j.entries));
    assert.equal(j.entry_count, j.entries.length, 'entry_count equals the length of entries');
  }
});

test('every JSON record carries the full 19-field contract, both audiences', () => {
  const NULLABLE = new Set(['family_root', 'family_grammar_note', 'definition', 'semantics', 'usage_last_used', 'class']);
  for (const audience of AUDIENCE) {
    const j = jsonOf(audience === 'portable');
    for (const e of j.entries) {
      assert.deepEqual(Object.keys(e), [...ex.EXPORT_FIELD],
        `all 19 fields present in contract order (${audience})`);
      assert.equal(typeof e.standalone_only, 'boolean', 'standalone_only is a boolean, not 0/1');
      assert.equal(typeof e.usage_count, 'number', 'usage_count is a number, not a string');
      assert.equal(typeof e.version, 'number');
      assert.equal(typeof e.code, 'string');
      assert.equal(typeof e.scope, 'string');
      for (const f of NULLABLE) {
        const v = e[f];
        assert.ok(v === null || typeof v === 'string',
          `${f} is a string or null — never a placeholder like "—" or ""`);
      }
      // JSON is the format that keeps aliases as objects. CSV flattens.
      assert.ok(Array.isArray(e.aliases), 'aliases is an array');
      for (const a of e.aliases as Record<string, unknown>[]) {
        assert.deepEqual(Object.keys(a), ['phrase', 'weight', 'source'], 'full alias object, not a phrase string');
        assert.equal(typeof a.phrase, 'string');
        assert.equal(typeof a.weight, 'number');
        assert.equal(typeof a.source, 'string');
      }
      assert.ok((e.aliases as unknown[]).length >= 0);
    }
    // The nulls are genuinely exercised, not merely permitted.
    void 0;
    const zed = j.entries.find((e) => e.code === 'zed')!;
    for (const f of NULLABLE) assert.equal(zed[f], null, `${f} is null on the all-nullables entry`);
    assert.equal(zed.usage_count, 0, 'usage_count normalises to 0 rather than null');
  }
});

test('alias order is the read model\'s, and the audience filter never reorders', () => {
  // The contract orders aliases by phrase. That ordering belongs to the read
  // model, which sees the real phrases; the audience filter rewrites VALUES and
  // must not reorder. Re-sorting after sanitisation would be worse than useless
  // here — several phrases collapse to the same `[local path]`, so the result
  // would be arbitrary among them and would break the positional correspondence
  // between an entry's local-full and portable exports.
  const local = jsonOf(false);
  const port = jsonOf(true);
  const ci = (a: string, b: string) => {
    const x = a.toLowerCase(), y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  };
  for (const e of local.entries) {
    const phrases = (e.aliases as { phrase: string }[]).map((a) => a.phrase);
    assert.deepEqual(phrases, [...phrases].sort(ci), `${e.code}: local-full aliases are ordered by phrase`);
  }
  for (const e of local.entries) {
    // The one code portable mode rewrites cannot be matched by code; the
    // read model's record order is identical in both audiences, so skip it
    // rather than matching it loosely (a loose match finds the wrong entry).
    if (e.code === 'zz/leak') continue;
    const p = port.entries.find((x) => x.code === e.code);
    assert.ok(p, `${e.code} is present in portable output`);
    assert.equal((p!.aliases as unknown[]).length, (e.aliases as unknown[]).length,
      `${e.code}: portable keeps every alias, in the same positions`);
    (e.aliases as { weight: number }[]).forEach((a, i) => {
      assert.equal((p!.aliases as { weight: number }[])[i].weight, a.weight,
        `${e.code}: alias ${i} keeps its identity — order preserved, only values sanitised`);
    });
  }
});

// ═══ the portable leak sweep ══════════════════════════════════════

test('local-full carries local content and portable does not, per format', () => {
  for (const f of NEW_FORMAT) {
    const local = body(f, false);
    const port = body(f, true);
    assert.ok(local.includes(LEAKY), `${f} local-full carries the real local reference`);
    assert.ok(!port.includes(LEAKY), `${f} portable does not`);
  }
});

test('no leak sentinel survives portable CSV or JSON, proven by parsing', () => {
  // Parsing rather than string-searching: a sentinel split across an encoded
  // cell would slip past a naive indexOf on the raw text.
  for (const sentinel of fx.LEAK_VALUE) {
    const { header, data } = csvRecords(body('csv', true));
    for (const cell of [...header, ...data.flat()]) {
      assert.ok(!cell.includes(sentinel), `portable CSV cell leaks ${sentinel}: ${cell}`);
    }
    const j = jsonOf(true);
    const walk = (v: unknown): void => {
      if (typeof v === 'string') assert.ok(!v.includes(sentinel), `portable JSON leaks ${sentinel} in ${v}`);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(j);
  }
});

test('the sweep covers all four statuses and every string-bearing field', () => {
  const j = jsonOf(true);
  for (const code of ['axa', 'axc', 'axr', 'axt']) {
    const e = j.entries.find((x) => x.code === code);
    assert.ok(e, `${code} is present in portable output`);
    // Each adversarial field truncates at its own local reference, so the tail
    // that followed it is gone and the marker is what remains.
    // A path, a URL, and a Windows path each TRUNCATE the field at the reference.
    for (const f of ['expansion', 'definition', 'semantics']) {
      assert.match(String(e![f]), /\[local path\]$/,
        `${code}.${f} truncated at the local reference (status ${fx.FIXTURE_STATUS[code]})`);
      assert.ok(!String(e![f]).includes('tail'), `${code}.${f} emits nothing after the local reference`);
    }
    // The hostname is a SUBSTITUTION, not a truncation — the field survives with
    // the identifier replaced, which is the sanitiser's documented behaviour and
    // a different code path from the truncating one above.
    assert.equal(e!.scope, 'scope [this machine] tail', `${code}.scope has the hostname scrubbed in place`);
    assert.ok(!/(?<![a-z0-9])devbox(?![a-z0-9])/i.test(String(e!.scope)), `${code}.scope keeps no hostname`);
    for (const a of e!.aliases as { phrase: string; source: string }[]) {
      assert.ok(!a.phrase.includes(fx.LEAK.ctrlPath) && !a.source.includes(fx.LEAK.authority),
        `${code} alias objects are sanitised in phrase AND source`);
    }
  }
  // The family grammar note reaches the record through a join; it is sanitised
  // like any other field.
  const fam = j.entries.find((x) => x.code === 'axa')!;
  assert.ok(!String(fam.family_grammar_note ?? '').includes(fx.LEAK.scheme));
});

test('a hostile timestamp is sanitised, which is why the datetime fields are not exempt', () => {
  const local = jsonOf(false).entries.find((e) => e.code === 'dta')!;
  const port = jsonOf(true).entries.find((e) => e.code === 'dta')!;
  assert.equal(local.created_at, fx.LEAK.unixPath, 'the row really does carry a path in created_at');
  assert.ok(!String(port.created_at).includes(fx.LEAK.unixPath), 'portable mode scrubs it');
  // The documented, accepted cost: an ordinary timestamp loses its time.
  assert.equal(port.updated_at, '2026-08-31 [local path]',
    'an ordinary timestamp over-scrubs to its date — the sanitiser reads HH:MM:SS as an address shape');
});

test('an invalid code is replaced in portable output, never emitted raw', () => {
  const local = jsonOf(false).entries.map((e) => e.code);
  const port = jsonOf(true).entries.map((e) => e.code);
  assert.ok(local.includes('zz/leak'), 'local-full shows the row as it really is');
  assert.ok(!port.includes('zz/leak'), 'portable never emits a code that fails the grammar');
  assert.ok(port.includes(fx.INVALID_CODE_RENDER));
});

// ═══ HTML escaping and the no-record-data-in-script rule ════════════════

test('no record value appears inside any script element, in either audience', () => {
  for (const portable of [false, true]) {
    const html = body('html', portable);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1, 'exactly one script element — the fixed interaction logic');
    const code = scripts[0];
    for (const needle of ['__xssExecuted', 'has,comma', 'hostile timestamp', LEAKY, 'capacity expansion']) {
      assert.ok(!code.includes(needle), `script element is free of record data (${needle})`);
    }
    // The hostile payload's own closing tag must not have terminated the element
    // early: the script must still contain its final statement.
    assert.ok(code.includes('})();'), 'the script element is intact and complete');
  }
});

test('hostile markup never appears as markup, in either audience', () => {
  for (const portable of [false, true]) {
    const html = body('html', portable);
    assert.ok(!html.includes('<script>window.__xssExecuted=1</script>'),
      `the raw payload never appears as markup (${portable ? 'portable' : 'local-full'})`);
  }
  // Local-full is the mode that has to defend itself with escaping alone: it
  // renders the payload, as visible text, fully entity-encoded.
  assert.ok(body('html', false).includes('&lt;/script&gt;&lt;script&gt;'),
    'local-full renders the payload escaped, as visible text');
  // Portable never reaches the escaper for this value — the sanitiser truncates
  // any token containing `=`, so the payload is gone before rendering. Escaping
  // is still what defends local-full, which is exactly the point.
  assert.ok(!body('html', true).includes('&lt;/script&gt;'),
    'portable removes the payload upstream rather than escaping it');
});

// ═══ the usage bar ══════════════════════════════════════════════════════

test('usage_count renders as an integer plus a bar scaled to the set maximum', () => {
  const html = body('html', false);
  const max = Math.max(...ex.readExportRecord(db).map((r) => r.usage_count));
  assert.equal(max, 1000000000000, 'the fixture maximum is the large-integer entry');
  // The maximum-valued row gets a full bar; a zero-valued row gets none.
  assert.ok(html.includes('style="width:100%"'), 'the set maximum renders a full bar');
  assert.ok(html.includes('style="width:0%"'), 'a zero usage renders an empty bar');
  const widths = [...html.matchAll(/style="width:(\d+)%"/g)].map((m) => Number(m[1]));
  assert.equal(widths.length, ex.readExportRecord(db).length, 'one bar per row');
  for (const w of widths) assert.ok(w >= 0 && w <= 100, 'every bar width is within range');
});

test('every bar is empty when the set maximum is 0', () => {
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM usage;');
    const html = body('html', false);
    const widths = [...html.matchAll(/style="width:(\d+)%"/g)].map((m) => Number(m[1]));
    assert.ok(widths.length > 0, 'bars are still rendered');
    assert.deepEqual([...new Set(widths)], [0], 'all bars empty when the maximum is 0 — no division by zero');
  } finally {
    db.exec('ROLLBACK');
  }
});

// ═══ typed sort keys (ordering proven here, controls proven in-browser) ══

test('the numeric sort key orders the full integer domain, boundaries included', () => {
  const vals = [-1000000000000000, -1000, -999, -5, -1, 0, 1, 5, 999999999999, 1000000000000, 1000000000001];
  const shuffled = [...vals].reverse();
  const sorted = [...shuffled].sort((a, b) => {
    const ka = ex.numericSortKey(a), kb = ex.numericSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  assert.deepEqual(sorted, vals, 'lexicographic order of the keys IS numeric order');
});

test('enum sort keys follow the declared domain, never alphabetical', () => {
  // Alphabetical would put active, candidate, reserved, retired in the same
  // order by luck; tier and layer are where the two orders visibly diverge.
  const rank = (field: string, v: string) => ex.DOMAIN_ORDER[field].indexOf(v);
  assert.ok(rank('tier', 'premium') < rank('tier', 'scarce'), 'premium precedes scarce (alphabetically it would not)');
  assert.ok(rank('layer', 'native') < rank('layer', 'core'), 'native precedes core (alphabetically it would not)');
  assert.deepEqual(ex.DOMAIN_ORDER.status, ['active', 'candidate', 'reserved', 'retired']);
  assert.deepEqual(ex.DOMAIN_ORDER.class, ['A', 'B', 'C', 'D', 'X']);
});

test('null cells are flagged so they can sort last in both directions', () => {
  const html = body('html', false);
  assert.ok(html.includes('data-n=""'), 'null cells carry the null flag the sorter reads');
  // The all-nullables row must carry several.
  const row = html.split('<tr ').find((chunk) => chunk.includes('all nullables null'));
  assert.ok(row, 'the all-nullables row is present');
  assert.ok((row!.match(/data-n=""/g) ?? []).length >= 6, 'each null field is flagged');
});

// ═══ structural properties ═════════════════════════════════════════════

test('one sanitiser application point, one renderer per format', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join: pj } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const raw = readFileSync(pj(here, '..', '..', 'src', 'core', 'export.ts'), 'utf8');
  // Strip comments first: the doc comments legitimately NAME the sanitiser, and
  // a check that cannot tell a mention from a call proves nothing.
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

  /** The body of a top-level function, up to the closing brace in column 0. */
  const bodyOf = (name: string): string => {
    const start = src.indexOf(`export function ${name}`);
    assert.ok(start >= 0, `${name} exists`);
    const end = src.indexOf('\n}', start);
    return src.slice(start, end);
  };

  // The load-bearing property: NO renderer and no read path applies the
  // sanitiser. It is applied once, to the record set, before any of them runs.
  for (const fn of ['renderCsv', 'renderJson', 'renderHtml', 'readExportRecord', 'generateExport']) {
    const b = bodyOf(fn);
    assert.ok(!/\bportable\(/.test(b), `${fn} does not call portable()`);
    assert.ok(!/\bportableCode\(/.test(b), `${fn} does not call portableCode()`);
  }
  assert.match(bodyOf('applyAudience'), /portableCode\(/, 'applyAudience is the single application point');
  assert.equal((src.match(/export function applyAudience\b/g) ?? []).length, 1, 'exactly one audience filter');
  for (const r of ['renderCsv', 'renderJson', 'renderHtml']) {
    assert.equal((src.match(new RegExp(`export function ${r}\\b`, 'g')) ?? []).length, 1,
      `exactly one ${r}`);
  }
  // No surface may render a format itself.
  for (const f of ['../core/server.ts', '../cli/main.ts', '../client/core-client.ts']) {
    const other = readFileSync(pj(here, '..', '..', 'src', f.replace('../', '')), 'utf8');
    assert.ok(!/renderCsv|renderHtml|renderJson/.test(other), `${f} does not render a format itself`);
  }
});

// ═══ the API option matrix, with every payload PARSED ════════════

test('the API option matrix: every cell returns the required result', async () => {
  const cases: [string, number, string | null][] = [
    // query, expected status, expected format (null when a 400 is required)
    ['', 200, 'md'],
    ['format=md', 200, 'md'], ['format=csv', 200, 'csv'],
    ['format=html', 200, 'html'], ['format=json', 200, 'json'],
    ['format=', 400, null], ['format=xml', 400, null], ['format=MD', 400, null],
    ['portable=', 400, null], ['portable=yes', 400, null], ['portable=2', 400, null],
    ['format=csv&portable=', 400, null],
  ];
  for (const [q, status, format] of cases) {
    const res = await fetch(`${API}?${q}`);
    assert.equal(res.status, status, `?${q} → HTTP ${status}`);
    if (status === 400) {
      const err = await res.json() as { message: string; valid: string[] };
      assert.match(err.message, /valid/, `?${q} names what is valid`);
      assert.ok(Array.isArray(err.valid) && err.valid.length >= 4, `?${q} lists the valid set`);
    } else {
      assert.equal(res.headers.get('content-type'), ex.EXPORT_CONTENT_TYPE[format as never]);
      assert.match(res.headers.get('content-disposition') ?? '', new RegExp(`\\.${format}"$`));
    }
  }
});

test('every accepted portable spelling delivers that audience, proven by parsing', async () => {
  // The status code and the filename are both derived from the very parameter a
  // bug would corrupt, so neither can witness its own correctness. The delivered
  // BYTES are parsed instead — CSV with a real CSV parser, JSON with JSON.parse,
  // HTML by its row structure — for every spelling of the option.
  const spellings: [string, boolean][] = [
    ['portable=1', true], ['portable=true', true],
    ['portable=0', false], ['portable=false', false], ['', false],
  ];
  const LOCAL = fx.LEAK.unixPath;
  for (const [q, wantPortable] of spellings) {
    const audience = wantPortable ? 'portable' : 'local-full';

    const csv = await (await fetch(`${API}?format=csv&${q}`)).text();
    const rows = csvRecords(csv);
    assert.deepEqual(rows.header, [...ex.EXPORT_FIELD, ...ex.EXPORT_META_FIELD]);
    for (const r of rows.data) {
      assert.equal(r[20], audience, `?${q}: every CSV row carries export_audience=${audience}`);
      assert.equal(r[21], String(!wantPortable));
    }
    assert.deepEqual(csvStatusMap(csv),
      { ...(wantPortable ? fx.EXPECTED_PORTABLE_STATUS : fx.EXPECTED_LOCAL_STATUS) },
      `?${q}: CSV mapping intact over the wire`);
    assert.equal(csv.includes(LOCAL), !wantPortable, `?${q}: CSV bytes match the requested audience`);

    const json = JSON.parse(await (await fetch(`${API}?format=json&${q}`)).text()) as
      { audience: string; local_only: boolean; entry_count: number; entries: Record<string, unknown>[] };
    assert.equal(json.audience, audience);
    assert.equal(json.local_only, !wantPortable);
    assert.equal(json.entry_count, json.entries.length);
    assert.deepEqual(jsonStatusMap(json),
      { ...(wantPortable ? fx.EXPECTED_PORTABLE_STATUS : fx.EXPECTED_LOCAL_STATUS) });

    const html = await (await fetch(`${API}?format=html&${q}`)).text();
    assert.ok(html.includes(`<title>short registry — ${audience}</title>`));
    assert.deepEqual(htmlStatusMap(html),
      { ...(wantPortable ? fx.EXPECTED_PORTABLE_STATUS : fx.EXPECTED_LOCAL_STATUS) });
    assert.equal(html.includes(LOCAL), !wantPortable, `?${q}: HTML bytes match the requested audience`);
  }
  // Markdown ignores the axis entirely and is always sanitised — for EVERY
  // accepted spelling, and for the default-format path where `format` is absent
  // altogether. Testing only a subset of accepted inputs leaves the untested
  // ones free to behave differently.
  for (const spelling of ['', 'portable=1', 'portable=true', 'portable=0', 'portable=false']) {
    for (const prefix of ['format=md', '']) {
      const q = [prefix, spelling].filter(Boolean).join('&');
      const res = await fetch(`${API}${q ? `?${q}` : ''}`);
      assert.equal(res.status, 200, `?${q} is accepted`);
      assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8', `?${q} returns markdown`);
      assert.match(res.headers.get('content-disposition') ?? '', /\.md"$/, `?${q} names a .md file`);
      assert.ok(!/-portable\.md/.test(res.headers.get('content-disposition') ?? ''),
        `?${q}: markdown keeps its original name, with no audience suffix`);
      const md = await res.text();
      assert.ok(!md.includes(LOCAL), `?${q} is always portable`);
      assert.equal(md, exportRegistry(db), `?${q} is byte-identical to the untouched generator`);
    }
  }
});

// ═══ The destructive-fixture guard ══════════════════════════════════════════

test('the fixture guard admits only roots this process created, and deletes nothing otherwise', async () => {
  const { Db } = await import('../core/sqlite.js');
  const { LIVE_DB } = await import('../core/paths.js');
  const { mkdtempSync, rmSync, symlinkSync, copyFileSync, existsSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: pj, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const schema = readFileSync(
    pj(dirname(fileURLToPath(import.meta.url)), '..', 'core', 'schema.sql'), 'utf8');
  const MARKER = '.short-fixture-scratch';

  const populate = (file: string) => {
    const d = new Db(file);
    d.exec(schema);
    d.prepare(
      `INSERT INTO entry (code, expansion, type, tier, layer, status)
       VALUES ('precious', 'irreplaceable owner data', 'expansion', 'tail', 'core', 'active')`,
    ).run();
    return d;
  };

  // A database matching every shape an earlier version of this guard accepted:
  // under the system temp directory, carrying the test naming pattern.
  const decoyRoot = mkdtempSync(pj(tmpdir(), 'short-export-decoy-'));
  const decoy = populate(pj(decoyRoot, 'short-export-precious.db'));
  const rows = () => (decoy.prepare('SELECT COUNT(*) AS n FROM entry').get() as { n: number }).n;
  assert.equal(rows(), 1);

  // THE distinction this guard turns on: an EXISTING EMPTY directory. It is
  // indistinguishable from a scratch root by every description — empty, a real
  // directory, temp-looking — and must still be refused, because emptiness is
  // not provenance. A durable directory that merely has nothing in it yet would
  // otherwise be nominable, and its database deleted.
  const existingEmpty = mkdtempSync(pj(tmpdir(), 'short-export-existing-'));
  const emptyDb = populate(pj(existingEmpty, 'valuable.db'));
  const emptyRows = () => (emptyDb.prepare('SELECT COUNT(*) AS n FROM entry').get() as { n: number }).n;
  assert.throws(() => fx.buildExportFixture(emptyDb, existingEmpty), /not created by createScratchRoot/,
    'an existing directory is refused even though it was empty when the database was put in it');
  assert.throws(() => fx.buildCapacityFixture(emptyDb, 3, existingEmpty), /not created by createScratchRoot/);
  assert.equal(emptyRows(), 1, 'and its database is untouched');

  // Forging the marker into that directory does not help: the marker is a
  // secondary barrier, not the authority.
  const legitimate = fx.createScratchRoot('short-export-legit-');
  copyFileSync(pj(legitimate, MARKER), pj(existingEmpty, MARKER));
  assert.ok(existsSync(pj(existingEmpty, MARKER)), 'the marker really was forged into place');
  assert.throws(() => fx.buildExportFixture(emptyDb, existingEmpty), /not created by createScratchRoot/,
    'a copied marker confers nothing');
  assert.equal(emptyRows(), 1);

  // Roots that were never created by the helper, in every shape.
  const cases: [string, string][] = [
    ['a temp-looking root that the helper did not create', decoyRoot],
    ['a legitimate root that does not contain the database', legitimate],
    ['the system temp directory itself', tmpdir()],
    ['the filesystem root', '/'],
    ['the live registry directory', dirname(LIVE_DB)],
  ];
  for (const [why, root] of cases) {
    assert.throws(() => fx.buildExportFixture(decoy, root), /export fixture refused/,
      `buildExportFixture rejects ${why}`);
    assert.throws(() => fx.buildCapacityFixture(decoy, 3, root), /export fixture refused/,
      `buildCapacityFixture rejects ${why}`);
    assert.equal(rows(), 1, `nothing was deleted when rejecting ${why}`);
  }
  assert.ok(!existsSync(pj(dirname(LIVE_DB), MARKER)), 'no marker was written into the live registry directory');

  // A database reached through a symlink INTO a legitimate root still resolves
  // outside it, so real-path comparison refuses it.
  const linked = pj(legitimate, 'linked.db');
  symlinkSync(pj(decoyRoot, 'short-export-precious.db'), linked);
  const viaLink = new Db(linked);
  assert.throws(() => fx.buildExportFixture(viaLink, legitimate), /not inside the declared scratch root/,
    'a symlinked database pointing outside the root is refused');
  assert.equal(rows(), 1, 'and the database it pointed at is untouched');
  viaLink.close();

  // A symlink whose TARGET is a legitimate root does not launder an outside
  // database either — both sides are compared after realpath.
  const linkHome = mkdtempSync(pj(tmpdir(), 'short-export-lnk-'));
  const rootAlias = pj(linkHome, 'alias');
  symlinkSync(legitimate, rootAlias);
  assert.throws(() => fx.buildExportFixture(decoy, rootAlias), /export fixture refused/,
    'aliasing a legitimate root does not admit a database outside it');
  assert.equal(rows(), 1);

  // ── positive control: a root the helper created, database inside it ─────────
  const good = fx.createScratchRoot('short-export-good-');
  const goodDb = new Db(pj(good, 'fixture.db'));
  goodDb.exec(schema);
  const built = fx.buildExportFixture(goodDb, good);
  assert.ok(built.length > 0, 'a helper-created root IS accepted');
  assert.equal(
    (goodDb.prepare('SELECT COUNT(*) AS n FROM entry').get() as { n: number }).n, built.length,
    'and the fixture really was written — the guard discriminates, it does not simply refuse');
  assert.equal(fx.buildCapacityFixture(goodDb, 5, good), 5, 'the capacity builder accepts it too');
  goodDb.close();

  // Everything the guard refused is intact, byte for byte.
  assert.equal(rows(), 1, 'the populated decoy database was never touched');
  assert.equal(
    (decoy.prepare(`SELECT expansion FROM entry WHERE code='precious'`).get() as { expansion: string }).expansion,
    'irreplaceable owner data');
  assert.equal(emptyRows(), 1, 'the existing-empty-directory database was never touched either');
  decoy.close();
  emptyDb.close();
  // This test's own directories: the three it made with mkdtemp are removed
  // directly; the two helper roots go through the provenance-checked remover.
  for (const dir of [decoyRoot, existingEmpty, linkHome]) rmSync(dir, { recursive: true, force: true });
  fx.removeScratchRoot(legitimate, 'fixture guard evidence');
  fx.removeScratchRoot(good, 'fixture guard evidence');
});

test('content type and attachment filename, asserted for all seven valid combinations', async () => {
  const stamp = ex.exportStamp();
  const localDate = stamp.slice(0, 6);
  const utcDate = ex.utcDateStamp();
  const expected: [string, string, string][] = [
    // query, content type, exact filename
    ['format=md', 'text/markdown; charset=utf-8', `short-registry-${utcDate}.md`],
    ['format=md&portable=1', 'text/markdown; charset=utf-8', `short-registry-${utcDate}.md`],
    ['format=csv', 'text/csv; charset=utf-8', `short-registry-${localDate}.csv`],
    ['format=csv&portable=1', 'text/csv; charset=utf-8', `short-registry-${localDate}-portable.csv`],
    ['format=html', 'text/html; charset=utf-8', `short-registry-${localDate}.html`],
    ['format=html&portable=1', 'text/html; charset=utf-8', `short-registry-${localDate}-portable.html`],
    ['format=json', 'application/json; charset=utf-8', `short-registry-${localDate}.json`],
    ['format=json&portable=1', 'application/json; charset=utf-8', `short-registry-${localDate}-portable.json`],
  ];
  for (const [q, type, filename] of expected) {
    const res = await fetch(`${API}?${q}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type, `?${q} content type`);
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="${filename}"`,
      `?${q} attachment filename`);
  }
  // Markdown's UTC basis is not cosmetic: it is what keeps the pinned markdown filename
  // contract true for the eleven hours a day the two dates disagree here.
  assert.equal(utcDate.length, 6);
  assert.equal(localDate.length, 6);
});

test('the four formats and the portable option are documented on every surface', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join: pj } = await import('node:path');
  const root = pj(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const surfaces: [string, string][] = [
    ['CLI --help', readFileSync(pj(root, 'src', 'cli', 'main.ts'), 'utf8')],
    ['Docs tab', readFileSync(pj(root, 'ui', 'src', 'Doc.tsx'), 'utf8')],
    ['README', readFileSync(pj(root, 'README.md'), 'utf8')],
  ];
  for (const [name, src] of surfaces) {
    for (const f of ex.EXPORT_FORMAT) {
      assert.match(src, new RegExp(`\\b${f}\\b`), `${name} names the ${f} format`);
    }
    assert.match(src, /portable/i, `${name} documents the portable option`);
    // The destination, both naming rules, and the override's true nature.
    // Either the documented placeholder or the resolved default: the CLI help
    // interpolates `EXPORT_DIR_DEFAULT` so that each install prints its OWN
    // managed directory.
    assert.match(src, /<state dir>\/export|EXPORT_DIR_DEFAULT/,
      `${name} names the managed directory — literally, or by the resolved default`);
    assert.match(src, /--stdout/, `${name} documents --stdout`);
    assert.match(src, /SHORT_EXPORT_DIR/, `${name} documents the override`);
    assert.ok(!/test[- ]only/i.test(src),
      `${name} must not call SHORT_EXPORT_DIR test-only — an env var cannot be, and claiming it invites reliance on a guarantee the code does not make`);
    // The managed name is undated and the download name is dated; a surface
    // that mentions only one of them leaves the reader expecting the wrong file.
    assert.match(src, /short-registry\.(md|csv|html|json)/, `${name} shows the undated managed name`);
    assert.match(src, /short-registry-(<yymmdd>|260901|\$\{stamp\})/, `${name} shows the dated download name`);
    // The old idiom is now wrong: the default prints a path, so redirecting it
    // captures the path rather than the codebook.
    assert.ok(!/short export\s*>\s*\S/.test(src),
      `${name} no longer tells the reader to redirect a bare short export`);
    // Each of csv and json must have a stated reason to exist, or the
    // documentation has listed four formats without distinguishing two of them.
    assert.match(src, /spreadsheet/i, `${name} states CSV's purpose`);
    assert.match(src, /exact|unmutated|faithful/i, `${name} states JSON's distinguishing property`);
  }
});

// ═══ the capacity envelope (generation side) ═══════════════════════════

test('2,000 entries: complete, generated within 5s, HTML under 8 MB', () => {
  const N = 2000;
  db.exec('BEGIN');
  try {
    fx.buildCapacityFixture(db, N, scratch);
    assert.equal(ex.readExportRecord(db).length, N, 'the read model returns all 2,000');

    const timing: Record<string, number> = {};
    const out: Record<string, string> = {};
    for (const f of NEW_FORMAT) {
      const t0 = Date.now();
      out[f] = body(f, false);
      timing[f] = Date.now() - t0;
    }

    // Completeness, per format, by parsing rather than by eyeballing a length.
    assert.equal(csvRecords(out.csv).data.length, N, 'CSV carries all 2,000 records');
    assert.equal((JSON.parse(out.json) as { entry_count: number; entries: unknown[] }).entries.length, N);
    assert.equal((out.html.match(/<tr data-s=/g) ?? []).length, N, 'HTML carries all 2,000 rows');

    for (const f of NEW_FORMAT) {
      assert.ok(timing[f] < 5000, `${f} generated in ${timing[f]}ms, within the 5s envelope`);
    }
    const htmlBytes = Buffer.byteLength(out.html, 'utf8');
    assert.ok(htmlBytes < 8 * 1024 * 1024, `HTML is ${(htmlBytes / 1048576).toFixed(2)} MB, under the 8 MB ceiling`);
  } finally {
    db.exec('ROLLBACK');
  }
  assert.equal(ex.readExportRecord(db).length, fx.FIXTURE_CODE.length, 'fixture restored');
});
