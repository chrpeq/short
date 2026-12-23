// Browser-only proofs for the multi-format export.
//
// What can only be established in a real browser, and is therefore here rather
// than in src/test/export.test.ts:
//   - the HTML artifact opens from a `file:` path with NO network and no
//     running service, and attempts no external request while doing it;
//   - its search, four filters, and typed column sort return exactly the
//     expected rows — at fixture size and again at 2,000 entries;
//   - a hostile field executes nothing, proven by loading it rather than by
//     inspecting the markup;
//   - portable mode leaks nothing into a text node OR a record-derived
//     attribute, inspected through a real DOM;
//   - every UI format/audience combination performs a real download, and the
//     bytes that arrive carry the audience that was asked for.
//
// Runs against a throwaway core on its own DB/port. Never touches the live one.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { parse } from 'csv-parse/sync';

const APP = join(import.meta.dirname, '..', '..');
const PORT = 47994;
const URL_BASE = `http://127.0.0.1:${PORT}`;
// The scratch root comes from the scratch helper, which creates it atomically.
// It cannot be nominated — only a root this process created that way is
// eligible for the destructive builders. The helper imports no core module, so
// the SHORT_* assignments below precede every core module load.
const { createScratchRoot, removeScratchRoot } = await import(join(APP, 'dist', 'fixture', 'scratch.js'));
const scratch: string = createScratchRoot('short-export-ui-');

// SET BEFORE ANY IMPORT OF core/db.js. That module captures DB_PATH at module
// load time (`process.env.SHORT_DB ?? <the live registry>`), so an env
// assignment made later has no effect and openDb() silently returns the LIVE
// registry. Doing it in the wrong order once destroyed a working registry.
process.env.SHORT_DB = join(scratch, 'export.db');
process.env.SHORT_STATE_DIR = scratch;   // config and default locations stay in scratch
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_PORT = String(PORT);
process.env.SHORT_URL = URL_BASE;
process.env.SHORT_VIEW_DIR = join(scratch, 'view');

const env = { ...process.env };

type ExportRecord = {
  code: string; status: string; type: string; tier: string; layer: string;
  usage_count: number; version: number; standalone_only: boolean;
  class: string | null; usage_last_used: string | null;
  created_at: string; updated_at: string; expansion: string;
  [k: string]: unknown;
};

let core: ChildProcess;
let browser: Browser;
let fixtureCodes: readonly string[];
let LEAK_VALUE: readonly string[];
let EXPECTED_LOCAL_STATUS: Record<string, string>;
let EXPECTED_PORTABLE_STATUS: Record<string, string>;
let DOMAIN_ORDER: Record<string, readonly string[]>;

const artifact = (name: string) => join(scratch, name);

/** Fetch an export artifact from the running core and put it on disk, so it can
 * be opened as a real local file rather than served over HTTP. */
async function writeArtifact(name: string, query: string): Promise<string> {
  const res = await fetch(`${URL_BASE}/api/export?${query}`);
  assert.equal(res.status, 200, `export ${query} responded 200`);
  const path = artifact(name);
  writeFileSync(path, await res.text());
  return path;
}

async function records(portable: boolean): Promise<ExportRecord[]> {
  const res = await fetch(`${URL_BASE}/api/export?format=json&portable=${portable ? '1' : '0'}`);
  return ((await res.json()) as { entries: ExportRecord[] }).entries;
}

before(async () => {
  // Build the fixture directly, before the service starts: `candidate` status
  // and the adversarial rows cannot be created through the API.
  const { openDb, closeDb } = await import(join(APP, 'dist', 'core', 'db.js'));
  const fx = await import(join(APP, 'dist', 'fixture', 'export-fixture.js'));
  const ex = await import(join(APP, 'dist', 'core', 'export.js'));
  const db = openDb();
  assert.match(db.name, /short-export-ui-/, 'the fixture must open the scratch DB, never the live registry');
  fixtureCodes = fx.buildExportFixture(db, scratch);
  LEAK_VALUE = fx.LEAK_VALUE;
  EXPECTED_LOCAL_STATUS = fx.EXPECTED_LOCAL_STATUS;
  EXPECTED_PORTABLE_STATUS = fx.EXPECTED_PORTABLE_STATUS;
  DOMAIN_ORDER = ex.DOMAIN_ORDER;
  closeDb();

  core = spawn(process.execPath, [join(APP, 'dist', 'core', 'server.js')], { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${URL_BASE}/api/health`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  // The bundled Chromium that `playwright install chromium` provides — no
  // dependency on a separately installed Google Chrome.
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  core?.kill();
  removeScratchRoot(scratch, 'scratch export evidence');
});

// ── page helpers ─────────────────────────────────────────────────────────────

/** Open a local artifact with every non-`file:` request blocked and recorded.
 * Blocking is the point: a page that merely LOOKS right may still have tried to
 * fetch a font, and "looks right" is not self-containment. */
async function openOffline(path: string): Promise<{
  ctx: BrowserContext; page: Page; external: string[]; errors: string[]; dialogs: string[];
}> {
  const ctx = await browser.newContext();
  const external: string[] = [];
  const errors: string[] = [];
  const dialogs: string[] = [];
  await ctx.route('**/*', async (route) => {
    const url = route.request().url();
    if (!url.startsWith('file:')) { external.push(url); await route.abort(); return; }
    await route.continue();
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.dismiss(); });
  page.on('request', (r) => { if (!r.url().startsWith('file:')) external.push(r.url()); });
  await page.addInitScript(() => { (window as unknown as { __xssExecuted: number }).__xssExecuted = 0; });
  await page.goto(`file://${path}`);
  await page.waitForSelector('tbody tr');
  return { ctx, page, external, errors, dialogs };
}

/** The code→status mapping an HTML artifact actually delivers, read from a real
 * DOM: each row's own `data-status` against the code in that same row. Asserting
 * the code set and the status set separately would pass a registry whose
 * statuses had been swapped between two entries. */
const domStatusMap = (page: Page): Promise<Record<string, string>> => page.$$eval(
  'tbody tr', (trs) => Object.fromEntries(trs.map((tr) => [
    tr.children[0].textContent ?? '', tr.getAttribute('data-status') ?? '',
  ])));

/** Codes of the rows currently visible. */
const visible = (page: Page): Promise<string[]> => page.$$eval(
  'tbody tr:not([hidden]) td:first-child', (tds) => tds.map((td) => td.textContent ?? ''));

/** Codes of the rows in current DOM order, hidden ones included. */
const ordered = (page: Page): Promise<string[]> => page.$$eval(
  'tbody tr td:first-child', (tds) => tds.map((td) => td.textContent ?? ''));

const setFilter = async (page: Page, colName: string, value: string): Promise<void> => {
  await page.selectOption(`.controls select[data-col="${colName}"]`, value);
};
const clearFilters = async (page: Page): Promise<void> => {
  for (const c of ['status', 'type', 'tier', 'layer']) await setFilter(page, c, '');
  await page.fill('#q', '');
};

/** The independent implementation of the contract's typed sort, written here so
 * the browser's ordering is compared against the SPEC rather than against
 * another copy of the renderer's own logic.
 *
 * `current` is the order the rows are in RIGHT NOW, not the order they were
 * delivered in. The contract says the sort is stable, which means equal keys
 * keep their *present* relative order — and the fixture deliberately contains a
 * tie (the four adversarial entries share an expansion), so a model that always
 * re-sorted from the delivered order would disagree with a correct renderer the
 * moment a second column was clicked. */
function expectedOrder(
  all: ExportRecord[], current: readonly string[], field: string, dir: 1 | -1,
): string[] {
  const rows = current.map((code) => all.find((r) => r.code === code)!);
  const kind = ['usage_count', 'version'].includes(field) ? 'integer'
    : field === 'standalone_only' ? 'boolean'
      : ['created_at', 'updated_at', 'usage_last_used'].includes(field) ? 'datetime'
        : ['status', 'type', 'tier', 'layer', 'class'].includes(field) ? 'enum'
          : field === 'aliases' ? 'alias' : 'string';
  // Aliases are structured, so they need both their own key (the phrases, which
  // is what the column displays and what CSV flattens to) and their own idea of
  // emptiness: an entry with no aliases has nothing to sort by and belongs with
  // the nulls, at the end, in both directions.
  const phrases = (r: ExportRecord) => (r.aliases as { phrase: string }[]).map((a) => a.phrase).join('; ');
  const isNull = (r: ExportRecord) =>
    kind === 'alias' ? (r.aliases as unknown[]).length === 0 : r[field] === null;
  const cmp = (a: ExportRecord, b: ExportRecord): number => {
    if (isNull(a) !== isNull(b)) return isNull(a) ? 1 : -1;    // null last BOTH ways
    if (isNull(a)) return 0;
    let c = 0;
    if (kind === 'integer') c = Math.sign((a[field] as number) - (b[field] as number));
    else if (kind === 'boolean') c = Number(a[field]) - Number(b[field]);
    else if (kind === 'enum') {
      const order = DOMAIN_ORDER[field];
      c = Math.sign(order.indexOf(String(a[field])) - order.indexOf(String(b[field])));
    } else {
      const x = (kind === 'alias' ? phrases(a) : String(a[field])).toLowerCase();
      const y = (kind === 'alias' ? phrases(b) : String(b[field])).toLowerCase();
      c = x < y ? -1 : x > y ? 1 : 0;
    }
    return c * dir;
  };
  // Stable sort over the CURRENT order, matching the renderer's contract.
  return rows.map((r, i) => ({ r, i }))
    .sort((p, q) => cmp(p.r, q.r) || p.i - q.i)
    .map((p) => p.r.code);
}

// ═══ self-containment, offline ══════════════════════════════════════════

test('the HTML artifact opens from a file path with no network, in both audiences', async () => {
  for (const portable of [false, true]) {
    const name = `sc-${portable ? 'portable' : 'local'}.html`;
    const path = await writeArtifact(name, `format=html&portable=${portable ? 1 : 0}`);
    const { ctx, page, external, errors } = await openOffline(path);
    try {
      assert.deepEqual(external, [], 'no non-file request was even ATTEMPTED');
      assert.deepEqual(errors, [], 'the page loaded without a script error');

      // Nothing in the markup points anywhere but at itself.
      const refs = await page.$$eval('[src],[href],link,script[src],img,iframe,object,embed',
        (els) => els.map((e) => e.getAttribute('src') ?? e.getAttribute('href') ?? '').filter(Boolean));
      assert.deepEqual(refs, [], 'no element carries an external src or href');

      // Stylesheet references are invisible to a DOM sweep, so check the CSS text.
      const css = await page.$$eval('style', (els) => els.map((e) => e.textContent ?? '').join('\n'));
      assert.ok(!/@import/i.test(css), 'the stylesheet imports nothing');
      const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1].replace(/['"]/g, '').trim());
      for (const u of urls) {
        assert.ok(u.startsWith('data:'), `CSS url() target is inline, not external: ${u}`);
      }
      assert.equal(await page.locator('style').count(), 1, 'one inline stylesheet, no external one');

      // The controls actually work in that offline context.
      await page.fill('#q', 'negative');
      assert.deepEqual(await visible(page), ['neg'], 'search works offline');
      await clearFilters(page);
      await setFilter(page, 'status', 'candidate');
      assert.deepEqual(await visible(page), ['axc'], 'a filter works offline');
      await clearFilters(page);
      await page.click('thead th:nth-child(1)');
      assert.ok((await ordered(page)).length === fixtureCodes.length, 'sort works offline');
      assert.deepEqual(await domStatusMap(page),
        { ...(portable ? EXPECTED_PORTABLE_STATUS : EXPECTED_LOCAL_STATUS) },
        `the offline artifact carries the exact code→status mapping (${portable ? 'portable' : 'local-full'})`);
      assert.deepEqual(external, [], 'still no external request after interaction');
    } finally { await ctx.close(); }
  }
});

test('the print rules take effect under print media, not merely exist in the stylesheet', async () => {
  const path = await writeArtifact('print.html', 'format=html&portable=0');
  const { ctx, page } = await openOffline(path);
  try {
    // Asserted through COMPUTED style under emulated print media. Grepping the
    // stylesheet would prove the rules were written, not that they apply — a
    // later selector change could leave the text intact and the effect gone.
    const screen = await page.evaluate(() => getComputedStyle(document.querySelector('.controls')!).display);
    assert.notEqual(screen, 'none', 'the controls are visible on screen');

    await page.emulateMedia({ media: 'print' });
    // No inner helper function here: esbuild rewrites a named arrow with its
    // `__name` shim, which does not exist inside the page and throws.
    const printed = await page.evaluate(() => ({
      controls: getComputedStyle(document.querySelector('.controls')!).display,
      thead: getComputedStyle(document.querySelector('thead')!).display,
      cellWrap: getComputedStyle(document.querySelector('tbody td')!).whiteSpace,
      cellBreak: getComputedStyle(document.querySelector('tbody td')!).overflowWrap,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyFg: getComputedStyle(document.body).color,
      arrow: getComputedStyle(document.querySelector('thead th .arrow')!).display,
    }));
    assert.equal(printed.controls, 'none', 'search and filter controls are hidden when printing');
    assert.equal(printed.arrow, 'none', 'sort affordances are hidden when printing');
    assert.equal(printed.thead, 'table-header-group', 'the table header repeats across pages');
    assert.equal(printed.cellWrap, 'normal', 'long values wrap rather than being clipped');
    assert.equal(printed.cellBreak, 'anywhere', 'and break inside a long unbroken value');
    assert.equal(printed.bodyBg, 'rgb(255, 255, 255)', 'printed on white');
    assert.equal(printed.bodyFg, 'rgb(0, 0, 0)', 'in black');
    await page.emulateMedia({ media: 'screen' });
  } finally { await ctx.close(); }
});

// ═══ non-execution, proven by loading ═══════════════════════════════════

test('a hostile field executes nothing, in both audiences', async () => {
  for (const portable of [false, true]) {
    const path = await writeArtifact(`xss-${portable ? 'p' : 'l'}.html`, `format=html&portable=${portable ? 1 : 0}`);
    const { ctx, page, errors, dialogs } = await openOffline(path);
    try {
      // A sentinel the payload itself tries to change. "No alert appeared" would
      // pass trivially in a headless browser; a mutated global would not.
      const sentinel = await page.evaluate(() => (window as unknown as { __xssExecuted: number }).__xssExecuted);
      assert.equal(sentinel, 0, `the embedded payload did not execute (${portable ? 'portable' : 'local-full'})`);
      assert.deepEqual(dialogs, [], 'no dialog was raised');
      assert.deepEqual(errors, [], 'no page error');
      // Exactly one script element survives — the payload's closing tag did not
      // split the fixed interaction logic into two.
      assert.equal(await page.locator('script').count(), 1, 'one script element, intact');
      if (!portable) {
        // Local-full renders the payload; it must be visible TEXT, not markup.
        const text = await page.locator('tbody').innerText();
        assert.ok(text.includes('</script><script>'), 'the payload is readable as literal text');
      }
    } finally { await ctx.close(); }
  }
});

// ═══ the portable leak sweep, through a real DOM ═══════════════════════

test('portable HTML leaks nothing into a text node or a record-derived attribute', async () => {
  const path = await writeArtifact('leak-portable.html', 'format=html&portable=1');
  const { ctx, page } = await openOffline(path);
  try {
    const { texts, attrs } = await page.evaluate(() => {
      const texts: string[] = [];
      const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n.nodeValue ?? '');
      const attrs: string[] = [];
      document.querySelectorAll('*').forEach((el) => {
        for (const a of Array.from(el.attributes)) attrs.push(`${a.name}=${a.value}`);
      });
      return { texts, attrs };
    });
    assert.ok(texts.length > 50 && attrs.length > 50, 'the sweep actually inspected the document');
    for (const sentinel of LEAK_VALUE) {
      for (const t of texts) assert.ok(!t.includes(sentinel), `text node leaks ${sentinel}`);
      // data-s (the search haystack), data-k (sort keys), data-status/type/tier/
      // layer, and title are all record-derived; a leak can ride any of them.
      for (const a of attrs) assert.ok(!a.includes(sentinel), `attribute leaks ${sentinel}: ${a}`);
    }
    const html = readFileSync(path, 'utf8');
    assert.ok(!/(?<![a-z0-9])devbox(?![a-z0-9])/i.test(html), 'the hostname appears nowhere in the artifact');

    // And the local-full artifact genuinely does carry it, so the sweep above is
    // testing a real difference rather than an empty document.
    const localPath = await writeArtifact('leak-local.html', 'format=html&portable=0');
    assert.ok(readFileSync(localPath, 'utf8').includes('/var/lib/short/short.db'),
      'local-full really does carry the local reference the portable sweep proves absent');
  } finally { await ctx.close(); }
});

// ═══ controls and bars, at fixture size ════════════════════════════

test('search returns exactly the expected rows', async () => {
  const path = await writeArtifact('ctl.html', 'format=html&portable=0');
  const { ctx, page } = await openOffline(path);
  try {
    const rows = await records(false);
    for (const [term, expected] of [
      ['negative', ['neg']],
      ['nullables', ['zed']],
      ['integers', ['big', 'neg']],
      ['zzzzz-no-such-term', []],
    ] as [string, string[]][]) {
      await clearFilters(page);
      await page.fill('#q', term);
      assert.deepEqual((await visible(page)).sort(), expected.sort(), `search "${term}"`);
    }
    // Search covers the eight named fields, not just the visible columns: this
    // term lives only in the scope field.
    await page.fill('#q', 'has"quote');
    assert.deepEqual(await visible(page), ['csvq'], 'search matches the scope field');
    // …and matches an alias phrase.
    await page.fill('#q', 'al2-axr');
    assert.deepEqual(await visible(page), ['axr'], 'search matches an alias phrase');
    assert.ok(rows.length > 0);
  } finally { await ctx.close(); }
});

test('each of the four filters returns exactly the expected rows', async () => {
  const path = artifact('ctl.html');
  const { ctx, page } = await openOffline(path);
  try {
    const rows = await records(false);
    for (const field of ['status', 'type', 'tier', 'layer'] as const) {
      for (const value of DOMAIN_ORDER[field]) {
        await clearFilters(page);
        await setFilter(page, field, value);
        const expected = rows.filter((r) => r[field] === value).map((r) => r.code).sort();
        assert.deepEqual((await visible(page)).sort(), expected,
          `filter ${field}=${value} returns exactly ${expected.length} row(s)`);
      }
    }
    // All four statuses are genuinely represented, so none of the above is a
    // vacuous zero-row assertion.
    for (const st of DOMAIN_ORDER.status) {
      assert.ok(rows.some((r) => r.status === st), `the fixture really carries status ${st}`);
    }
  } finally { await ctx.close(); }
});

test('every column sorts by its declared type, in both directions, nulls last', async () => {
  const path = artifact('ctl.html');
  const { ctx, page } = await openOffline(path);
  try {
    const rows = await records(false);
    const fields = await page.$$eval('thead th', (ths) => ths.map((t) => t.getAttribute('title') ?? ''));
    assert.equal(fields.length, 19, 'all 19 contract fields are columns');

    let current = await ordered(page);              // the delivered order
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      await page.click(`thead th:nth-child(${i + 1})`);
      const asc = expectedOrder(rows, current, field, 1);
      assert.deepEqual(await ordered(page), asc, `${field} ascending matches the declared typed order`);
      await page.click(`thead th:nth-child(${i + 1})`);
      const desc = expectedOrder(rows, asc, field, -1);
      assert.deepEqual(await ordered(page), desc, `${field} descending matches the declared typed order`);
      current = desc;
      // Nulls last in BOTH directions — asserted directly, not inferred.
      const nulls = rows.filter((r) => (field === 'aliases'
        ? (r.aliases as unknown[]).length === 0
        : r[field] === null)).map((r) => r.code);
      if (nulls.length && nulls.length < rows.length) {
        const tailAsc = asc.slice(-nulls.length), tailDesc = desc.slice(-nulls.length);
        assert.deepEqual([...tailAsc].sort(), [...nulls].sort(), `${field}: nulls last ascending`);
        assert.deepEqual([...tailDesc].sort(), [...nulls].sort(), `${field}: nulls last descending too`);
      }
    }
  } finally { await ctx.close(); }
});

test('numeric sort survives the key width boundary and negatives; bars are proportional', async () => {
  const path = artifact('ctl.html');
  const { ctx, page } = await openOffline(path);
  try {
    const rows = await records(false);
    const usageIdx = 14;                          // usage_count, 1-based column 14
    await page.click(`thead th:nth-child(${usageIdx})`);
    const asc = await ordered(page);
    // The three values that a fixed-width key would order wrongly.
    assert.ok(asc.indexOf('neg') < asc.indexOf('zed'), 'a negative sorts before zero');
    assert.ok(asc.indexOf('sml') < asc.indexOf('big'), '999999999999 sorts before 1000000000000');
    assert.equal(asc[asc.length - 1], 'big', 'the largest value sorts last ascending');

    // Bars scale linearly to the set maximum.
    const max = Math.max(...rows.map((r) => r.usage_count));
    const widths = await page.$$eval('tbody tr', (trs) => trs.map((tr) => ({
      code: tr.children[0].textContent ?? '',
      w: (tr.querySelector('.bar i') as HTMLElement | null)?.style.width ?? '',
    })));
    for (const { code, w } of widths) {
      const r = rows.find((x) => x.code === code)!;
      const expected = max > 0 ? `${Math.round((r.usage_count / max) * 100)}%` : '0%';
      assert.equal(w, expected, `${code}: bar width is proportional to the set maximum`);
    }
  } finally { await ctx.close(); }
});

// ═══ interaction at 2,000 entries ══════════════════════════════════════

test('search, all four filters, and sort return exact results at 2,000 entries', async () => {
  const { openDb, closeDb } = await import(join(APP, 'dist', 'core', 'db.js'));
  const fx = await import(join(APP, 'dist', 'fixture', 'export-fixture.js'));
  // The core service holds its own handle; rebuilding the registry underneath it
  // is fine because the export path only reads.
  const db = openDb();
  fx.buildCapacityFixture(db, 2000, scratch);
  closeDb();

  try {
    const path = await writeArtifact('cap.html', 'format=html&portable=0');
    const rows = await records(false);
    assert.equal(rows.length, 2000, 'the artifact really carries 2,000 records');

    const { ctx, page, external } = await openOffline(path);
    try {
      assert.equal(await page.locator('tbody tr').count(), 2000, 'all 2,000 rows are in the DOM');
      assert.deepEqual(external, [], 'still self-contained at size');

      await page.fill('#q', 'number 1999');
      assert.deepEqual(await visible(page), ['cap01999'], 'search is exact at 2,000 entries');

      for (const value of DOMAIN_ORDER.status) {
        await clearFilters(page);
        await setFilter(page, 'status', value);
        const expected = rows.filter((r) => r.status === value).length;
        assert.equal((await visible(page)).length, expected, `status=${value} returns exactly ${expected} rows`);
      }
      for (const [field, value] of [['type', 'expansion'], ['tier', 'tail'], ['layer', 'core']] as const) {
        await clearFilters(page);
        await setFilter(page, field, value);
        assert.equal((await visible(page)).length, rows.filter((r) => r[field] === value).length,
          `${field}=${value} returns the exact count at size`);
      }

      await clearFilters(page);
      let current = await ordered(page);
      await page.click('thead th:nth-child(14)');           // usage_count
      current = expectedOrder(rows, current, 'usage_count', 1);
      assert.deepEqual(await ordered(page), current, 'numeric sort is exact at 2,000 entries');
      await page.click('thead th:nth-child(1)');            // code, a string column
      current = expectedOrder(rows, current, 'code', 1);
      assert.deepEqual(await ordered(page), current, 'string sort is exact at 2,000 entries');
    } finally { await ctx.close(); }
  } finally {
    const db2 = openDb();
    fx.buildExportFixture(db2, scratch);
    closeDb();
  }
});

// ═══ real downloads from the UI, payload parsed ══════════════════

test('every valid format/audience combination performs a real download', async () => {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  try {
    await page.goto(URL_BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector('.export-group');
    const sel = page.locator('.export-format');
    const toggle = page.locator('.export-portable input');

    // Markdown: the toggle states the audience and refuses to change it.
    assert.equal(await sel.inputValue(), 'md', 'md is the default format');
    assert.equal(await toggle.isChecked(), true, 'markdown shows the portable toggle CHECKED');
    assert.equal(await toggle.isDisabled(), true, 'and DISABLED — there is no local-full markdown');
    assert.ok(await page.locator('.export-hint').isVisible(), 'with an explanation beside it');

    const combos: [string, boolean, string][] = [
      ['md', true, 'short-registry-'],
      ['csv', false, 'short-registry-'], ['csv', true, '-portable.csv'],
      ['html', false, '.html'], ['html', true, '-portable.html'],
      ['json', false, '.json'], ['json', true, '-portable.json'],
    ];
    for (const [format, portable, expectIn] of combos) {
      await sel.selectOption(format);
      if (format !== 'md') {
        assert.equal(await toggle.isDisabled(), false, `${format} allows the audience to be chosen`);
        if (portable) await toggle.check(); else await toggle.uncheck();
      }
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('.export-group .btn-outline'),
      ]);
      const name = download.suggestedFilename();
      assert.ok(name.includes(expectIn), `${format}/${portable ? 'portable' : 'local-full'} → ${name}`);
      assert.match(name, new RegExp(`\\.${format}$`), 'the extension matches the chosen format');
      if (format !== 'md') {
        assert.equal(/-portable\./.test(name), portable, 'the -portable suffix matches the chosen audience');
      } else {
        assert.ok(!name.includes('-portable'), 'markdown keeps its original name, with no suffix');
      }

      // THE cross-surface proof: parse what the browser actually saved. A
      // filename is derived from the same parameter a bug would corrupt, so it
      // cannot witness its own correctness.
      // Save under the browser's own suggested filename rather than reading
      // Playwright's extensionless temp path. Chromium types a file:// URL by
      // its extension, so an artifact opened without one is never parsed as
      // HTML — and saving under the suggested name is what a user actually gets.
      const saved = artifact(`dl-${name}`);
      await download.saveAs(saved);
      const text = readFileSync(saved, 'utf8');
      const wantPortable = format === 'md' ? true : portable;
      const audience = wantPortable ? 'portable' : 'local-full';
      const expectMap = wantPortable ? EXPECTED_PORTABLE_STATUS : EXPECTED_LOCAL_STATUS;

      if (format === 'json') {
        const j = JSON.parse(text) as { audience: string; local_only: boolean; entries: Record<string, string>[] };
        assert.equal(j.audience, audience, 'JSON payload carries the requested audience');
        assert.equal(j.local_only, !wantPortable);
        assert.deepEqual(Object.fromEntries(j.entries.map((e) => [e.code, e.status])), { ...expectMap },
          'the downloaded JSON carries the exact code→status mapping');
      } else if (format === 'csv') {
        // A real RFC-4180 parser, not a split on commas: the artifact contains
        // embedded commas, quotes, and CRLFs by design, and a naive split would
        // report success on a file no spreadsheet could open.
        const rows = parse(text) as string[][];
        assert.equal(rows[0][20], 'export_audience');
        assert.equal(rows[0].length, 22, 'the downloaded CSV really is 22 columns');
        for (const r of rows.slice(1)) {
          assert.equal(r.length, 22, 'every downloaded row has the full field count');
          assert.equal(r[20], audience, 'every downloaded CSV row carries the requested audience');
          assert.equal(r[21], String(!wantPortable));
        }
        assert.deepEqual(Object.fromEntries(rows.slice(1).map((r) => [r[0], r[3]])), { ...expectMap },
          'the downloaded CSV carries the exact code→status mapping');
      } else if (format === 'html') {
        // Parsed by an actual browser, which is the only parser whose verdict
        // matters for an artifact whose job is to be opened in one.
        const view = await ctx.newPage();
        await view.goto(`file://${saved}`);   // real .html extension, so Chromium parses it
        await view.waitForSelector('tbody tr');
        assert.equal(await view.title(), `short registry — ${audience}`,
          'the downloaded HTML carries the requested audience in its title');
        assert.deepEqual(await domStatusMap(view), { ...expectMap },
          'the downloaded HTML carries the exact code→status mapping');
        await view.close();
      }
      // And the decisive one: local content is present exactly when it should be.
      const hasLocal = text.includes('/var/lib/short/short.db');
      assert.equal(hasLocal, !wantPortable,
        `${format}/${wantPortable ? 'portable' : 'local-full'}: the delivered BYTES match the requested audience`);
    }
  } finally { await ctx.close(); }
});

test('an induced export failure is flashed, not thrown', async () => {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(URL_BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector('.export-group');
    await page.route('**/api/export*', (route) => route.fulfill({
      status: 500, contentType: 'application/json',
      body: JSON.stringify({ error: 'boom', message: 'induced failure' }),
    }));
    await page.click('.export-group .btn-outline');
    await page.waitForSelector('.flash');
    const flash = await page.locator('.flash').innerText();
    assert.match(flash, /export failed: induced failure/,
      'the failure is surfaced in the flash bar, carrying the message the route returned');
    assert.deepEqual(errors, [], 'and no unhandled rejection reached the page');
  } finally { await ctx.close(); }
});
