import type { Db } from './sqlite.js';
import { randomUUID } from 'node:crypto';
import { PREMIUM_CAP } from './lifecycle-availability.js';
import { SEAT } from './db.js';
import { localHostnames } from './paths.js';

// Core business rules:
//   1. no silent remapping (every mutation routes through change_log)
//   2. collision guard (assignment-time check against every namespace)
//   3. alone-position resolution for premium (1-char) codes
// Clients never enforce these; the core does.

export type EntryRow = {
  id: number; sync_id: string; code: string; expansion: string; definition: string | null;
  semantics: string | null; type: 'expansion' | 'term' | 'directive';
  tier: string; layer: string; family_id: number | null; scope: string;
  status: string; standalone_only: number; version: number;
  created_at: string; updated_at: string;
};

export type Conflict = { meaning: string; source: string; class: string | null };

export type MeaningConflict = {
  code: string;
  expansion: string;
  relation: 'same normalized text' | 'same normalized token multiset';
  familyRoot: string | null;
};

// Protocol tokens — never assignable, not stored as rows. `#3` addresses item 3
// of the assistant's latest numbered reply and `#x` the whole of it, so the
// registry must never give either form a second meaning.
const PROTOCOL_TOKEN = [/^#\d+$/, /^#x$/i];

export function typologyViolation(type: string, definition?: string | null, semantics?: string | null): string | null {
  if (type === 'term' && !definition) return 'type=term requires a definition';
  if (type === 'directive' && !semantics) return 'type=directive requires semantics (the behavioral obligation)';
  return null;
}

/** Every namespace a candidate code must clear. Returns [] when the code is free. */
export function collisionGuard(db: Db, code: string, excludeEntryId?: number): Conflict[] {
  const conflicts: Conflict[] = [];
  if (PROTOCOL_TOKEN.some((re) => re.test(code))) {
    conflicts.push({ meaning: 'protocol token (#x reply addressing)', source: 'reply-addressing protocol', class: null });
  }
  const entry = db.prepare(
    `SELECT id, expansion, status, layer FROM entry WHERE code = ? COLLATE NOCASE`
  ).get(code) as { id: number; expansion: string; status: string; layer: string } | undefined;
  if (entry && entry.id !== excludeEntryId) {
    conflicts.push({ meaning: entry.expansion, source: `registry entry (status=${entry.status}, layer=${entry.layer})`, class: latestClass(db, code) });
  }
  const alias = db.prepare(
    `SELECT a.phrase, e.code AS target, e.expansion FROM alias a JOIN entry e ON e.id = a.entry_id
     WHERE a.phrase = ? COLLATE NOCASE`
  ).get(code) as { phrase: string; target: string; expansion: string } | undefined;
  if (alias) {
    conflicts.push({ meaning: `alias of ${alias.target} (${alias.expansion})`, source: 'registry alias', class: null });
  }
  // The CURRENT (latest aggregate) benchmark class poisons the code when X —
  // a superseded X, corrected by a newer non-X run, no longer blocks.
  const current = db.prepare(
    `SELECT class, candidate_meaning FROM benchmark WHERE code = ? COLLATE NOCASE AND class IS NOT NULL
     ORDER BY tested_at DESC, id DESC LIMIT 1`
  ).get(code) as { class: string; candidate_meaning: string } | undefined;
  if (current?.class === 'X' && (!entry || entry.id !== excludeEntryId)) {
    conflicts.push({ meaning: current.candidate_meaning, source: 'benchmark class X (poisoned, current)', class: 'X' });
  }
  return conflicts;
}

// Deterministic: tested_at has second precision, so id breaks ties. Only
// aggregate rows carry a class; the LATEST aggregate is authoritative — a
// superseded X no longer represents the code's current state.
export function latestClass(db: Db, code: string): string | null {
  const row = db.prepare(
    `SELECT class FROM benchmark WHERE code = ? COLLATE NOCASE AND class IS NOT NULL
     ORDER BY tested_at DESC, id DESC LIMIT 1`
  ).get(code) as { class: string } | undefined;
  return row?.class ?? null;
}

/** Latest aggregate class for an exact (code, meaning) pair — the evidence a
 * candidate ratification must present. */
export function latestClassFor(db: Db, code: string, meaning: string): string | null {
  const row = db.prepare(
    `SELECT class FROM benchmark WHERE code = ? COLLATE NOCASE
       AND candidate_meaning = ? COLLATE NOCASE AND class IS NOT NULL
     ORDER BY tested_at DESC, id DESC LIMIT 1`
  ).get(code, meaning) as { class: string } | undefined;
  return row?.class ?? null;
}

/** `origin` is supplied ONLY by the sync replayer, which records the seat a change
 * was actually made on rather than the seat replaying it — that attribution is
 * what stops a row being sent back where it came from. Every
 * ordinary caller omits it and the change is attributed to this seat. */
export type MutationAuth = { reason?: string; approvedBy: string; origin?: string };

// The actor is the accountability; the note is optional, as for lifecycle
// actions. An omitted note is stored as '' rather than replaced by filler
// prose, so the audit trail never claims a reason nobody gave.
function requireAuth(auth: MutationAuth): void {
  if (!auth?.approvedBy?.trim()) {
    throw new Error('no-silent-remapping: every registry mutation names its approver (approvedBy, routed to change_log)');
  }
}

// Code grammar: what a chat-typed shorthand code can look like. Lowercase
// word characters plus the organically grandfathered & . ' - forms, optionally
// space-separated for multi-token codes (`op smry`). In particular no slashes
// or backslashes — a code can never be a path, which the portable export
// additionally defends against at render time.
const CODE_GRAMMAR = /^[a-z0-9][a-z0-9&.'-]*(?: [a-z0-9&.'-]+)*$/;

// Local hostnames (config `localHostnames`). A code spelled exactly like one
// is allowed: naming this machine is ordinary local vocabulary. Every other
// code containing a hostname as a word is refused, so the exception cannot
// become a namespace for machine-derived codes. Portable rendering separately
// blocks every hostname-shaped code, the exact local one included.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hostnameRegex(boundary: 'word' | 'alnum', flags: string): RegExp | null {
  const names = localHostnames();
  if (!names.length) return null;
  const alt = names.map(escapeRe).join('|');
  return boundary === 'word'
    ? new RegExp(`\\b(?:${alt})\\b`, flags)
    : new RegExp(`(?<![a-z0-9])(?:${alt})(?![a-z0-9])`, flags);
}

/** For scrubbing TEXT: matches a configured local hostname not touching
 * another letter or digit, so `devbox_backup` and `backup-devbox` both lose
 * the identifier. Null when no hostname is configured. */
export function hostnamePattern(flags = 'i'): RegExp | null {
  return hostnameRegex('alnum', flags);
}

/** For CODES: true when the code contains a configured local hostname as a
 * whole word. Underscore counts as a word character here, as in the code
 * grammar, so `devbox_` is not hostname-shaped — it already fails the grammar
 * and renders as an invalid code instead. */
export function hostnameShaped(code: string): boolean {
  return hostnameRegex('word', 'i')?.test(code) ?? false;
}

export function validCode(code: string): boolean {
  if (!CODE_GRAMMAR.test(code) || code.length > 24) return false;
  return localHostnames().includes(code) || !hostnameShaped(code);
}

// Active meaning identity is deliberately lexical and deterministic. NFKC
// folds compatibility forms, Unicode property escapes keep non-ASCII words
// intact, and sorting catches the drift class where the same phrase is entered
// with its words reversed (`complete task` / `task complete`). This is not a
// synonym engine: `finish task` remains a distinct meaning for human review.
const meaningTokens = (text: string): string[] =>
  String(text ?? '').normalize('NFKC').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? [];

export const normalizedMeaningText = (text: string): string => meaningTokens(text).join(' ');

export const meaningSignature = (text: string): string => meaningTokens(text).sort().join(' ');

/** Active entries have one lexical meaning owner. Deliberate positional
 * variants are the only exception: both entries must share the same explicit,
 * non-null family. Inactive rows are history/reservations and do not resolve,
 * so they are checked when restored rather than blocking a replacement. */
export function meaningCollisionGuard(
  db: Db,
  expansion: string,
  familyId: number | null = null,
  excludeEntryId?: number,
): MeaningConflict[] {
  const signature = meaningSignature(expansion);
  if (!signature) return [];
  const sequence = normalizedMeaningText(expansion);
  const rows = db.prepare(
    `SELECT e.id, e.code, e.expansion, e.family_id, f.root_code AS family_root
       FROM entry e LEFT JOIN family f ON f.id = e.family_id
      WHERE e.status = 'active' AND (@excludeId IS NULL OR e.id != @excludeId)
      ORDER BY LENGTH(e.code), e.code`,
  ).all({ excludeId: excludeEntryId ?? null }) as {
    id: number; code: string; expansion: string; family_id: number | null; family_root: string | null;
  }[];
  return rows.flatMap((row): MeaningConflict[] => {
    if (familyId !== null && row.family_id === familyId) return [];
    if (meaningSignature(row.expansion) !== signature) return [];
    return [{
      code: row.code,
      expansion: row.expansion,
      relation: normalizedMeaningText(row.expansion) === sequence
        ? 'same normalized text'
        : 'same normalized token multiset',
      familyRoot: row.family_root,
    }];
  });
}

export function meaningCollisionMessage(expansion: string, conflicts: MeaningConflict[]): string {
  const detail = conflicts.map((c) => `${c.code} = "${c.expansion}" (${c.relation})`).join('; ');
  return `meaning guard: "${expansion}" overlaps active ${detail}`
    + ' — reuse the existing code; deliberate positional variants must share one explicit family';
}

export function createEntry(
  db: Db,
  input: {
    code: string; expansion: string; type: 'expansion' | 'term' | 'directive';
    tier?: string; layer?: string; status?: string; definition?: string;
    semantics?: string; standaloneOnly?: boolean; familyRoot?: string; scope?: string;
    /** Sync replay only: preserve the peer's stable logical identity. */
    syncId?: string;
  },
  auth: MutationAuth,
): EntryRow {
  // The checks, the entry row and its creation event are one unit: a failed
  // history write must not leave an entry with no event. Callers that
  // already hold a transaction (candidate decisions, sync replay) nest as a
  // savepoint, so their outer unit still stands or falls as a whole.
  return db.transaction(() => insertEntry(db, input, auth))();
}

function insertEntry(
  db: Db,
  input: Parameters<typeof createEntry>[1],
  auth: MutationAuth,
): EntryRow {
  requireAuth(auth);
  if (!validCode(input.code)) {
    throw new Error(`invalid code "${input.code}": codes are lowercase word characters (& . ' - allowed, spaces between tokens), max 24 chars — no slashes`);
  }
  const expansion = String(input.expansion ?? '').trim();
  if (!expansion || !meaningSignature(expansion)) {
    throw new Error('expansion must contain at least one letter or number');
  }
  const violation = typologyViolation(input.type, input.definition, input.semantics);
  if (violation) throw new Error(violation);
  // Every status clears the namespace. A candidate-status row exempted here
  // could squat an alias or a poisoned code and then shadow it.
  const conflicts = collisionGuard(db, input.code);
  if (conflicts.length) {
    throw new Error(`collision guard: ${input.code} is not free — ${conflicts.map((c) => `${c.meaning} [${c.source}]`).join('; ')}`);
  }
  let familyId: number | null = null;
  if (input.familyRoot) {
    const fam = db.prepare(`SELECT id FROM family WHERE root_code = ?`).get(input.familyRoot) as { id: number } | undefined;
    if (!fam) throw new Error(`unknown family root: ${input.familyRoot}`);
    familyId = fam.id;
  }
  if ((input.status ?? 'active') === 'active') {
    const meaningConflicts = meaningCollisionGuard(db, expansion, familyId);
    if (meaningConflicts.length) throw new Error(meaningCollisionMessage(expansion, meaningConflicts));
  }
  const tier = input.tier ?? (input.code.length === 1 ? 'premium' : input.code.length === 2 ? 'scarce' : input.code.length === 3 ? 'standard' : 'tail');
  // Alone-position rule: a registered one-character code resolves only as a
  // whole message. Only native catalogue rows (`u`, `k`), which seeding and
  // peer replay write, may resolve anywhere; a caller cannot opt a new code out.
  if (input.code.length === 1 && (input.layer ?? 'core') !== 'native' && input.standaloneOnly === false) {
    throw new Error(`alone-position rule: ${input.code} is a one-character code, so it resolves only as a standalone message — it cannot be added to resolve inside a sentence`);
  }
  // Premium tier is closed by default: a hard cap of PREMIUM_CAP REGISTERED
  // assignments (standalone-position codes). Native 1-char catalogue rows
  // (u, k) resolve naturally and do not consume registered slots.
  const standalone = input.standaloneOnly ?? (tier === 'premium' && (input.layer ?? 'core') !== 'native');
  if (tier === 'premium' && (input.status ?? 'active') === 'active' && standalone) {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`).get() as { n: number }).n;
    if (n >= PREMIUM_CAP) throw new Error(`premium tier is capped at ${PREMIUM_CAP} registered (standalone) assignments`);
  }
  const result = db.prepare(
    `INSERT INTO entry (sync_id, code, expansion, definition, semantics, type, tier, layer, family_id, scope, status, standalone_only)
     VALUES (@syncId, @code, @expansion, @definition, @semantics, @type, @tier, @layer, @familyId, @scope, @status, @standalone)`
  ).run({
    syncId: input.syncId ?? randomUUID(), code: input.code, expansion, definition: input.definition ?? null,
    semantics: input.semantics ?? null, type: input.type, tier, layer: input.layer ?? 'core',
    familyId, scope: input.scope ?? 'global', status: input.status ?? 'active',
    standalone: standalone ? 1 : 0,
  });
  const id = Number(result.lastInsertRowid);
  db.prepare(
    `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin) VALUES (?, NULL, ?, ?, ?, ?)`
  ).run(id, `${input.code} = ${expansion} (${input.type}, ${input.status ?? 'active'})`, auth.reason ?? '', auth.approvedBy, auth.origin ?? SEAT);
  return db.prepare(`SELECT * FROM entry WHERE id = ?`).get(id) as EntryRow;
}

// NOTE: there is deliberately NO exported entry-content writer here.
// `createEntry` above mints a new entry (guarded by the collision guard, the
// typology rule and the premium cap). Changing an entry that already exists —
// content or status — is reachable only through `applyLifecycle` in
// lifecycle.ts, which owns both writers as module-private functions. Anything
// exported from this module that could UPDATE an entry would be a path around
// the confirmation, transition, class-X, premium-cap and version guards, and
// would make the lifecycle contract advisory rather than authoritative.

// ── Alone-position resolution (grammar rules 1–2) ────────────────────────────
// A standalone_only entry resolves ONLY when the code is the entire message /
// reply token. In any other position the token stays natural English.

export type TextResolution = {
  text: string;
  resolved: { token: string; expansion: string; type: string; semantics?: string | null; definition?: string | null }[];
};

export function resolveToken(db: Db, token: string, standalone: boolean): EntryRow | null {
  const row = db.prepare(
    `SELECT e.* FROM entry e WHERE e.code = ? COLLATE NOCASE AND e.status = 'active'
     UNION ALL
     SELECT e.* FROM entry e JOIN alias a ON a.entry_id = e.id
     WHERE a.phrase = ? COLLATE NOCASE AND e.status = 'active'
     LIMIT 1`
  ).get(token, token) as EntryRow | undefined;
  if (!row) return null;
  if (row.standalone_only && !standalone) return null;   // alone-position rule
  return row;
}

export function resolveText(db: Db, text: string): TextResolution {
  const trimmed = text.trim();
  // Whole message is a single registered token (incl. premium standalone codes).
  const whole = resolveToken(db, trimmed, true);
  if (whole) {
    return {
      text: whole.expansion,
      resolved: [{ token: trimmed, expansion: whole.expansion, type: whole.type, semantics: whole.semantics, definition: whole.definition }],
    };
  }
  const resolved: TextResolution['resolved'] = [];
  const words = trimmed.split(/(\s+)/);      // keep whitespace segments
  const isWord = (s: string) => !/^\s*$/.test(s);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const seg = words[i];
    if (!isWord(seg)) { out.push(seg); continue; }
    // Two-token codes ('op smry') get first shot at the window.
    const nextWord = words[i + 2];
    if (nextWord && isWord(nextWord)) {
      const pair = resolveToken(db, `${seg} ${nextWord}`, false);
      if (pair) {
        out.push(pair.expansion);
        resolved.push({ token: `${seg} ${nextWord}`, expansion: pair.expansion, type: pair.type, semantics: pair.semantics, definition: pair.definition });
        i += 2;
        continue;
      }
    }
    const bare = seg.replace(/[?!.,;:]+$/, '');
    const tail = seg.slice(bare.length);
    const hit = resolveToken(db, bare, false);
    if (hit) {
      out.push(hit.expansion + tail);
      resolved.push({ token: bare, expansion: hit.expansion, type: hit.type, semantics: hit.semantics, definition: hit.definition });
    } else {
      out.push(seg);
    }
  }
  return { text: out.join(''), resolved };
}
