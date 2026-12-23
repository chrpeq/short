import { useEffect, useMemo, useRef, useState } from 'react';
import { Doc } from './Doc';
// The availability rule lives in the core so the UI and the guards cannot drift.
// Availability is decided by the core and travels with the entry detail, so
// the UI never assembles it from separate, independently-loading requests.
// Only the shared vocabulary is imported here.
import type { LifecycleAction } from '../../src/core/lifecycle-availability';

// Presentation-only UI over the short core API. Table behaviour: tri-state sort, multi-select column filters with search/select-all/clear/counts,
// global search AND-combined with filters, sticky header, empty state with reset).

type Row = {
  id: number; code: string; expansion: string; definition: string | null;
  semantics: string | null; type: string; tier: string; layer: string;
  status: string; standalone_only: number; family_root: string | null;
  usage_count: number | null; alias_list: string | null; class: string | null;
  version: number; updated_at: string;
};
type Detail = Row & {
  family: { root_code: string; grammar_note: string } | null;
  aliases: { phrase: string; source: string }[];
  usage: { count: number; last_used: string; source_tool: string }[];
  change_log: { old: string | null; new: string | null; reason: string; approved_by: string; at: string }[];
  /** Decided by the core against complete state — status, class, live premium
   * capacity, and meaning ownership together. Optional only to fail safe against an older
   * response shape, in which case no state transition is offered. */
  lifecycle?: {
    available: LifecycleAction[];
    unavailable: 'blocked-status' | 'class-x' | 'premium-cap' | 'invalid-meaning' | 'meaning-collision' | null;
    meaningConflicts: { code: string; expansion: string; relation: string }[];
    premiumStandaloneActive: number;
    premiumCap: number;
  };
};
type Candidate = {
  id: number; meaning: string; candidate_code: string; utility_score: number | null;
  component_scores: string | null; status: string; decided_by: string | null; created_at: string;
  kind: 'proposal' | 'sync_conflict'; payload: string | null;
  /** Labelled by the core from metadata the row already carries. */
  proposal_kind?: 'owner proposal' | 'scored proposal' | 'raw guess' | 'sync conflict';
};
type Stat = {
  entry: { active: number; reserved: number; retired: number; candidate: number };
  premiumUsed: number; premiumCap: number; alias: number; family: number; candidateOpen: number;
  usageTotal: number; keystrokesSaved: number; changeLogRows: number; deletionEvent: number;
};
type DeletionEvent = { id: number; code: string; actor: string; reason: string; at: string };
type Conflict = { meaning: string; source: string; class: string | null };

const api = {
  get: async (path: string) => {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`${r.status}`);
    return r.json();
  },
  post: async (path: string, body: unknown) => {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      // Keep the whole body: a lifecycle rejection carries the CURRENT
      // availability, which the panel uses to correct a stale control.
      const err = new Error(j.error ?? `${r.status}`) as Error & { body?: Record<string, unknown> };
      err.body = j;
      throw err;
    }
    return j;
  },
};

type SortDir = 'asc' | 'desc' | null;
const FILTER_COLS = ['type', 'tier', 'layer', 'status', 'class'] as const;
type FilterCol = (typeof FILTER_COLS)[number];

const colValue = (r: Row, c: FilterCol): string => (c === 'class' ? r.class ?? '—' : String(r[c] ?? '—'));

function Badge({ kind, value }: { kind: string; value: string }) {
  return <span className={`badge ${kind}-${value.replace(/\s/g, '')}`}>{value}</span>;
}

export const EXPORT_FORMAT_OPTION = [
  { value: 'md', label: 'md — codebook for an external AI chat' },
  { value: 'csv', label: 'csv — spreadsheet: sort, filter, pivot' },
  { value: 'html', label: 'html — self-contained review page' },
  { value: 'json', label: 'json — exact machine-readable form' },
] as const;
type ExportFormat = (typeof EXPORT_FORMAT_OPTION)[number]['value'];

// Registry download: fetches the core's export in the chosen format and
// audience and hands it to the browser as a file save. Failures surface through
// the app's flash bar.
//
// The filename comes from the response's content-disposition header rather than
// being recomputed here. The core already owns the naming contract — including
// markdown's legacy UTC date basis — and a second implementation in the client
// is exactly how the two would drift apart across a date boundary.
async function downloadExport(
  format: ExportFormat, wantPortable: boolean, notify: (m: string) => void,
): Promise<void> {
  try {
    const qs = new URLSearchParams({ format, portable: wantPortable ? '1' : '0' });
    const res = await fetch(`/api/export?${qs.toString()}`);
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { message?: string } | null;
      throw new Error(err?.message ?? `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') ?? '';
    const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `short-registry.${format}`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    notify(`export failed: ${(e as Error).message}`);
  }
}

// ── Column filter popover (multi-select, search, counts, quick toggles) ───────
function FilterPop(props: {
  values: [string, number][];
  active: Set<string> | undefined;
  onChange: (next: Set<string> | undefined) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) props.onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onClick); };
  }, [props]);

  const filterActive = props.active !== undefined;
  const shown = props.values.filter(([v]) => v.toLowerCase().includes(q.toLowerCase()));
  const checked = (v: string) => (props.active === undefined ? true : props.active.has(v));
  const toggle = (v: string) => {
    const all = props.values.map(([x]) => x);
    const cur = props.active === undefined ? new Set(all) : new Set(props.active);
    if (cur.has(v)) cur.delete(v); else cur.add(v);
    props.onChange(cur.size === all.length ? undefined : cur);
  };
  return (
    <div className="filter-pop" ref={ref}>
      <input placeholder="Search values…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <div className="quick">
        {filterActive ? (
          <>
            <button className="btn-outline" onClick={() => props.onChange(undefined)}>Select all</button>
            <button className="btn-outline" onClick={() => props.onChange(undefined)}>Clear</button>
          </>
        ) : (
          <button className="btn-outline" onClick={() => props.onChange(new Set())}>Unselect all</button>
        )}
      </div>
      <div className="list">
        {shown.map(([v, n]) => (
          <label key={v}>
            <input type="checkbox" checked={checked(v)} onChange={() => toggle(v)} />
            <span>{v}</span>
            <span className="vcount">{n}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

// ── Entry lifecycle (edit / retire / restore / delete) ────────────────────────
// Presentation only: the core owns the transition rules. Each action states its
// consequence before saving. Reasons are optional; ordinary edits save directly.
// Status/deletion actions still request exact-code confirmation, validated by
// the core, which reports a mismatch without changing the entry.
// LifecycleAction is imported from the shared core rule above — one definition,
// so the UI's action vocabulary cannot drift from the guards'.

const LIFECYCLE: Record<LifecycleAction, {
  label: string; verb: string; danger: boolean; consequence: (code: string, status: string) => string;
}> = {
  edit: {
    label: 'Edit', verb: 'Save changes', danger: false,
    consequence: (code, status) =>
      `Changes the wording of ${code} only. Its status stays ${status}, and the change is recorded against the entry. You can add a reason if useful.`,
  },
  retire: {
    label: 'Retire', verb: 'Retire', danger: false,
    consequence: (code) =>
      `${code} stops resolving. Its history is kept and the code stays blocked, so nobody can reassign it. You can restore it later.`,
  },
  restore: {
    label: 'Restore', verb: 'Restore', danger: false,
    consequence: (code) => `${code} becomes active again and resolves exactly as it did before.`,
  },
  delete: {
    label: 'Delete', verb: 'Delete permanently', danger: true,
    consequence: (code) =>
      `Permanently removes ${code} — the entry, its aliases, its usage counts and its history. Only a record of the code, who deleted it, why, and when is kept. This cannot be undone, and ${code} may then be free for someone to reassign.`,
  },
};

type Advisory = {
  spelling: { field: string; word: string }[];
  nearCode: { code: string; expansion: string; relation: string }[];
  nearMeaning: { code: string; expansion: string; shared: string[] }[];
};

function AdvisoryNote({ advice }: { advice: Advisory | null }) {
  if (!advice) return null;
  const items = [
    ...advice.spelling.map((s) => <>Spelling? <b>{s.word}</b> ({s.field})</>),
    ...advice.nearCode.map((n) => <>Near code <b className="mono">{n.code}</b> = {n.expansion} ({n.relation})</>),
    ...advice.nearMeaning.map((n) => <>Similar meaning <b className="mono">{n.code}</b> = {n.expansion} (shares {n.shared.join(', ')})</>),
  ];
  if (!items.length) return null;
  return (
    <div className="note advisory" aria-live="polite">
      Advice only — saving is not affected.
      <ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
    </div>
  );
}

function Manage({ entry, onDone, onStale, onGone, notify }: {
  entry: Detail;
  onDone: (action: LifecycleAction, code: string) => void | Promise<void>;
  /** Re-read the entry after a rejection, so the panel reflects reality. */
  onStale: (code: string) => void;
  /** The entry no longer exists — nothing here describes anything real. */
  onGone: (code: string) => void;
  notify: (m: string) => void;
}) {
  const [action, setAction] = useState<LifecycleAction | null>('edit');
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState('');
  const [patch, setPatch] = useState({ expansion: entry.expansion, definition: entry.definition ?? '', semantics: entry.semantics ?? '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [advice, setAdvice] = useState<Advisory | null>(null);
  // Spelling and near-neighbour advice for the wording in the edit form —
  // advisory only: it never blocks Save and never changes the text.
  useEffect(() => {
    if (action !== 'edit') { setAdvice(null); return; }
    const t = setTimeout(() => {
      const p = new URLSearchParams({ code: entry.code, expansion: patch.expansion });
      if (patch.definition) p.set('definition', patch.definition);
      if (patch.semantics) p.set('semantics', patch.semantics);
      api.get(`/api/advisory?${p}`).then(setAdvice).catch(() => setAdvice(null));
    }, 350);
    return () => clearTimeout(t);
  }, [action, entry.code, patch.expansion, patch.definition, patch.semantics]);
  // A rejection carries the availability that was true at the moment of
  // refusal. It is applied to what is RENDERED immediately and synchronously —
  // waiting for the re-fetch would leave an impossible control on screen for
  // as long as that request takes, and forever if it fails. Cleared whenever
  // fresh detail arrives, so server truth wins as soon as it is available.
  const [override, setOverride] = useState<Detail['lifecycle'] | null>(null);
  // Fresh detail supersedes any rejection correction, and re-seeds the edit
  // form: a patch built from an older read would otherwise turn fields the
  // owner never touched into stale overwrites of someone else's change.
  useEffect(() => {
    setOverride(null);
    setPatch({ expansion: entry.expansion, definition: entry.definition ?? '', semantics: entry.semantics ?? '' });
  }, [entry]);

  const open = (a: LifecycleAction) => {
    setAction(a); setReason(''); setConfirm(''); setError('');
    setPatch({ expansion: entry.expansion, definition: entry.definition ?? '', semantics: entry.semantics ?? '' });
  };
  const close = () => { setAction(null); setError(''); };

  // Availability comes from the shared core rule, so an action the guards would
  // reject is never rendered at all.
  // Straight from the core, with any rejection correction applied on top.
  // Missing (older response) fails safe to content actions only — never an
  // offered transition the core would refuse.
  const current = override ?? entry.lifecycle;
  const available = current?.available ?? ['edit', 'delete'];
  const blocked = current?.unavailable ?? null;

  const submit = async () => {
    if (!action) return;
    setBusy(true); setError('');
    try {
      const body: Record<string, unknown> = { action, reason, approved_by: 'owner (ui)' };
      if (action !== 'edit') body.confirm = confirm;
      if (action === 'edit') {
        // The version this form was built from. The core applies the edit only
        // if the entry is still at it, so a form left open cannot revert a
        // change made from another surface in the meantime.
        body.expected_version = entry.version;
        const p: Record<string, string> = {};
        if (patch.expansion !== entry.expansion) p.expansion = patch.expansion;
        if (patch.definition !== (entry.definition ?? '')) p.definition = patch.definition;
        if (patch.semantics !== (entry.semantics ?? '')) p.semantics = patch.semantics;
        body.patch = p;
      }
      await api.post(`/api/entry/${encodeURIComponent(entry.code)}/lifecycle`, body);
      notify(`${action === 'edit' ? 'edited' : `${action}d`} · ${entry.code}`);
      if (action !== 'edit') close();
      await onDone(action, entry.code);
      setReason('');
    } catch (e) {
      // The core's message names the code and says exactly what was wrong.
      setError((e as Error).message);
      // A rejection can mean this panel's view is stale — another surface may
      // have changed status or taken the last premium slot since it loaded.
      // The error carries current availability: if the action we just tried is
      // no longer possible, close its form so the dead-end control goes away,
      // and re-read the entry so the button set and guidance are correct.
      const body = (e as { body?: { lifecycle?: Detail['lifecycle'] | null } }).body;
      if (body && 'lifecycle' in body) {
        if (body.lifecycle === null) {
          // The entry is gone — deleted from another surface while this drawer
          // was open. Withholding its buttons is not enough: every field still
          // on screen describes a record that no longer exists, including its
          // content and change history. Close it here and now, synchronously,
          // rather than waiting on a re-fetch that will only 404.
          setAction(null);
          onGone(entry.code);
          return;
        }
        // Present-and-non-null: the entry still exists, with a corrected view
        // of what is possible for it.
        const fresh = body.lifecycle;
        if (fresh) {
          setOverride(fresh);
          if (!fresh.available.includes(action)) setAction(null);
          onStale(entry.code);   // refresh full detail too; rendering is already correct
        }
      }
      // A stale edit must never be retried as-is: the patch was written against
      // content that has since changed. Close the form so the refreshed entry
      // re-seeds it, and say plainly that the change was not applied.
      if ((e as { body?: { kind?: string } }).body?.kind === 'stale_version') {
        setAction(null);
        notify(`not saved · ${entry.code} changed elsewhere — reopen Edit and reapply`);
        onStale(entry.code);
      }
    } finally {
      setBusy(false);
    }
  };

  const cfg = action ? LIFECYCLE[action] : null;
  return (
    <section className="manage" aria-label={`Manage entry ${entry.code}`}>
      <h3>Manage</h3>
      {blocked === 'blocked-status' && (
        <div className="note">
          <b className="mono">{entry.code}</b> is {entry.status}, so it already blocks the code from being assigned — there is
          nothing to retire. Deleting it is what releases the code.
        </div>
      )}
      {blocked === 'class-x' && (
        <div className="note warn">
          <b className="mono">{entry.code}</b> is benchmark class X — the code was found ambiguous, so it cannot be restored to
          active use. Re-benchmark it if you believe that verdict is out of date.
        </div>
      )}
      {blocked === 'premium-cap' && (
        <div className="note warn">
          <b className="mono">{entry.code}</b> is a single-character code, and all {entry.lifecycle?.premiumCap} premium slots
          are currently in use. Restoring it would need a slot back — retire another single-character code first, then return here.
        </div>
      )}
      {blocked === 'meaning-collision' && (
        <div className="note warn">
          <b className="mono">{entry.code}</b> cannot be restored because{' '}
          {(current?.meaningConflicts ?? []).map((conflict, index) => (
            <span key={conflict.code}>{index > 0 ? ', ' : ''}<b className="mono">{conflict.code}</b> ({conflict.expansion})</span>
          ))}
          {' '}already owns the same normalized words. Reuse the active code, or explicitly place deliberate variants in one family.
        </div>
      )}
      {blocked === 'invalid-meaning' && (
        <div className="note warn">
          <b className="mono">{entry.code}</b> cannot be restored because its expansion contains no letter or number.
          Edit the expansion to meaningful words first.
        </div>
      )}
      <div className="manage-actions">
        {available.map((a) => (
          <button
            key={a}
            className={LIFECYCLE[a].danger ? 'btn-danger' : 'btn-outline'}
            aria-expanded={action === a}
            onClick={() => (action === a ? close() : open(a))}
          >
            {LIFECYCLE[a].label}
          </button>
        ))}
      </div>

      {action && cfg && (
        <div
          className={`manage-form ${cfg.danger ? 'danger' : ''}`}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.stopPropagation(); close(); }
            if (action === 'edit' && e.key === 'Enter' && e.target instanceof HTMLInputElement) {
              e.preventDefault(); void submit();
            }
          }}
        >
          <p id={`consequence-${action}`} className="consequence">{cfg.consequence(entry.code, entry.status)}</p>

          {action === 'edit' && (
            <>
              <label htmlFor="edit-expansion">Expansion</label>
              <input
                id="edit-expansion" type="text" value={patch.expansion} autoFocus
                onChange={(e) => setPatch({ ...patch, expansion: e.target.value })}
              />
              <label htmlFor="edit-definition">Definition{entry.type === 'term' ? ' (required for a term)' : ''}</label>
              <textarea
                id="edit-definition" rows={2} value={patch.definition}
                onChange={(e) => setPatch({ ...patch, definition: e.target.value })}
              />
              <label htmlFor="edit-semantics">Semantics{entry.type === 'directive' ? ' (required for a directive)' : ''}</label>
              <textarea
                id="edit-semantics" rows={2} value={patch.semantics}
                onChange={(e) => setPatch({ ...patch, semantics: e.target.value })}
              />
              <AdvisoryNote advice={advice} />
            </>
          )}

          <label htmlFor="lifecycle-reason">Reason (optional)</label>
          <input
            id="lifecycle-reason" type="text" value={reason} autoFocus={action !== 'edit'}
            placeholder="Add a note if useful"
            onChange={(e) => setReason(e.target.value)}
          />

          {action !== 'edit' && (
            <>
              <label htmlFor="lifecycle-confirm">Confirm — type <b className="mono">{entry.code}</b> exactly</label>
              <input
                id="lifecycle-confirm" type="text" value={confirm} className="mono"
                aria-describedby={`consequence-${action}`}
                placeholder={entry.code}
                onChange={(e) => setConfirm(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }}
              />
            </>
          )}

          {error && <div className="note warn" role="alert">{error}</div>}

          <div className="manage-submit">
            <button className={cfg.danger ? 'btn-danger' : 'btn-primary'} disabled={busy} onClick={() => void submit()}>
              {busy ? 'Working…' : cfg.verb}
            </button>
            <button className="btn-outline" onClick={close}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}

// ── Registry tab ──────────────────────────────────────────────────────────────
function Registry({ notify }: { notify: (m: string) => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [search, setSearch] = useState('');
  const [sortCol, setSortCol] = useState<string | null>('code');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [colFilters, setColFilters] = useState<Partial<Record<FilterCol, Set<string>>>>({});
  const [openFilter, setOpenFilter] = useState<FilterCol | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [stat, setStat] = useState<Stat | null>(null);
  const [deletions, setDeletions] = useState<DeletionEvent[]>([]);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('md');
  const [exportPortable, setExportPortable] = useState(false);

  // Markdown ignores the audience axis (there is no local-full markdown), so the
  // toggle is shown checked and disabled rather than hidden — hiding it would
  // leave the interface silent about which audience the file will carry.
  const markdownSelected = exportFormat === 'md';
  const portableChecked = markdownSelected ? true : exportPortable;

  const load = () => api.get('/api/registry').then(setRows).catch((e) => notify(`load failed: ${e.message}`));
  const loadStat = () => api.get('/api/stat').then(setStat).catch(() => {});
  const loadDeletions = () => api.get('/api/deletion-event').then(setDeletions).catch(() => {});
  useEffect(() => { load(); loadStat(); loadDeletions(); }, []);

  const valueCounts = useMemo(() => {
    const m = {} as Record<FilterCol, Map<string, number>>;
    for (const c of FILTER_COLS) m[c] = new Map();
    for (const r of rows) for (const c of FILTER_COLS) {
      const v = colValue(r, c);
      m[c].set(v, (m[c].get(v) ?? 0) + 1);
    }
    return m;
  }, [rows]);

  const visible = useMemo(() => {
    let out = rows;
    for (const c of FILTER_COLS) {
      const f = colFilters[c];
      if (f !== undefined) out = out.filter((r) => f.has(colValue(r, c)));
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      out = out.filter((r) =>
        [r.code, r.expansion, r.definition, r.semantics, r.alias_list].some((s) => s?.toLowerCase().includes(q)));
    }
    if (sortCol && sortDir) {
      const dir = sortDir === 'asc' ? 1 : -1;
      out = [...out].sort((a, b) => {
        const av = sortCol === 'usage_count' ? a.usage_count ?? -1 : String((a as never)[sortCol] ?? '');
        const bv = sortCol === 'usage_count' ? b.usage_count ?? -1 : String((b as never)[sortCol] ?? '');
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        if (!av && bv) return 1;   // nulls last
        if (av && !bv) return -1;
        return String(av).localeCompare(String(bv)) * dir;
      });
    }
    return out;
  }, [rows, colFilters, search, sortCol, sortDir]);

  const cycleSort = (col: string) => {
    if (sortCol !== col) { setSortCol(col); setSortDir('asc'); return; }
    if (sortDir === 'asc') setSortDir('desc');
    else if (sortDir === 'desc') { setSortCol(null); setSortDir(null); }
    else setSortDir('asc');
  };
  const activeFilterCount = FILTER_COLS.filter((c) => colFilters[c] !== undefined).length;
  const clearAll = () => { setColFilters({}); setSearch(''); };

  const openDetail = (code: string) =>
    api.get(`/api/entry/${encodeURIComponent(code)}`).then(setDetail).catch((e) => {
      // A 404 means the entry has gone since it was listed or opened. Showing
      // an error while leaving its old content on screen would present deleted
      // data as current, so the drawer closes.
      if (String(e.message) === '404') {
        setDetail(null);
        notify(`${code} no longer exists`);
        load(); loadStat(); loadDeletions();
        return;
      }
      notify(`detail failed: ${e.message}`);
    });

  const header = (col: string, label: string, filterCol?: FilterCol, numeric?: boolean) => (
    <th className={numeric ? 'num' : undefined} key={col}>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <button className="hdr" onClick={() => cycleSort(col)} aria-label={`Sort by ${label}`}>
          {label}
          <span className={`chev ${sortCol === col ? 'on' : ''}`}>
            {sortCol === col ? (sortDir === 'asc' ? '▲' : '▼') : '▲▼'}
          </span>
        </button>
        {filterCol && (
          <div className="filter-wrap">
            <button
              className="btn-ghost" aria-label={`Filter ${label}`}
              style={{ padding: '2px 6px' }}
              onClick={() => setOpenFilter(openFilter === filterCol ? null : filterCol)}
            >
              ⏷{colFilters[filterCol] !== undefined && <span className="filter-dot"> ●</span>}
            </button>
            {openFilter === filterCol && (
              <FilterPop
                values={[...valueCounts[filterCol].entries()].sort()}
                active={colFilters[filterCol]}
                onChange={(next) => setColFilters((f) => ({ ...f, [filterCol]: next }))}
                onClose={() => setOpenFilter(null)}
              />
            )}
          </div>
        )}
      </div>
    </th>
  );

  return (
    <>
      {stat && (
        <div className="kpi-strip">
          <div className="kpi"><span className="kpi-label">Active codes</span><span className="kpi-value">{stat.entry.active}</span></div>
          <div className="kpi"><span className="kpi-label">Premium slots</span><span className="kpi-value">{stat.premiumUsed}<span className="kpi-sub">/{stat.premiumCap}</span></span></div>
          <div className="kpi"><span className="kpi-label">Aliases</span><span className="kpi-value">{stat.alias}</span></div>
          <div className="kpi"><span className="kpi-label">Reserved · retired</span><span className="kpi-value">{stat.entry.reserved}<span className="kpi-sub"> · {stat.entry.retired}</span></span></div>
          <div className="kpi"><span className="kpi-label">Open candidates</span><span className="kpi-value">{stat.candidateOpen}</span></div>
          <div className="kpi"><span className="kpi-label">Keystrokes saved</span><span className="kpi-value">{stat.keystrokesSaved.toLocaleString()}</span></div>
          <div className="kpi"><span className="kpi-label">Deleted</span><span className="kpi-value">{stat.deletionEvent}</span></div>
        </div>
      )}
      <div className="toolbar">
        <input type="search" placeholder="Search code, expansion, definition…" value={search} onChange={(e) => setSearch(e.target.value)} />
        {activeFilterCount > 0 && (
          <button className="btn-outline" onClick={clearAll}>Clear {activeFilterCount} filter{activeFilterCount > 1 ? 's' : ''}</button>
        )}
        <span className="count">{visible.length} of {rows.length} entries</span>
        <span className="export-group">
          <select
            className="export-format" value={exportFormat} aria-label="Export format"
            onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
          >
            {EXPORT_FORMAT_OPTION.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <label
            className={`export-portable${markdownSelected ? ' is-forced' : ''}`}
            title={markdownSelected
              ? 'Markdown is always sanitised — there is no local-full markdown export'
              : 'Sanitise machine-local content so the file can be shared off this machine'}
          >
            <input
              type="checkbox" checked={portableChecked} disabled={markdownSelected}
              onChange={(e) => setExportPortable(e.target.checked)}
            />
            portable
          </label>
          <button
            className="btn-outline" onClick={() => downloadExport(exportFormat, portableChecked, notify)}
            title="Download the registry in the selected format"
          >
            ⬇ Export
          </button>
        </span>
        {markdownSelected && (
          <span className="export-hint">markdown is always sanitised</span>
        )}
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {header('code', 'Code')}
              {header('expansion', 'Expansion')}
              {header('type', 'Type', 'type')}
              {header('tier', 'Tier', 'tier')}
              {header('layer', 'Layer', 'layer')}
              {header('status', 'Status', 'status')}
              {header('class', 'Class', 'class')}
              {header('usage_count', 'Uses', undefined, true)}
              <th><div className="hdr" style={{ cursor: 'default' }}>Aliases</div></th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr
                key={r.id}
                onClick={() => openDetail(r.code)}
                tabIndex={0}
                role="button"
                aria-label={`Open entry ${r.code}`}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.code); }
                }}
              >
                <td className="mono">{r.code}{r.standalone_only ? ' ⚡' : ''}</td>
                <td>{r.expansion}</td>
                <td><Badge kind="type" value={r.type} /></td>
                <td>{r.tier}</td>
                <td>{r.layer}</td>
                <td><Badge kind="status" value={r.status} /></td>
                <td><Badge kind="class" value={r.class ?? '—'} /></td>
                <td className="num">{r.usage_count ?? 0}</td>
                <td className="mono" style={{ color: 'var(--text-muted)' }}>{r.alias_list ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {visible.length === 0 && (
          <div className="empty">
            No entries match the current search/filters.{' '}
            <button className="btn-outline" onClick={clearAll}>Clear filters</button>
          </div>
        )}
      </div>
      {deletions.length > 0 && (
        <>
          <div className="section-title">Deleted codes — accountability log ({deletions.length})</div>
          <div className="note">
            Permanently deleted entries. By design this log holds no deleted content — only which code went, who removed it,
            why, and when. A code listed here is free to reassign unless something else still blocks it (check the Conflict tab).
          </div>
          <div className="table-wrap" style={{ maxHeight: 300 }}>
            <table>
              <thead>
                <tr>
                  <th><div className="hdr" style={{ cursor: 'default' }}>Code</div></th>
                  <th><div className="hdr" style={{ cursor: 'default' }}>Deleted by</div></th>
                  <th><div className="hdr" style={{ cursor: 'default' }}>Reason</div></th>
                  <th><div className="hdr" style={{ cursor: 'default' }}>When</div></th>
                </tr>
              </thead>
              <tbody>
                {deletions.map((d) => (
                  <tr key={d.id} style={{ cursor: 'default' }}>
                    <td className="mono">{d.code}</td>
                    <td>{d.actor}</td>
                    <td>{d.reason}</td>
                    <td className="mono" style={{ color: 'var(--text-muted)' }}>{d.at}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {detail && (
        <div
          className="drawer" role="dialog" aria-label={`Entry ${detail.code}`}
          onKeyDown={(e) => e.key === 'Escape' && setDetail(null)}
        >
          <button className="close btn-outline" onClick={() => setDetail(null)} aria-label="Close" autoFocus>✕</button>
          <h2 className="mono">{detail.code}{detail.standalone_only ? ' ⚡' : ''}</h2>
          <div>{detail.expansion}</div>
          <dl>
            <dt>Type</dt><dd><Badge kind="type" value={detail.type} /></dd>
            <dt>Tier / layer</dt><dd>{detail.tier} / {detail.layer}</dd>
            <dt>Status</dt><dd><Badge kind="status" value={detail.status} /></dd>
            <dt>Class</dt><dd><Badge kind="class" value={detail.class ?? '—'} /></dd>
            {detail.standalone_only ? (<><dt>Position</dt><dd>standalone-only (alone-position rule)</dd></>) : null}
            {detail.definition && (<><dt>Definition</dt><dd>{detail.definition}</dd></>)}
            {detail.semantics && (<><dt>Semantics</dt><dd>{detail.semantics}</dd></>)}
            {detail.family && (<><dt>Family</dt><dd className="mono">{detail.family.root_code} — {detail.family.grammar_note}</dd></>)}
            {detail.aliases.length > 0 && (<><dt>Aliases</dt><dd className="mono">{detail.aliases.map((a) => a.phrase).join(', ')}</dd></>)}
            <dt>Version</dt><dd>{detail.version}</dd>
          </dl>
          <Manage key={detail.code}
            entry={detail} notify={notify}
            onStale={(code) => { void openDetail(code); loadStat(); }}
            onGone={(code) => {
              setDetail(null);
              notify(`${code} was deleted elsewhere — nothing was changed`);
              load(); loadStat(); loadDeletions();
            }}
            onDone={async (action, code) => {
              // The entry is gone after a delete, so close the drawer; otherwise
              // re-read it so the panel shows the state the action just produced.
              load(); loadStat(); loadDeletions();
              if (action === 'delete') setDetail(null); else await openDetail(code);
            }}
          />
          <h3>Usage</h3>
          {detail.usage.length === 0 ? <div className="note">No recorded usage.</div> :
            detail.usage.map((u) => (
              <div key={u.source_tool} className="bar-row">
                <span className="mono">{u.source_tool}</span>
                <div className="bar"><span style={{ width: `${Math.min(100, u.count * 4)}%` }} /></div>
                <span className="n">{u.count}</span>
              </div>
            ))}
          <h3>Change log</h3>
          {detail.change_log.map((c, i) => (
            <div key={i} className="log">
              <div className="when">{c.at} — {c.approved_by}</div>
              <div>{c.reason}</div>
              {c.new && <div className="mono" style={{ fontSize: 12 }}>{c.new}</div>}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ── Candidate tab ─────────────────────────────────────────────────────────────
function CandidateTab({ notify }: { notify: (m: string) => void }) {
  const [rows, setRows] = useState<Candidate[]>([]);
  const load = () => api.get('/api/candidate').then(setRows).catch((e) => notify(`load failed: ${e.message}`));
  useEffect(() => { load(); }, []);
  const decide = async (id: number, decision: 'ratified' | 'rejected') => {
    try {
      await api.post(`/api/candidate/${id}/decide`, { decision, decided_by: 'owner (ui)' });
      load();
    } catch (e) { notify(`decide failed: ${(e as Error).message}`); }
  };
  const open = rows.filter((r) => r.status === 'proposed');
  const decided = rows.filter((r) => r.status !== 'proposed');
  return (
    <>
      <div className="section-title">Open proposals ({open.length})</div>
      <div className="table-wrap" style={{ maxHeight: 'none' }}>
        <table>
          <thead><tr><th><div className="hdr">Kind</div></th><th><div className="hdr">Code</div></th><th><div className="hdr">Meaning</div></th><th className="num"><div className="hdr">Utility</div></th><th><div className="hdr">Components</div></th><th><div className="hdr">Decision</div></th></tr></thead>
          <tbody>
            {open.map((c) => (
              <tr key={c.id} style={{ cursor: 'default' }}>
                <td><Badge kind="kind" value={c.proposal_kind ?? (c.kind === 'sync_conflict' ? 'sync conflict' : 'proposal')} /></td>
                <td className="mono">{c.candidate_code}</td>
                <td>{c.meaning}</td>
                <td className="num">{c.utility_score?.toFixed(0) ?? '—'}</td>
                <td className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>{c.component_scores ?? ''}</td>
                <td>
                  <button className="btn-primary" onClick={() => decide(c.id, 'ratified')}>
                    {c.kind === 'sync_conflict' ? 'Accept peer' : 'Ratify'}
                  </button>{' '}
                  <button className="btn-outline" onClick={() => decide(c.id, 'rejected')}>
                    {c.kind === 'sync_conflict' ? 'Keep local' : 'Reject'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {open.length === 0 && <div className="empty">No open proposals or sync conflicts.</div>}
      </div>
      {decided.length > 0 && (
        <>
          <div className="section-title">Decided ({decided.length})</div>
          <div className="table-wrap" style={{ maxHeight: 300 }}>
            <table>
              <thead><tr><th><div className="hdr">Code</div></th><th><div className="hdr">Meaning</div></th><th><div className="hdr">Status</div></th><th><div className="hdr">By</div></th></tr></thead>
              <tbody>
                {decided.map((c) => (
                  <tr key={c.id} style={{ cursor: 'default' }}>
                    <td className="mono">{c.candidate_code}</td><td>{c.meaning}</td>
                    <td><Badge kind="status" value={c.status} /></td><td>{c.decided_by}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

// ── Conflict tab ──────────────────────────────────────────────────────────────
function ConflictTab({ notify }: { notify: (m: string) => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [probe, setProbe] = useState('');
  const [result, setResult] = useState<Conflict[] | 'free' | null>(null);
  useEffect(() => {
    api.get('/api/registry').then((all: Row[]) => setRows(all.filter((r) => r.status === 'reserved' || r.status === 'retired')))
      .catch((e) => notify(`load failed: ${e.message}`));
  }, []);
  const check = async () => {
    if (!probe.trim()) return;
    const c = await api.get(`/api/conflict?code=${encodeURIComponent(probe.trim())}`) as Conflict[];
    setResult(c.length ? c : 'free');
  };
  return (
    <>
      <div className="toolbar">
        <input type="text" placeholder="Check a candidate code…" value={probe}
          onChange={(e) => { setProbe(e.target.value); setResult(null); }}
          onKeyDown={(e) => e.key === 'Enter' && check()} />
        <button className="btn-primary" onClick={check}>Check availability</button>
        {result === 'free' && <span className="badge status-active">free — no conflicts</span>}
      </div>
      {Array.isArray(result) && (
        <div className="note warn">
          <b className="mono">{probe}</b> is not assignable:
          <ul style={{ margin: '6px 0 0' }}>
            {result.map((c, i) => <li key={i}>{c.meaning} <span style={{ opacity: 0.7 }}>[{c.source}{c.class ? `, class ${c.class}` : ''}]</span></li>)}
          </ul>
        </div>
      )}
      <div className="section-title">Reserved + retired catalogue ({rows.length})</div>
      <div className="table-wrap">
        <table>
          <thead><tr><th><div className="hdr">Code</div></th><th><div className="hdr">Why unassignable</div></th><th><div className="hdr">Status</div></th><th><div className="hdr">Class</div></th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} style={{ cursor: 'default' }}>
                <td className="mono">{r.code}</td><td>{r.expansion}</td>
                <td><Badge kind="status" value={r.status} /></td>
                <td><Badge kind="class" value={r.class ?? '—'} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="note" style={{ marginTop: 12 }}>
        Protocol tokens (never registrable): <code>#&lt;n&gt;</code> and <code>#x</code> address items of the assistant's latest numbered reply.
      </div>
    </>
  );
}

// ── Stat tab ──────────────────────────────────────────────────────────────────
function StatTab({ notify }: { notify: (m: string) => void }) {
  const [stat, setStat] = useState<Stat | null>(null);
  const [hot, setHot] = useState<Row[]>([]);
  useEffect(() => {
    api.get('/api/stat').then(setStat).catch((e) => notify(`stat failed: ${e.message}`));
    api.get('/api/registry?status=active').then((rows: Row[]) =>
      setHot([...rows].sort((a, b) => (b.usage_count ?? 0) - (a.usage_count ?? 0)).slice(0, 15)));
  }, []);
  if (!stat) return <div className="note">Loading…</div>;
  const max = hot[0]?.usage_count ?? 1;
  const tiles: [string, number][] = [
    ['Active entries', stat.entry.active], ['Reserved', stat.entry.reserved],
    ['Retired', stat.entry.retired], [`Premium slots (cap ${stat.premiumCap})`, stat.premiumUsed],
    ['Aliases', stat.alias], ['Families', stat.family],
    ['Open candidates', stat.candidateOpen], ['Total recorded uses', stat.usageTotal],
    ['Keystrokes saved (est.)', stat.keystrokesSaved], ['Change-log rows', stat.changeLogRows],
    ['Codes deleted', stat.deletionEvent],
  ];
  return (
    <>
      <div className="tiles">
        {tiles.map(([l, v]) => (
          <div className="tile" key={l}><div className="v">{v.toLocaleString()}</div><div className="l">{l}</div></div>
        ))}
      </div>
      <div className="section-title">Hottest codes</div>
      {hot.map((r) => (
        <div key={r.id} className="bar-row">
          <span className="mono">{r.code}</span>
          <div className="bar"><span style={{ width: `${((r.usage_count ?? 0) / max) * 100}%` }} /></div>
          <span className="n">{r.usage_count ?? 0}</span>
        </div>
      ))}
    </>
  );
}

// ── Shell ─────────────────────────────────────────────────────────────────────
const TABS = ['Registry', 'Candidate', 'Conflict', 'Statistics', 'Docs'] as const;

const DOC_ANCHOR = ['docs', 'start', 'use', 'find', 'add', 'manage', 'status', 'browser', 'command', 'rules', 'later'];
const tabFromLocation = (): (typeof TABS)[number] => (
  window.location.pathname === '/docs' || DOC_ANCHOR.includes(window.location.hash.slice(1))
    ? 'Docs'
    : 'Registry'
);

export function App() {
  // /docs and #docs (or any Docs section anchor) open the Docs tab directly.
  const [tab, setTab] = useState<(typeof TABS)[number]>(tabFromLocation);
  const [health, setHealth] = useState(false);
  const [flash, setFlash] = useState('');
  useEffect(() => { api.get('/api/health').then(() => setHealth(true)).catch(() => setHealth(false)); }, []);
  useEffect(() => {
    const syncTab = () => setTab(tabFromLocation());
    window.addEventListener('popstate', syncTab);
    window.addEventListener('hashchange', syncTab);
    return () => {
      window.removeEventListener('popstate', syncTab);
      window.removeEventListener('hashchange', syncTab);
    };
  }, []);
  const notify = (m: string) => { setFlash(m); setTimeout(() => setFlash(''), 5000); };
  const selectTab = (nextTab: (typeof TABS)[number]) => {
    const nextUrl = nextTab === 'Docs' ? '/#docs' : '/';
    if (`${window.location.pathname}${window.location.hash}` !== nextUrl) history.pushState(null, '', nextUrl);
    setTab(nextTab);
  };
  return (
    <div className="app">
      <header className="topbar">
        <h1 className="brand">
          <img className="brand-mark" src="/short-mark.svg" alt="" />
          <span><span className="mono">short</span> · shorthand registry</span>
        </h1>
        <nav>
          {TABS.map((t) => (
            <button key={t} className={`btn-tab ${tab === t ? 'active' : ''}`} onClick={() => selectTab(t)}>{t}</button>
          ))}
        </nav>
        <span className="spacer" />
        {flash && <span className="flash">{flash}</span>}
        <span className="svc"><span className="dot">{health ? '●' : '○'}</span> {health ? 'core online' : 'core offline'}</span>
      </header>
      <main className="main">
        {tab === 'Registry' && <Registry notify={notify} />}
        {tab === 'Candidate' && <CandidateTab notify={notify} />}
        {tab === 'Conflict' && <ConflictTab notify={notify} />}
        {tab === 'Statistics' && <StatTab notify={notify} />}
        {tab === 'Docs' && <Doc />}
      </main>
    </div>
  );
}
