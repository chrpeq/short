// Corpus module — rolling ingestion of the owner's own typing.
// Ingests OWNER-TYPED user messages only, from Claude Code transcripts and Codex
// session logs. Local-only; aggregates only (term frequencies per ISO week) are
// persisted — no message text is ever stored in short.db.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './sqlite.js';
import { paths } from './paths.js';

// Read at call time so tests can point runs at fixture directories. The
// transcript trees are resolved in paths.ts (the running user's home); each
// seat ingests only what was typed on it, and the aggregates merge when peers
// sync.
const claudeDir = () => paths.corpusClaude;
const codexDir = () => paths.corpusCodex;

function* walk(dir: string, ext: string): Generator<string> {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) yield* walk(p, ext);
    else if (name.endsWith(ext)) yield p;
  }
}

/** True for genuine human-typed turns; drops tool results, hooks, system wrappers,
 * instruction payloads, and pasted content the owner did not type as commands. */
function isOwnerText(text: string): boolean {
  if (!text || text.length > 4000) return false;   // pasted dumps aren't typed commands
  if (/^\s*</.test(text)) return false;            // XML-ish wrappers (reminders, notifications, env context)
  if (/^\s*\[Request interrupted/.test(text)) return false;
  if (/^Caveat: /.test(text)) return false;        // transcript preamble wrapper
  if (/Startup Context:|AGENTS\.md|auto-ingested|refs-read/.test(text)) return false;  // injected instruction/template payloads
  if (/^\s*(\{|\[|```)/.test(text)) return false;  // pasted JSON/code blocks
  const lines = text.split('\n').length;
  if (lines > 25) return false;                    // long multi-line pastes are content, not commands
  return true;
}

// Terms that must never persist as aggregates: the ingestion contract is no
// names, credentials or confidential strings. Built in: credential-adjacent
// vocabulary and AI-harness template words, which are the same for everyone.
// Personal names, client names and project identifiers are specific to each
// owner, so they belong in <state dir>/corpus-denylist.txt (one term per line,
// `#` comments), which is merged in at every run.
const CORPUS_DENY = new Set([
  // credential-adjacent vocabulary
  'password', 'passwd', 'secret', 'credential', 'apikey', 'auth', 'oauth', 'login',
  // harness/template vocabulary (machine payloads, not owner intent)
  'startup', 'developer', 'environment', 'system', 'assistant', 'claude', 'codex',
  'gemini', 'agents', 'ingested', 'speakable', 'sandbox', 'transcript',
]);

function denylist(): Set<string> {
  const merged = new Set(CORPUS_DENY);
  try {
    const extra = readFileSync(paths.corpusDenylist, 'utf8');
    for (const line of extra.split('\n')) {
      const t = line.trim().toLowerCase();
      if (t && !t.startsWith('#')) merged.add(t);
    }
  } catch { /* optional file */ }
  return merged;
}

// ALLOWLIST core: only an explicitly approved command-intent vocabulary may
// persist. Nothing outside the approved set — dictionary word or not — lands in
// corpus_term, so lowercase company/personal names (acme, meridian) are blocked
// even when they are English words. Three approved sources:
//   1. INTENT_VOCABULARY — curated command verbs/nouns shipped with the app
//   2. the registry's own expansion words (the owner ratified those meanings)
//   3. <state dir>/corpus-allowlist.txt — owner-approved additions
export const INTENT_VOCABULARY = new Set(`
add remove create delete update fix check review explain continue restart backup
convert determine improve report search resolve build deploy install upgrade test
run open close save load copy move rename show hide list find replace verify
confirm plan execute schedule sync merge split format print export import extract
generate analyse analyze compare summarise summarize translate write read edit
draft send receive reply forward attach download upload link unlink enable
disable start stop pause resume monitor watch log trace debug profile optimise
optimize refactor document comment tag label sort filter group count measure
calculate estimate remind notify alert warn approve reject ratify propose defer
archive restore purge clean clear reset configure setup migrate rollback release
publish register subscribe complete finish begin implement address outline spawn
file folder directory path name text word line page table column row cell
database record entry field query index schema server client service process
task job queue message chat session config setting option flag parameter
argument value default status state result output input error warning issue bug
feature module component function method object variable constant array string
number date time week month year user owner admin account project workspace
system network port host domain browser window tab screen display keyboard
audio video image photo summary note version history change request response
question answer example latest current active pending blocked deferred local
remote global internal external standard convention structure reference
shorthand abbreviation registry candidate conflict benchmark corpus usage
statistic view detail overview singular plural naming timestamp header checklist
handover phase gate decision terminal command script alias template snapshot
first second next last new old good bad ready done wrong right correct
`.trim().split(/\s+/));

function allowlistFile(): Set<string> {
  const out = new Set<string>();
  try {
    const extra = readFileSync(paths.corpusAllowlist, 'utf8');
    for (const line of extra.split('\n')) {
      const t = line.trim().toLowerCase();
      if (t && !t.startsWith('#')) out.add(t);
    }
  } catch { /* optional file */ }
  return out;
}

/** A token safe to persist as an aggregate: word-shaped, on the approved
 * command-intent allowlist (curated + registry expansions + owner file), and
 * not on the sensitive-term denylist. Registered codes (b4, tf, …) still count
 * via the in-memory counts map used for usage attribution — this gate is for
 * PERSISTENCE into corpus_term only. */
export function isPersistableTerm(
  term: string,
  deny: Set<string> = denylist(),
  extraAllow: Set<string> = new Set(),
): boolean {
  if (!/^[a-z][a-z&-]{0,19}$/.test(term)) return false;  // no digits, no '#'
  if (term.length >= 16) return false;                   // long random-ish strings
  if (/(.)\1{3,}/.test(term)) return false;              // aaaa-style noise
  if (deny.has(term)) return false;                      // sensitive English words
  const segments = term.split(/[&-]/).filter(Boolean);
  if (!segments.length) return false;
  const approved = (s: string) => INTENT_VOCABULARY.has(s) || extraAllow.has(s);
  return segments.every(approved) || extraAllow.has(term);
}

function extractClaudeMessages(file: string, out: { text: string; when: string }[]): void {
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { return; }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (obj.type !== 'user') continue;
    const msg = obj.message as { role?: string; content?: unknown } | undefined;
    if (msg?.role !== 'user') continue;
    const content = msg.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      // tool_result blocks are machine turns — only plain text blocks count
      const texts = content.filter((c: { type?: string }) => c?.type === 'text') as { text: string }[];
      if (texts.length !== content.length) continue;
      text = texts.map((t) => t.text).join('\n');
    }
    if (isOwnerText(text)) out.push({ text, when: String(obj.timestamp ?? '') });
  }
}

function extractCodexMessages(file: string, out: { text: string; when: string }[]): void {
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { return; }
  for (const line of raw.split('\n')) {
    if (!line.includes('"user"')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const payload = (obj.payload ?? obj) as Record<string, unknown>;
    if (payload.role !== 'user' && (payload.type !== 'message' || (payload as { role?: string }).role !== 'user')) continue;
    const content = payload.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = (content as { type?: string; text?: string }[])
        .filter((c) => c.type === 'input_text' || c.type === 'text').map((c) => c.text ?? '').join('\n');
    }
    if (text.startsWith('<')) continue;   // environment_context and wrapper blocks
    if (isOwnerText(text)) out.push({ text, when: String(obj.timestamp ?? payload.timestamp ?? '') });
  }
}

const isoWeek = (dateStr: string): string => {
  const d = dateStr ? new Date(dateStr) : new Date();
  if (Number.isNaN(d.getTime())) return 'unknown';
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
};

export async function runCorpus(db: Db): Promise<{ runId: number; messages: number; terms: number; weeks: number }> {
  const startedAt = new Date().toISOString();
  const messages: { text: string; when: string }[] = [];
  for (const f of walk(claudeDir(), '.jsonl')) extractClaudeMessages(f, messages);
  for (const f of walk(codexDir(), '.jsonl')) extractCodexMessages(f, messages);

  // Aggregate: token frequency per ISO week. Tokens are lowercased words/codes;
  // only the counts are stored, satisfying the aggregates-only privacy rule.
  // standaloneCounts tracks messages whose ENTIRE text is one token — the only
  // occurrences that count as usage for alone-position (1-char) codes, since
  // "i" inside a sentence is the English pronoun, not the code.
  const counts = new Map<string, number>();   // `${term} ${week}` -> n
  const standaloneCounts = new Map<string, number>();
  for (const m of messages) {
    const week = isoWeek(m.when);
    const whole = m.text.trim().toLowerCase();
    if (/^[a-z][a-z0-9&#-]{0,19}$/.test(whole)) {
      standaloneCounts.set(whole, (standaloneCounts.get(whole) ?? 0) + 1);
    }
    const tokens = m.text.toLowerCase().match(/[a-z][a-z0-9&#-]{0,19}/g) ?? [];
    for (const t of new Set(tokens)) {        // per-message presence, not raw repeats
      const key = `${t} ${week}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const tx = db.transaction(() => {
    const run = db.prepare(
      `INSERT INTO corpus_run (started_at, finished_at, message_count, source_note)
       VALUES (?, datetime('now','localtime'), ?, ?)`
    ).run(startedAt, messages.length, `claude:${claudeDir()} codex:${codexDir()} (owner-typed turns only)`);
    const runId = Number(run.lastInsertRowid);
    const ins = db.prepare(`INSERT OR REPLACE INTO corpus_term (term, week, count, run_id) VALUES (?, ?, ?, ?)`);
    const deny = denylist();
    // Registry expansion words are owner-ratified meanings — approved vocabulary.
    const extraAllow = allowlistFile();
    for (const r of db.prepare(`SELECT expansion FROM entry WHERE status='active'`).all() as { expansion: string }[]) {
      for (const w of r.expansion.toLowerCase().split(/[^a-z&-]+/)) if (w.length > 1 && !deny.has(w)) extraAllow.add(w);
    }
    // Retroactive redaction: current policy governs ALL retained rows, not just
    // new inserts — a term denied (or no longer approved) since an earlier run
    // is purged from historical corpus_term data in the same transaction.
    const retained = db.prepare(`SELECT DISTINCT term FROM corpus_term`).all() as { term: string }[];
    const purge = db.prepare(`DELETE FROM corpus_term WHERE term = ?`);
    for (const r of retained) {
      if (!isPersistableTerm(r.term, deny, extraAllow)) purge.run(r.term);
    }
    for (const [key, n] of counts) {
      if (n < 2) continue;                    // noise floor: singleton tokens are not signal
      const [term, week] = key.split(' ');
      if (!isPersistableTerm(term, deny, extraAllow)) continue; // privacy gate: approved vocabulary only
      ins.run(term, week, n, runId);
    }
    // Refresh registry usage from corpus evidence for registered codes.
    // Alone-position and 1-char codes count only whole-message occurrences —
    // inline "i"/"u" are English words, not code usage.
    const codes = db.prepare(
      `SELECT id, code, standalone_only, LENGTH(code) AS len FROM entry WHERE status = 'active'`
    ).all() as { id: number; code: string; standalone_only: number; len: number }[];
    const upd = db.prepare(
      `INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, ?, date('now','localtime'), 'corpus')
       ON CONFLICT (entry_id, source_tool) DO UPDATE SET count = excluded.count, last_used = date('now','localtime')`
    );
    const del = db.prepare(`DELETE FROM usage WHERE entry_id = ? AND source_tool = 'corpus'`);
    // Multi-token codes ('op smry') are counted as whole phrases per message;
    // their component tokens are then EXCLUDED from the single-token totals so
    // one typed "op smry" never also counts as a use of "op".
    const phraseTotals = new Map<string, number>();
    for (const c of codes) {
      if (!c.code.includes(' ')) continue;
      const phrase = c.code.toLowerCase();
      // Boundary-aware: 'noop smry' and 'op smrything' must NOT count 'op smry'.
      const re = new RegExp(`(?:^|[^a-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`);
      let n = 0;
      for (const m of messages) if (re.test(m.text.toLowerCase())) n++;
      phraseTotals.set(phrase, n);
    }
    for (const c of codes) {
      const code = c.code.toLowerCase();
      let total: number;
      if (code.includes(' ')) {
        total = phraseTotals.get(code) ?? 0;
      } else if (c.standalone_only || c.len === 1) {
        total = standaloneCounts.get(code) ?? 0;
      } else {
        total = 0;
        for (const [key, n] of counts) if (key.split(' ')[0] === code) total += n;
        for (const [phrase, pn] of phraseTotals) {
          if (phrase.split(' ').includes(code)) total -= pn;   // no double-count via phrases
        }
        if (total < 0) total = 0;
      }
      if (total > 0) upd.run(c.id, total);
      else del.run(c.id);   // clear stale attribution from an earlier, looser run
    }
    return runId;
  });
  const runId = tx();
  const weeks = new Set([...counts.keys()].map((k) => k.split(' ')[1])).size;
  return { runId, messages: messages.length, terms: counts.size, weeks };
}
