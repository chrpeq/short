// Multi-format registry export — the read model, the audience filter, one
// renderer per format, and the dispatch entry point.
//
// Shape of this module: ONE read model (readExportRecord), ONE
// point where the sanitiser is applied (applyAudience), and ONE renderer per
// format. Every surface — CLI, HTTP, UI — calls generateExport() and nothing
// else, so no transport can drift from another.
//
// Markdown is deliberately NOT rendered here. `md` delegates to view.ts's
// exportRegistry() untouched: it is always sanitised, always active+retired,
// and its content contract is pinned byte-for-byte by the export tests.

import type { Db } from './sqlite.js';
import { hostnameShaped } from './rule.js';
import { EFFECTIVE_LAST_USED_SQL, EFFECTIVE_USAGE_SQL, latestClassByCode } from './read-model.js';
import { exportRegistry, portable, portableCode } from './view.js';

/** Envelope version for the JSON format. Bump only on a breaking shape change. */
export const EXPORT_SCHEMA_VERSION = 1;

export type ExportFormat = 'md' | 'csv' | 'html' | 'json';
export const EXPORT_FORMAT: readonly ExportFormat[] = ['md', 'csv', 'html', 'json'];
export const isExportFormat = (v: unknown): v is ExportFormat =>
  typeof v === 'string' && (EXPORT_FORMAT as readonly string[]).includes(v);

/** The audience axis — independent of format. */
export type ExportAudience = 'local-full' | 'portable';

export type ExportAlias = { phrase: string; weight: number; source: string };

/** The export record contract, schema version 1. Key order IS the contract
 * order: the CSV column order, the JSON key order, and the HTML column order
 * all derive from EXPORT_FIELD below, so the three formats cannot disagree. */
export type ExportRecord = {
  code: string;
  expansion: string;
  type: string;
  status: string;
  tier: string;
  layer: string;
  family_root: string | null;
  family_grammar_note: string | null;
  scope: string;
  standalone_only: boolean;
  definition: string | null;
  semantics: string | null;
  aliases: ExportAlias[];
  usage_count: number;
  usage_last_used: string | null;
  class: string | null;
  version: number;
  created_at: string;
  updated_at: string;
};

/** Contract order — 19 fields. Single source of truth for every renderer. */
export const EXPORT_FIELD = [
  'code', 'expansion', 'type', 'status', 'tier', 'layer',
  'family_root', 'family_grammar_note', 'scope', 'standalone_only',
  'definition', 'semantics', 'aliases', 'usage_count', 'usage_last_used',
  'class', 'version', 'created_at', 'updated_at',
] as const satisfies readonly (keyof ExportRecord)[];

/** The three trailing CSV provenance columns: the audience marker has to be
 * in-band, survive open-sort-resave, and not displace the header. */
export const EXPORT_META_FIELD = ['export_generated', 'export_audience', 'export_local_only'] as const;

/** `yymmdd-hhmmss`, matching view.ts's stamp. Deliberately re-declared rather
 * than imported: view.ts's markdown export is byte-frozen, so this module adds
 * no export to it. Computed once per export call and threaded to
 * every renderer, so one artifact never carries two stamps. */
export function exportStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ── the read model ─────────────────────────────────────────────────────

type EntryJoin = {
  id: number; code: string; expansion: string; definition: string | null;
  semantics: string | null; type: string; tier: string; layer: string;
  scope: string; status: string; standalone_only: number; version: number;
  created_at: string; updated_at: string;
  family_root: string | null; family_grammar_note: string | null;
  usage_total: number | null; usage_last_used: string | null;
};

/** The one read model behind every new format. Reads existing tables only — no
 * schema change. listRegistry() cannot serve this: it joins
 * aliases as a comma-string and omits the family grammar note and the usage
 * high-water mark, so the `aliases`, `family_grammar_note` and
 * `usage_last_used` fields of EXPORT_FIELD cannot be built from it.
 *
 * Record order matches listRegistry's (status, code length, code) so the export
 * and the UI present the registry in the same sequence; the HTML renderer's
 * stable sort preserves it as the tiebreak order. */
export function readExportRecord(db: Db): ExportRecord[] {
  const rows = db.prepare(
    `SELECT e.*, f.root_code AS family_root, f.grammar_note AS family_grammar_note,
       -- Both seats' usage, exactly as the registry and views count it.
       ${EFFECTIVE_USAGE_SQL} AS usage_total,
       ${EFFECTIVE_LAST_USED_SQL} AS usage_last_used
     FROM entry e LEFT JOIN family f ON f.id = e.family_id
     ORDER BY e.status, LENGTH(e.code), e.code`,
  ).all() as EntryJoin[];

  // One alias query for the whole set rather than one per entry: the contract
  // needs full {phrase, weight, source} objects (field 13), ordered by phrase.
  const aliasByEntry = new Map<number, ExportAlias[]>();
  const aliasRows = db.prepare(
    `SELECT entry_id, phrase, weight, source FROM alias ORDER BY phrase COLLATE NOCASE, phrase`,
  ).all() as { entry_id: number; phrase: string; weight: number; source: string }[];
  for (const a of aliasRows) {
    const list = aliasByEntry.get(a.entry_id);
    const alias: ExportAlias = { phrase: a.phrase, weight: a.weight, source: a.source };
    if (list) list.push(alias); else aliasByEntry.set(a.entry_id, [alias]);
  }

  const classByCode = latestClassByCode(db);
  return rows.map((r) => ({
    code: r.code,
    expansion: r.expansion,
    type: r.type,
    status: r.status,
    tier: r.tier,
    layer: r.layer,
    family_root: r.family_root,
    family_grammar_note: r.family_grammar_note,
    scope: r.scope,
    standalone_only: !!r.standalone_only,
    definition: r.definition,
    semantics: r.semantics,
    aliases: aliasByEntry.get(r.id) ?? [],
    // SUM over no usage rows is NULL; zero is the true value, and a mixed
    // null/integer column sorts differently in every consumer.
    usage_count: r.usage_total ?? 0,
    usage_last_used: r.usage_last_used,
    // Field 16 — exactly latestClass(): case-insensitive code match across all
    // candidate meanings, tested_at DESC then id DESC, first row — read once
    // for the whole set (read-model.ts).
    class: classByCode.get(r.code.toLowerCase()) ?? null,
    version: r.version,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

// ── the audience filter (the single sanitiser application point) ───────

/** Fields carrying a code, defended by portableCode() exactly as the markdown
 * export defends its code column: a value failing the write-time grammar
 * renders as `[invalid code]` rather than escaping through a row inserted
 * around the API. */
const CODE_FIELD = ['code', 'family_root'] as const;

/** Every string-bearing field of the contract. The three non-string fields —
 * standalone_only, usage_count, version — hold no authored content and are not
 * passed through a string sanitiser; the leak tests scope their proof to
 * string-bearing fields for the same reason.
 *
 * The five closed-domain enums (type, status, tier, layer, class) are included
 * for completeness of "every emitted field"; the sanitiser is a no-op on them
 * by construction, since their domains contain no slash, colon, or equals. */
const STRING_FIELD = [
  'expansion', 'type', 'status', 'tier', 'layer', 'family_grammar_note',
  'scope', 'definition', 'semantics', 'usage_last_used', 'class',
  'created_at', 'updated_at',
] as const satisfies readonly (keyof ExportRecord)[];

const scrub = (v: string | null): string | null => (v === null ? null : portable(v));

/** THE sanitiser application point. Applied to the record set, before
 * any renderer runs, so the three new formats cannot disagree about what
 * portable means and no renderer can forget to call it.
 *
 * `portable()` and `portableCode()` are consumed exactly as they stand: they
 * are shared with the markdown export whose contract is pinned byte-for-byte, so softening either would silently rewrite the codebook.
 *
 * KNOWN, DELIBERATE CONSEQUENCE — portable timestamps lose their time. The
 * sanitiser treats any token with two or more colons as an IPv6 literal, so
 * `2026-09-01 05:01:32` truncates to `2026-09-01 [local path]` in portable mode.
 * The date survives; the clock time does not. This is kept rather than carved
 * out because created_at/updated_at are NOT guaranteed machine-generated: rows
 * can be inserted around the API with raw SQL — which is exactly why the export
 * carries its own code defence — and an exempted field is an unguarded channel.
 * Over-scrubbing a timestamp beats leaking a path, which is the sanitiser's
 * stated failure direction. Local-full output, the mode the owner actually
 * uses, is unaffected. */
export function applyAudience(records: ExportRecord[], audience: ExportAudience): ExportRecord[] {
  if (audience === 'local-full') return records;
  return records.map((r) => {
    const out: ExportRecord = { ...r };
    for (const f of CODE_FIELD) {
      const v = out[f];
      if (v !== null) (out[f] as string) = portableCode(v);
    }
    for (const f of STRING_FIELD) (out[f] as string | null) = scrub(out[f]);
    out.aliases = r.aliases.map((a) => ({
      phrase: portable(a.phrase),
      weight: a.weight,
      source: portable(a.source),
    }));
    // A local-hostname entry may describe the machine in terms that do not
    // contain its hostname. Its code is therefore a sensitivity label:
    // retain a structurally valid redacted row, but remove every free-text
    // machine description from every portable format.
    if (hostnameShaped(r.code)) {
      out.expansion = '[machine-local entry]';
      out.family_root = null;
      out.family_grammar_note = null;
      out.scope = '[machine-local entry]';
      out.definition = null;
      out.semantics = null;
      out.aliases = [];
    }
    return out;
  });
}

// ── Shared field rendering ───────────────────────────────────────────────────

/** Declared domain order for the five enums — the HTML sort uses these ranks,
 * never alphabetical order (the format contract's typed-sort table). */
export const DOMAIN_ORDER: Record<string, readonly string[]> = {
  status: ['active', 'candidate', 'reserved', 'retired'],
  type: ['expansion', 'term', 'directive'],
  tier: ['premium', 'scarce', 'standard', 'tail'],
  layer: ['native', 'core', 'personal', 'domain'],
  class: ['A', 'B', 'C', 'D', 'X'],
};

/** How each contract field sorts and renders. One table, consulted by every
 * renderer, so the three formats cannot disagree about a field's kind. */
type FieldKind = 'string' | 'enum' | 'integer' | 'boolean' | 'datetime' | 'alias';
const FIELD_KIND: Record<(typeof EXPORT_FIELD)[number], FieldKind> = {
  code: 'string', expansion: 'string', type: 'enum', status: 'enum', tier: 'enum',
  layer: 'enum', family_root: 'string', family_grammar_note: 'string', scope: 'string',
  standalone_only: 'boolean', definition: 'string', semantics: 'string', aliases: 'alias',
  usage_count: 'integer', usage_last_used: 'datetime', class: 'enum', version: 'integer',
  created_at: 'datetime', updated_at: 'datetime',
};

/** Column headings for the HTML table. */
const FIELD_LABEL: Record<(typeof EXPORT_FIELD)[number], string> = {
  code: 'Code', expansion: 'Expansion', type: 'Type', status: 'Status', tier: 'Tier',
  layer: 'Layer', family_root: 'Family', family_grammar_note: 'Family grammar',
  scope: 'Scope', standalone_only: 'Alone', definition: 'Definition',
  semantics: 'Semantics', aliases: 'Aliases', usage_count: 'Uses',
  usage_last_used: 'Last used', class: 'Class', version: 'Ver',
  created_at: 'Created', updated_at: 'Updated',
};

/** Fields the HTML search box matches (the format contract names these eight). */
const SEARCH_FIELD = [
  'code', 'expansion', 'definition', 'semantics', 'aliases',
  'family_root', 'family_grammar_note', 'scope',
] as const satisfies readonly (keyof ExportRecord)[];

/** The four HTML filter controls. */
export const FILTER_FIELD = ['status', 'type', 'tier', 'layer'] as const;

const localOnly = (a: ExportAudience): boolean => a === 'local-full';

/** CSV/HTML flatten aliases to phrases; JSON keeps the full objects. */
const aliasPhrase = (a: ExportAlias[]): string => a.map((x) => x.phrase).join('; ');

// ── the CSV renderer ───────────────────────────────────────────────────

const csvQuote = (v: string): string => `"${v.replace(/"/g, '""')}"`;

/** RFC-4180: a field containing a comma, a double quote, CR, or LF is quoted,
 * with inner quotes doubled. */
const csvNeedsQuote = (v: string): boolean => /[",\r\n]/.test(v);

/** Spreadsheet formula guard. Triggers on LEADING WHITESPACE as well as a dangerous
 * first non-whitespace character, because spreadsheet readers trim before
 * evaluating — " =SUM(1,2)" is still a formula to Excel. A value already
 * beginning with an apostrophe is not a formula risk and is left unguarded
 * (its indistinguishability from a guarded value is a stated consequence: JSON
 * is the format that carries every value unmutated). */
export function csvNeedsGuard(v: string): boolean {
  if (v === '') return false;
  if (/^\s/.test(v)) return true;
  return /^[=+\-@]/.test(v);
}

/** One CSV cell: guard first, then quote. A guarded value is ALWAYS quoted, so
 * the apostrophe can never be confused with a quoting artefact. */
export function csvCell(v: string): string {
  if (csvNeedsGuard(v)) return csvQuote(`'${v}`);
  return csvNeedsQuote(v) ? csvQuote(v) : v;
}

/** Contract value → CSV text. Null is an EMPTY field, never the word "null". */
function csvValue(r: ExportRecord, f: (typeof EXPORT_FIELD)[number]): string {
  const v = r[f];
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return aliasPhrase(v);
  return v;
}

/** CSV — 22 columns, header on line 1, no preamble of any kind, CRLF line
 * breaks. The audience marker rides in the three trailing export_* columns,
 * constant on every row: in band, survives open-sort-resave, and does
 * not displace the header (which is the whole point of the format). */
export function renderCsv(
  records: ExportRecord[], audience: ExportAudience, stamp: string,
): string {
  const meta = [stamp, audience, String(localOnly(audience))];
  const lines: string[] = [
    [...EXPORT_FIELD, ...EXPORT_META_FIELD].map(csvCell).join(','),
  ];
  for (const r of records) {
    lines.push([...EXPORT_FIELD.map((f) => csvValue(r, f)), ...meta].map(csvCell).join(','));
  }
  // Empty registry: the marker lives only on rows, so a zero-entry file would
  // name export_audience in the header and supply no value. One metadata-only
  // row fixes that — 19 empty record fields, three populated export_* fields.
  // An empty `code` is unambiguously not an entry (code is never null).
  if (!records.length) {
    lines.push([...EXPORT_FIELD.map(() => ''), ...meta].map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

// ── the JSON renderer ──────────────────────────────────────────────────

/** JSON — a versioned envelope object, not a bare array, so the audience marker
 * is structural. This is the format responsible for EXACTNESS: no
 * formula guard, no alias flattening, nothing mutated. */
export function renderJson(
  records: ExportRecord[], audience: ExportAudience, stamp: string,
): string {
  const entries = records.map((r) => {
    const e: Record<string, unknown> = {};
    for (const f of EXPORT_FIELD) e[f] = r[f];   // contract key order
    return e;
  });
  return `${JSON.stringify({
    schema_version: EXPORT_SCHEMA_VERSION,
    generated: stamp,
    audience,
    local_only: localOnly(audience),
    entry_count: entries.length,
    entries,
  }, null, 2)}\n`;
}

// ── the HTML renderer ──────────────────────────────────────────────────

/** Escapes for BOTH text nodes and attribute values — every record-derived
 * character that could change the parse is encoded, in both audiences.
 * Portable mode's sanitiser incidentally prevents markup surviving; local-full
 * is exactly where that accidental defence disappears, and local-full is the
 * mode the owner will actually use. */
export function htmlEscape(v: string): string {
  return v
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Length-prefixed, sign-aware numeric key. A fixed-width zero pad cannot work:
 * it silently inverts the order once a value exceeds the pad width
 * (1000000000000 would sort before 999999999999) and has no representation for
 * a negative at all. Neither bound is hypothetical — `usage.count` and
 * `entry.version` are plain INTEGER columns with no CHECK constraint, and rows
 * can be inserted around the API with raw SQL, which is the same threat model
 * the export's code defence exists for.
 *
 * Encoding: non-negatives are `1` + a two-digit digit-count + the digits, so
 * longer numbers sort after shorter ones and equal-length numbers compare
 * digit-wise. Negatives are `0` + the COMPLEMENT of the digit-count + the
 * nine's-complement of the digits, which reverses both orderings so that a
 * larger magnitude sorts earlier. Every negative therefore precedes every
 * non-negative, and the whole domain orders numerically under one plain string
 * comparison — which is what keeps the page's script data-free. */
export function numericSortKey(n: number): string {
  if (!Number.isFinite(n)) return '1000';                 // sorts with 0; never throws
  const i = Math.trunc(n);
  const digits = String(Math.abs(i));
  const len = String(digits.length).padStart(2, '0');
  if (i >= 0) return `1${len}${digits}`;
  const invLen = String(99 - digits.length).padStart(2, '0');
  const invDigits = digits.replace(/\d/g, (d) => String(9 - Number(d)));
  return `0${invLen}${invDigits}`;
}

/** Sort key normalisation. Every kind is reduced to a string that sorts
 * correctly under a single plain comparison, so the page's script needs no
 * per-column type knowledge — and therefore no record data — to sort correctly.
 * The typed ordering the contract requires is baked in HERE, at render time. */
function sortKey(r: ExportRecord, f: (typeof EXPORT_FIELD)[number]): string {
  const v = r[f];
  switch (FIELD_KIND[f]) {
    case 'integer': return numericSortKey(v as number);
    case 'boolean': return (v as boolean) ? '1' : '0';
    case 'enum': {
      const order = DOMAIN_ORDER[f] ?? [];
      const i = v === null ? -1 : order.indexOf(String(v));
      return i < 0 ? '9' : String(i);            // declared order, never alphabetical
    }
    case 'datetime': return v === null ? '' : String(v);   // YYYY-MM-DD… sorts chronologically
    case 'alias': return aliasPhrase(v as ExportAlias[]).toLowerCase();
    default: return v === null ? '' : String(v).toLowerCase();
  }
}

/** Display text for an HTML cell. Null renders as an em dash; a true boolean as
 * the alone-position bolt; a false boolean as nothing. */
function htmlValue(r: ExportRecord, f: (typeof EXPORT_FIELD)[number]): string {
  const v = r[f];
  if (v === null) return '—';
  if (typeof v === 'boolean') return v ? '⚡' : '';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    return v.length
      ? v.map((a) => `${a.phrase} (${a.weight}, ${a.source})`).join('; ')
      : '—';
  }
  return v;
}

const isNullField = (r: ExportRecord, f: (typeof EXPORT_FIELD)[number]): boolean =>
  r[f] === null || (FIELD_KIND[f] === 'alias' && (r[f] as ExportAlias[]).length === 0);

/** The searchable haystack for one row — the eight fields the format contract
 * names, lowercased. Record-derived, so it is sanitised in portable mode like
 * every other emitted value (the leak test inspects attributes, not just text
 * nodes). */
function searchHaystack(r: ExportRecord): string {
  return SEARCH_FIELD
    .map((f) => (f === 'aliases' ? aliasPhrase(r.aliases) : (r[f] ?? '')))
    .join(' ').toLowerCase();
}

const HTML_STYLE = `
:root{--bg:#fff;--fg:#1a1d21;--mut:#5c6470;--line:#dfe3e8;--head:#f4f6f8;--bar:#3d7dd8;--barbg:#e6ebf1;--warn:#8a3b12;--warnbg:#fdf1e7;--ok:#1f5c3d;--okbg:#eaf5ef}
*{box-sizing:border-box}
body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:13px/1.45 ui-sans-serif,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
h1{margin:0 0 4px;font-size:19px}
.sub{color:var(--mut);margin:0 0 14px}
.banner{border:1px solid;border-radius:6px;padding:9px 12px;margin:0 0 14px;font-weight:600}
.banner.local{color:var(--warn);background:var(--warnbg);border-color:#e8c3a6}
.banner.portable{color:var(--ok);background:var(--okbg);border-color:#b8ddc8}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 12px}
.controls input,.controls select{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:5px;background:var(--bg);color:var(--fg)}
.controls input[type=search]{min-width:260px}
.count{color:var(--mut)}
.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:6px}
table{border-collapse:collapse;width:100%;font-size:12px}
th,td{text-align:left;padding:6px 9px;border-bottom:1px solid var(--line);vertical-align:top}
th{background:var(--head);position:sticky;top:0;cursor:pointer;white-space:nowrap;user-select:none}
th .arrow{color:var(--mut);font-size:10px}
td.null{color:var(--mut)}
td.wide{max-width:34ch;overflow-wrap:anywhere}
.bar{display:inline-block;width:64px;height:7px;background:var(--barbg);border-radius:4px;overflow:hidden;vertical-align:middle;margin-left:6px}
.bar i{display:block;height:100%;background:var(--bar)}
.num{white-space:nowrap}
tr[hidden]{display:none}
@media print{
  .controls{display:none}
  th{cursor:auto;position:static}
  th .arrow{display:none}
  thead{display:table-header-group}
  tr{page-break-inside:avoid}
  body{background:#fff;color:#000;padding:0}
  td,th{white-space:normal;overflow-wrap:anywhere;max-width:none}
  .wrap{overflow:visible;border:0}
}`;

// Fixed, data-free interaction logic. It reads only attributes the
// renderer wrote — a normalised sort key, a null flag, four enum values, and a
// lowercased search haystack — so no record value ever enters a script element,
// and a `</script>` sequence in a field has no channel to reach.
const HTML_SCRIPT = `
(function(){
  var rows=[].slice.call(document.querySelectorAll('tbody tr'));
  var q=document.getElementById('q');
  var count=document.getElementById('count');
  var sels=[].slice.call(document.querySelectorAll('.controls select[data-col]'));
  var sortCol=null,sortDir=1;
  function apply(){
    var term=(q.value||'').trim().toLowerCase();
    var shown=0;
    rows.forEach(function(tr){
      var ok=!term||(tr.getAttribute('data-s')||'').indexOf(term)>-1;
      if(ok){for(var i=0;i<sels.length;i++){var s=sels[i];if(s.value&&tr.getAttribute('data-'+s.getAttribute('data-col'))!==s.value){ok=false;break}}}
      tr.hidden=!ok; if(ok)shown++;
    });
    count.textContent=shown+' of '+rows.length+' entries';
  }
  function sortBy(i,th){
    if(sortCol===i){sortDir=-sortDir}else{sortCol=i;sortDir=1}
    [].forEach.call(document.querySelectorAll('th .arrow'),function(a){a.textContent=''});
    th.querySelector('.arrow').textContent=sortDir>0?'▲':'▼';
    var body=document.querySelector('tbody');
    rows.sort(function(a,b){
      var ca=a.children[i],cb=b.children[i];
      var na=ca.hasAttribute('data-n'),nb=cb.hasAttribute('data-n');
      if(na!==nb)return na?1:-1;            // null last in BOTH directions
      if(na&&nb)return 0;
      var ka=ca.getAttribute('data-k')||'',kb=cb.getAttribute('data-k')||'';
      return ka<kb?-sortDir:ka>kb?sortDir:0;
    });
    rows.forEach(function(tr){body.appendChild(tr)});
  }
  [].forEach.call(document.querySelectorAll('th'),function(th,i){th.addEventListener('click',function(){sortBy(i,th)})});
  q.addEventListener('input',apply);
  sels.forEach(function(s){s.addEventListener('change',apply)});
  apply();
})();`;

/** HTML — one self-contained document. No CDN, no external stylesheet, font, or
 * script: it has to open from a file path with no network and no running
 * service. */
export function renderHtml(
  records: ExportRecord[], audience: ExportAudience, stamp: string,
): string {
  const local = localOnly(audience);
  const title = `short registry — ${audience}`;
  const banner = local
    ? 'LOCAL-FULL — this file contains machine-local content. Not for external sharing.'
    : 'PORTABLE — sanitised for external sharing.';
  const maxUsage = records.reduce((m, r) => Math.max(m, r.usage_count), 0);

  const head = EXPORT_FIELD
    .map((f) => `<th title="${htmlEscape(f)}">${htmlEscape(FIELD_LABEL[f])} <span class="arrow"></span></th>`)
    .join('');

  const filters = FILTER_FIELD.map((f) => {
    // Options are the DECLARED domain, not the values present, so the control
    // set is fixed markup rather than record-derived content.
    const opts = (DOMAIN_ORDER[f] ?? [])
      .map((v) => `<option value="${htmlEscape(v)}">${htmlEscape(v)}</option>`).join('');
    return `<select data-col="${htmlEscape(f)}" aria-label="${htmlEscape(FIELD_LABEL[f])} filter">`
      + `<option value="">${htmlEscape(FIELD_LABEL[f])}: all</option>${opts}</select>`;
  }).join('');

  const body = records.map((r) => {
    const attrs = FILTER_FIELD
      .map((f) => ` data-${f}="${htmlEscape(String(r[f]))}"`).join('');
    const cells = EXPORT_FIELD.map((f) => {
      const nul = isNullField(r, f);
      const kind = FIELD_KIND[f];
      // One class list per cell — built once, so the usage column cannot emit a
      // second class attribute that silently shadows the first.
      const cls = [
        nul ? 'null' : '',
        kind === 'string' || kind === 'alias' ? 'wide' : '',
        kind === 'integer' ? 'num' : '',
      ].filter(Boolean).join(' ');
      const attr = `${cls ? ` class="${cls}"` : ''} data-k="${htmlEscape(sortKey(r, f))}"${nul ? ' data-n=""' : ''}`;
      if (f === 'usage_count') {
        // Usage shows the integer AND a bar scaled linearly to the set maximum. Every
        // bar is empty when that maximum is 0.
        const pct = maxUsage > 0 ? Math.round((r.usage_count / maxUsage) * 100) : 0;
        return `<td${attr}><span>${r.usage_count}</span>`
          + `<span class="bar"><i style="width:${pct}%"></i></span></td>`;
      }
      return `<td${attr}>${htmlEscape(htmlValue(r, f))}</td>`;
    }).join('');
    return `<tr data-s="${htmlEscape(searchHaystack(r))}"${attrs}>${cells}</tr>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${htmlEscape(title)}</title>
<style>${HTML_STYLE}</style>
</head>
<body>
<h1>${htmlEscape(title)}</h1>
<p class="sub">Generated ${htmlEscape(stamp)} · ${records.length} entries · schema version ${EXPORT_SCHEMA_VERSION}</p>
<div class="banner ${local ? 'local' : 'portable'}">${htmlEscape(banner)}</div>
<div class="controls">
<input type="search" id="q" placeholder="Search code, expansion, definition, semantics, aliases, family, scope…" aria-label="Search">
${filters}
<span class="count" id="count"></span>
</div>
<div class="wrap"><table><thead><tr>${head}</tr></thead>
<tbody>
${body}
</tbody></table></div>
<script>${HTML_SCRIPT}</script>
</body>
</html>
`;
}

// ── the format dispatch entry point ────────────────────────────────────

export const EXPORT_CONTENT_TYPE: Record<ExportFormat, string> = {
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
};

/** The message every surface uses when a format is rejected — one wording, so
 * the CLI and the API cannot disagree about what is valid. */
export const INVALID_FORMAT_MESSAGE =
  `invalid format — valid formats are ${EXPORT_FORMAT.join(', ')}`;
export const INVALID_PORTABLE_MESSAGE =
  'invalid portable value — use 1, true, 0, or false';

/** Format parsing shared by the CLI and the API. Only an ABSENT parameter
 * defaults to `md`. A supplied-but-empty value (`?format=`) is a supplied
 * value and is rejected, because the grammar permits defaults only when the
 * parameter is not there at all — the caller turns null into a non-zero exit or
 * a 400, never a silent fallback. Callers must therefore preserve the
 * absent-versus-empty distinction: `URLSearchParams.get` returns null for
 * absent and '' for empty, and those must not be collapsed. */
export function parseExportFormat(v: unknown): ExportFormat | null {
  if (v === undefined || v === null) return 'md';
  return isExportFormat(v) ? v : null;
}

/** Audience parsing. `1`/`true` enable, `0`/`false` disable, ABSENT disables;
 * every other supplied value — including the empty string — is null so the
 * caller rejects it. Defaulting an empty `?portable=` to false would hand back
 * local-full content to a caller whose request was malformed. */
export function parseExportPortable(v: unknown): boolean | null {
  if (v === undefined || v === null) return false;
  if (v === true || v === '1' || v === 'true') return true;
  if (v === false || v === '0' || v === 'false') return false;
  return null;
}

/** The legacy filename date basis. The existing export route derives its
 * markdown filename from `new Date().toISOString()` — that is UTC, not local
 * time. That filename is pinned, and local time can run many hours ahead of
 * UTC, so switching markdown to a local basis would rename the file for part
 * of the owner's day. Markdown keeps UTC; see generateExport. */
export function utcDateStamp(d = new Date()): string {
  return d.toISOString().slice(2, 10).replace(/-/g, '');
}

/** Attachment filename per format and audience. Markdown keeps its existing
 * download name with no `-portable` suffix, even though it is always
 * sanitised — that name is pinned. */
export function exportFilename(
  format: ExportFormat, audience: ExportAudience, dateStamp: string,
): string {
  const suffix = format !== 'md' && audience === 'portable' ? '-portable' : '';
  return `short-registry-${dateStamp}${suffix}.${format}`;
}

export type ExportResult = {
  format: ExportFormat;
  audience: ExportAudience;
  body: string;
  contentType: string;
  filename: string;
};

/** THE export entry point. CLI, HTTP, and UI all arrive here and nowhere else,
 * so a transport cannot render a format its own way or select an audience the
 * core did not decide.
 *
 * `md` delegates to view.ts's exportRegistry() completely unchanged: it never
 * touches the read model, never sees the audience axis, and is always
 * sanitised. */
export function generateExport(
  db: Db,
  opts: { format?: ExportFormat; portable?: boolean; now?: Date } = {},
): ExportResult {
  const format = opts.format ?? 'md';
  // Markdown ignores the audience axis: there is no local-full markdown, so a
  // redundant --portable is accepted as a no-op rather than rejected.
  const audience: ExportAudience =
    format === 'md' ? 'portable' : (opts.portable ? 'portable' : 'local-full');
  const at = opts.now ?? new Date();
  const stamp = exportStamp(at);
  // Markdown's filename keeps its pinned UTC basis. The three new
  // formats use the local basis, so each new artifact is self-consistent: its
  // filename date always matches the date half of its own in-band stamp.
  const dateStamp = format === 'md' ? utcDateStamp(at) : stamp.slice(0, 6);

  let body: string;
  if (format === 'md') {
    body = exportRegistry(db);
  } else {
    // One read, one sanitiser application, then exactly one renderer.
    const records = applyAudience(readExportRecord(db), audience);
    body = format === 'csv' ? renderCsv(records, audience, stamp)
      : format === 'json' ? renderJson(records, audience, stamp)
        : renderHtml(records, audience, stamp);
  }

  return {
    format,
    audience,
    body,
    contentType: EXPORT_CONTENT_TYPE[format],
    filename: exportFilename(format, audience, dateStamp),
  };
}
