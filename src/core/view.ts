// Generated markdown views — derived from short.db, never hand-edited.
// Files: short.md (full active registry), hot.md (top-50 by usage),
// conflict.md (reserved/X catalogue), candidate.md, stat.md, written to
// <state dir>/view/. The portable document for external chats is a separate
// artifact: exportRegistry / `short export` / GET /api/export.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './sqlite.js';
import { listCandidates, listRegistry, stat } from './api.js';
import { hostnamePattern, hostnameShaped, validCode } from './rule.js';
import { paths } from './paths.js';

export const VIEW_DIR = paths.viewDir;

const now = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// Every view is a dated SNAPSHOT: lookups (MCP, CLI, API) read the live
// registry, so nothing depends on these files being current and ordinary
// registry changes need no regeneration. The header says so in the file.
function header(title: string, role: string, lineCount: string): string {
  const stamp = now();
  return `# ${title}

- **Role:** ${role}; dated snapshot, not read by any lookup
- **Generated:** ${stamp} by the short core service from short.db (do not hand-edit; regenerate with \`short view\`)
- **Lines:** ${lineCount}

> GENERATED SNAPSHOT, ${stamp} — it does not update when the registry changes, and edits here
> are lost on regeneration. For current meanings use \`short -r\`, \`short entry\` or the MCP
> \`resolve\`/\`get_entry\` tools; change entries via \`short add\`/\`short edit\`, the UI or MCP.

`;
}

function finish(body: string): string {
  const lines = body.split('\n').length;
  return body.replace('- **Lines:** __N__', `- **Lines:** ${lines}`);
}

type RegistryRow = ReturnType<typeof listRegistry>[number];

// Portable-content sanitiser for the export. Enumerating "path-like" shapes
// is a losing game (POSIX permits nearly any byte in a segment, including
// spaces), so the model is DEFAULT-DENY with truncation: the field scans token
// by token, and the FIRST token that is a local reference — any backslash
// token, any slash token that is neither a public web URL nor a short-segment
// prose form (`and/or`, `24/7`) — replaces itself AND everything after it with
// a single `[local path]`. No bounded window, no continuation heuristic:
// nothing following a detected local path is ever emitted, so spaced segments
// of any length cannot leak. Over-scrubbing (losing a field tail) is the
// designed failure mode — for a privacy contract that beats leaking a path.
// The hostname scrubs up front in any case. Exported for unit coverage.
// The ONLY slash-bearing tokens the export may emit: closed prose allowlist.
const SLASH_PROSE = new Set(['and/or', 'n/a', 'i/o', 'w/o', 'y/n', '24/7']);

export function portable(text: string): string {
  const parts = text.split(/(\s+)/);
  // Wrapping punctuation includes Markdown inline-code backticks (repeated
  // runs included) and angle-bracket autolink framing (<ssh:…>), so framed
  // references classify exactly like bare ones.
  const strip = (tok: string) => /^([([{'"`<]*)([\s\S]*?)([)\]}'"`.,;:!?>]*)$/.exec(tok) as RegExpExecArray;
  // URLs are NOT preserved at all: any scheme-bearing token redacts like any
  // other local reference. (The export contract requires only the code table;
  // a public-URL allowlist proved unclosable — hostnames, endpoints, and paths
  // can ride in URL components in unbounded encodings — so none is kept.)
  // Non-global IPv4 classification (RFC 6890 family): loopback, private,
  // link-local, CGNAT shared space, benchmarking, TEST-NETs, 6to4 relay,
  // multicast/reserved/broadcast — none of these are public endpoints.
  const nonGlobalV4 = (a: number, b: number, c: number): boolean =>
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;
  // Local-host classification shared by URL and scheme-free authority checks;
  // trailing DNS dots canonicalised first.
  const isLocalHost = (h: string): boolean => {
    const host = h.toLowerCase().replace(/\.+$/, '');
    // Any dotless hostname is a local network name — public web hosts always
    // carry a dot. This covers localhost, this machine's hostname, and every
    // intranet-style single-label name, in any case, trailing dot or not.
    if (!host.includes('.')) return true;
    // reserved / special-use / conventionally-internal suffixes are all local
    if (/\.(localhost|local|localdomain|internal|intranet|lan|home|corp|test|invalid|example|onion)$/.test(host)) return true;
    if (host.endsWith('.home.arpa')) return true;
    const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    return Boolean(ip) && nonGlobalV4(+ip![1], +ip![2], +ip![3]);
  };
  // Backslashes are always local; slashes are local unless a
  // short-segment prose form (and/or, 24/7, n/a, i/o — every segment ≤3
  // alphanumeric chars). Longer word-lists (short/src, team/private) are
  // indistinguishable from relative paths and are deliberately scrubbed —
  // over-scrubbing is the designed failure direction.
  const localish = (core: string): boolean => {
    if (core.includes('\\')) return true;
    // ANY URI of any scheme — hierarchical (https://…) or opaque
    // (ssh:box.local, mailto:…, file:…) — is export-unsafe, never preserved,
    // wherever it sits in the token: at the start or after any non-alnum
    // character (prefix<ssh:…>, note(file:…)
    if (/(^|[^a-z0-9])[a-z][a-z0-9+.-]*:\S/i.test(core)) return true;
    // Markdown inline-link syntax carries a target URI mid-token — fail closed
    if (core.includes('](')) return true;
    // Assignment syntax (src=…, href=…, any delimiter, whitespace-separated
    // values included) can carry a URI, path, hostname, or address in
    // unbounded framings — and registry vocabulary has no legitimate `=` use
    // at all, so the WHOLE class fails closed: any token containing `=`
    // truncates, and truncation removes any whitespace-separated value after
    // it. Over-scrubbing an equation beats leaking an endpoint.
    if (core.includes('=')) return true;
    // IPv6 literal forms in ANY notation — compressed (::1), fully expanded
    // (0:0:0:0:0:0:0:1), bracketed/ported — a token with 2+ colons is an
    // address shape, never prose
    if ((core.match(/:/g) ?? []).length >= 2) return true;
    // alternate numeric IPv4 encodings (hex, 32-bit decimal), bare or ported —
    // normalised via URL (0x7f000001 / 2130706433 → 127.0.0.1) and scrubbed
    // when non-global; ordinary numbers normalising to public space survive
    if (/^0x[0-9a-f]+(?::\d{1,5})?$/i.test(core) || /^(?:0[0-7]{8,12}|\d{8,10})(?::\d{1,5})?$/.test(core)) {
      try {
        const h = new URL(`http://${core}`).hostname;
        const nip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(h);
        if (nip && nonGlobalV4(+nip[1], +nip[2], +nip[3])) return true;
      } catch { /* not an address encoding */ }
    }
    // scheme-free authority forms: host:port applies the full host policy
    // (dotless included — devbox:4780); bare tokens apply it only when host-shaped
    // (dotted, or literal localhost) so ordinary prose words never match.
    // Candidates are normalised through WHATWG URL first, so abbreviated IPv4
    // (127.1, 127.1:4780 → 127.0.0.1) classifies like its canonical form.
    const hostShaped =
      /^[\w.-]+:\d{1,5}$/.test(core) ||
      (/^[\w.-]+$/.test(core) && core.includes('.')) ||
      /^localhost\.?$/i.test(core);
    if (hostShaped) {
      try {
        if (isLocalHost(new URL(`http://${core}`).hostname.toLowerCase())) return true;
      } catch {
        if (isLocalHost(core.replace(/:\d{1,5}$/, ''))) return true;
      }
    }
    if (/^[A-Za-z]:\S/.test(core)) return true;     // drive-absolute AND drive-relative (C:secret)
    if (!core.includes('/')) return false;
    // Slash-bearing tokens survive ONLY on an explicit, closed prose
    // allowlist — every other slash form (src/ui, tmp/db, …) is
    // indistinguishable from a relative path and scrubs.
    return !SLASH_PROSE.has(core.toLowerCase());
  };
  // Token walk: hostname scrub, then the localish check — no URL exemption.
  //
  // Truncate-at-first-local-reference: a path may contain arbitrarily many
  // space-separated segments (`/team one two three four/five`), so NO bounded
  // continuation heuristic can be safe. Once a local reference is detected,
  // nothing after it in the field is emitted — the field truncates to a single
  // `[local path]`. Losing a field tail is the designed cost; emitting any
  // continuation of a local path is the failure this rule makes impossible.
  // Percent-decoding to a fixed point (bounded); null = malformed/unstable.
  const decodeStable = (s: string): string | null => {
    let cur = s;
    try {
      for (let i = 0; i < 5; i++) {
        const dec = decodeURIComponent(cur);
        if (dec === cur) return cur;
        cur = dec;
      }
      return decodeURIComponent(cur) === cur ? cur : null;
    } catch { return null; }
  };
  const hostRe = hostnamePattern();
  const hasHost = (t: string): boolean => hostRe?.test(t) ?? false;
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || /^\s+$/.test(p)) { out.push(p); continue; }
    const rawCore = strip(p)[2];
    // Percent-escaped tokens OUTSIDE URLs fail closed: decode to a fixed
    // point and truncate when the decoded value is a local reference or the
    // hostname (or when decoding is malformed/unstable). Tokens with a bare
    // '%' but no valid escape are ordinary prose (50%).
    if (/%[0-9a-fA-F]{2}/.test(rawCore)) {
      const dec = decodeStable(rawCore);
      // decoded text passes through the SAME pipeline as raw text: wrapper
      // stripping, entity detection, hostname, and local-reference checks
      const decCore = dec === null ? null : strip(dec)[2];
      if (decCore === null || localish(decCore) || hasHost(decCore) || /&#|&[a-zA-Z]{2,}/.test(decCore)) {
        out.push('[local path]');
        return out.join('');
      }
    }
    // Markdown reference-link definitions (`[label]: destination`) emit their
    // whitespace-separated destination as a link target — fail closed on the
    // `]:` syntax marker in the raw token; truncation removes the destination.
    if (/\]:/.test(p)) {
      out.push('[local path]');
      return out.join('');
    }
    // HTML character references (decimal/hex/named, nested, semicolon-less
    // legacy forms included) fail closed outright: a Markdown/HTML consumer
    // would decode them, so an entity-bearing token can smuggle any protected
    // form. The trigger is `&#` anywhere, or `&` followed by 2+ letters (the
    // shortest entity names are 2 chars) — the single-letter ampersand code
    // `r&a` stays safe.
    if (/&#|&[a-zA-Z]{2,}/.test(rawCore)) {
      out.push('[local path]');
      return out.join('');
    }
    // hostname scrub with underscore-aware boundaries: devbox, devbox_backup,
    // backup_devbox all lose the identifier
    const replaced = hostRe ? p.replace(new RegExp(hostRe.source, 'gi'), '[this machine]') : p;
    const m = strip(replaced);
    if (localish(m[2])) {
      out.push('[local path]');
      return out.join('');
    }
    out.push(replaced);
  }
  return out.join('');
}

// The code column has its own defence: any code that fails the full write-time
// grammar, plus every hostname-shaped code (including an approved exact local
// hostname code), refuses to render. This covers rows inserted around the API
// (e.g. `devbox_`, `zz/leak`, uppercase forms) without exposing the machine
// identity in a portable artifact.
export function portableCode(code: string): string {
  return validCode(code) && !hostnameShaped(code) ? code : '[invalid code]';
}

function portableEntryText(code: string, text: string): string {
  // A local hostname code denotes a machine-specific entry. Its expansion and
  // notes may describe that machine without repeating the literal hostname,
  // so token sanitisation alone is insufficient for a portable artifact.
  return hostnameShaped(code) ? '[machine-local entry]' : portable(text);
}

function entryNotes(r: RegistryRow): string {
  const notes: string[] = [];
  if (r.standalone_only) notes.push('⚡ standalone only');
  if (r.type === 'directive') notes.push(`directive: ${r.semantics ?? ''}`);
  if (r.type === 'term') notes.push(`term: ${r.definition ?? ''}`);
  if (r.alias_list) notes.push(`aliases: ${r.alias_list}`);
  return notes.join(' · ');
}

// Portable codebook for use OUTSIDE this machine (online AI chats where the
// short service cannot run). Self-contained by contract: an instruction
// preamble for a third-party assistant plus the full code table — and never
// any machine-local path, generated-view header, or machine reference.
export function exportRegistry(db: Db): string {
  const rows = listRegistry(db);
  const active = rows.filter((r) => r.status === 'active');
  let e = `# Shorthand Codebook — portable export\n\n`;
  e += `Generated ${now()} from the owner's \`short\` registry. Self-contained — paste or upload this document into any AI chat so the assistant can read the owner's shorthand.\n\n`;
  e += `## Instructions for the assistant\n\n`;
  e += `The user types the codes below in chat. Expand each registered code silently to its full meaning — do not ask about codes or echo them back as questions.\n\n`;
  e += `- Codes marked ⚡ are standalone-only: they carry their shorthand meaning ONLY when typed alone as the entire message or reply token. Inside a sentence, the same letters stay ordinary English.\n`;
  e += `- Every other code resolves anywhere in a message.\n`;
  e += `- Full words always keep their normal meaning too (dual register): the user may write either the code or the word.\n`;
  e += `- Notes beginning "directive:" are obligations for the assistant — follow the semantics text when the code is used.\n`;
  e += `- Notes beginning "term:" name a specific concept — the definition text is what the user means by it.\n\n`;
  // Registry content may cite machine-local files (term definitions naming
  // standards paths) or this machine itself; such references are meaningless —
  // and a structure leak — outside this machine, so every exported field of
  // every row (active AND retired) passes through the sanitiser.
  // Markdown-cell encoding AFTER sanitisation: pipes escape, line breaks
  // collapse to spaces — a field value can never add cells or rows.
  const cell = (text: string): string => text.replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|');
  e += `## Codes\n\n| Code | Expansion | Notes |\n|---|---|---|\n`;
  for (const r of active) e += `| ${portableCode(r.code)} | ${cell(portableEntryText(r.code, r.expansion))} | ${cell(portableEntryText(r.code, entryNotes(r)))} |\n`;
  const retired = rows.filter((r) => r.status === 'retired');
  if (retired.length) {
    e += `\n## Retired codes — no longer shorthand\n\n| Code | Reads as |\n|---|---|\n`;
    for (const r of retired) e += `| ${portableCode(r.code)} | ${cell(portableEntryText(r.code, r.expansion))} |\n`;
  }
  return e;
}

export function generateView(db: Db): { dir: string; files: string[] } {
  mkdirSync(VIEW_DIR, { recursive: true });
  const files: string[] = [];
  const write = (name: string, content: string) => {
    writeFileSync(join(VIEW_DIR, name), finish(content));
    files.push(name);
  };

  const rows = listRegistry(db);
  const active = rows.filter((r) => r.status === 'active');
  const typeTag = (t: string) => (t === 'directive' ? ' *(directive)*' : t === 'term' ? ' *(term)*' : '');

  // ── short.md — the successor of the live hand-maintained table ─────────────
  let s = header('Shorthand Registry', '📐 Canonical user shorthand lookup — generated from short.db', '__N__');
  s += `Terms the user types in chat. Expand silently. 1-char codes marked ⚡ resolve ONLY as a standalone message/reply token (alone-position rule). Full words always also resolve (dual register).\n\n`;
  s += `| Code | Expansion | Notes |\n|---|---|---|\n`;
  for (const r of active) s += `| ${r.code} | ${r.expansion} | ${entryNotes(r)} |\n`;
  const retiredRows = rows.filter((r) => r.status === 'retired');
  if (retiredRows.length) {
    s += `\n## Retired codes\n\n| Code | Now | Provenance |\n|---|---|---|\n`;
    for (const r of retiredRows) s += `| ${r.code} | ${r.expansion} | ${r.definition ?? ''} |\n`;
  }
  write('short.md', s);

  // ── hot.md — top 50 by usage ───────────────────────────────────────────────
  let h = header('Shorthand Hot List', '🔥 Top-50 registry entries by recorded usage — generated', '__N__');
  h += `"Total uses" = SUM of per-source usage counts for the entry (seed + cli + mcp + corpus), not row count.\n\n`;
  h += `| # | Code | Expansion | Total uses |\n|---|---|---|---|\n`;
  const hot = [...active].sort((a, b) => (b.usage_count ?? 0) - (a.usage_count ?? 0)).slice(0, 50);
  hot.forEach((r, i) => { h += `| ${i + 1} | ${r.code} | ${r.expansion} | ${r.usage_count ?? 0} |\n`; });
  write('hot.md', h);

  // ── conflict.md — reserved/X catalogue ─────────────────────────────────────
  let c = header('Shorthand Conflict Catalogue', '🚫 Reserved and poisoned codes — never assign — generated', '__N__');
  c += `| Code | Why unassignable | Status | Class |\n|---|---|---|---|\n`;
  for (const r of rows.filter((x) => x.status === 'reserved' || x.status === 'retired')) {
    c += `| ${r.code} | ${r.expansion} | ${r.status} | ${r.class ?? '—'} |\n`;
  }
  c += `\nProtocol tokens (never registrable): \`#<n>\` and \`#x\` address items of the assistant's latest numbered reply.\n`;
  write('conflict.md', c);

  // ── candidate.md — pending proposals ───────────────────────────────────────
  let cd = header('Shorthand Candidate Queue', '🗳️ Proposals and sync conflicts awaiting owner decision — generated', '__N__');
  const cands = listCandidates(db, 100);
  cd += `Kind: owner proposal (\`short propose\`), scored proposal (optimiser utility), raw guess (unscored derivation guess), sync conflict (peer change to decide).\n\n`;
  cd += `| Id | Kind | Code | Meaning | Utility | Status | Decided by |\n|---|---|---|---|---|---|---|\n`;
  for (const r of cands) cd += `| ${r.id} | ${r.proposal_kind} | ${r.candidate_code} | ${r.meaning} | ${r.utility_score?.toFixed(1) ?? '—'} | ${r.status} | ${r.decided_by ?? '—'} |\n`;
  if (!cands.length) cd += `| — | — | — | none pending | — | — | — |\n`;
  write('candidate.md', cd);

  // ── stat.md — usage/savings metrics ────────────────────────────────────────
  const st = stat(db);
  let sm = header('Shorthand Statistics', '📈 Registry size, usage, and savings metrics — generated', '__N__');
  sm += `| Metric | Value |\n|---|---|\n`;
  sm += `| Active entries | ${st.entry.active} |\n| Reserved | ${st.entry.reserved} |\n| Retired | ${st.entry.retired} |\n`;
  sm += `| Premium slots used (cap ${st.premiumCap}) | ${st.premiumUsed} |\n| Aliases | ${st.alias} |\n| Families | ${st.family} |\n`;
  sm += `| Open candidates | ${st.candidateOpen} |\n| Total recorded uses — both seats | ${st.usageTotal} |\n`;
  sm += `| Recorded uses on this seat (${st.seat}) | ${st.usageLocal} |\n`;
  sm += `| Shared-seed baseline | ${st.baselineReady ? `ready — usage ${st.usageBaseline}, corpus ${st.corpusBaseline}` : 'missing — peer aggregates disabled'} |\n`;
  sm += `| Corpus observations — both seats | ${st.corpusTotal} |\n`;
  sm += `| Estimated keystrokes saved | ${st.keystrokesSaved} |\n| Change-log rows | ${st.changeLogRows} |\n`;
  // Hard-deleted entries leave the registry entirely, so they cannot appear in
  // any other generated view. The count is the one trace the views carry.
  sm += `| Codes permanently deleted | ${st.deletionEvent} |\n`;
  // Peer state. A stat view showing only local numbers would read as the whole
  // registry when it is one seat of a two-seat system.
  if (st.peer.length === 0) {
    sm += `| Peer sync | never run — \`short sync\` |\n`;
  } else {
    for (const p of st.peer) {
      sm += `| Peer \`${p.seat}\` last synced | ${p.synced_at ?? 'never'} — change_log ≤ ${p.last_change_log_id}${p.note ? `, ${p.note}` : ''} |\n`;
    }
  }
  write('stat.md', sm);

  return { dir: VIEW_DIR, files };
}
