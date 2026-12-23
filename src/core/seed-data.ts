// Sample seed — a starter registry of general chat shorthand, shipped so a
// fresh install has something to resolve and the test suite has a known shape.
//
// The codes and their A–X classes come from the author's first registry: the
// classes are the aggregate results of a seed benchmark run on 2026-08-27 with
// the codex and claude CLIs (per-probe outputs were not retained, so only the
// class is carried). Entries that described the author's own files or people
// were rewritten or dropped. Replace it with your own vocabulary: edit this
// file before the first `pnpm seed`, or add codes with `short add`.

export type SeedEntry = {
  code: string;
  expansion: string;
  type: 'expansion' | 'term' | 'directive';
  tier: 'premium' | 'scarce' | 'standard' | 'tail';
  layer: 'native' | 'core' | 'personal' | 'domain';
  status: 'active' | 'candidate' | 'reserved' | 'retired';
  definition?: string;
  semantics?: string;
  standaloneOnly?: boolean;
  family?: string;      // family root_code
  aliases?: string[];
  fPerWeek?: number;    // corpus-seed usage count
  class?: 'A' | 'B' | 'C' | 'D' | 'X';
};

const tierFor = (code: string): SeedEntry['tier'] =>
  code.length === 1 ? 'premium' : code.length === 2 ? 'scarce' : code.length === 3 ? 'standard' : 'tail';

const e = (code: string, expansion: string, over: Partial<SeedEntry> = {}): SeedEntry => ({
  code, expansion, type: 'expansion', tier: tierFor(code), layer: 'core', status: 'active', ...over,
});

// ── Native layer (catalogued; zero teaching; never reassign) ──────────────────
const native: SeedEntry[] = [
  e('atm', 'at the moment', { layer: 'native', class: 'A' }),
  e('bc', 'because', { layer: 'native', class: 'A' }),
  e('b4', 'before', { layer: 'native', class: 'A' }),
  e('gh', 'GitHub', { layer: 'native', class: 'A' }),
  e('ht', 'how-to', { layer: 'native', class: 'A' }),
  e('pg', 'Postgres', { layer: 'native', class: 'B' }),
  e('su', 'super user', { layer: 'native', class: 'B' }),
  e('u', 'you', { layer: 'native', class: 'A' }),
  e('k', 'okay', { layer: 'native', class: 'A' }),
  e('del', 'delete', { layer: 'native', class: 'A' }),
  e('rn', 'rename', { layer: 'native', class: 'A' }),
  e('ss', 'screenshot', { layer: 'native', class: 'A' }),
  e('ws', 'workspace', { layer: 'native', class: 'A', fPerWeek: 21 }),
  e('sys', 'system', { layer: 'native', class: 'A', fPerWeek: 15 }),
  e('cmd', 'command', { layer: 'native', class: 'A' }),
  e('prj', 'project', { layer: 'native', class: 'A' }),
  e('srv', 'server', { layer: 'native', class: 'A' }),
  e('mod', 'modify', { layer: 'native', class: 'A' }),
  e('inst', 'instructions', { layer: 'native', class: 'A' }),
  e('upg', 'upgrade', { layer: 'native', class: 'A' }),
  e('util', 'utility', { layer: 'native', class: 'A' }),
  e('chk', 'check', { layer: 'native', class: 'A' }),
  e('pc', 'PC (computer)', { layer: 'native', class: 'A' }),
];

// ── Core/personal active layer (taught by registry) ──────────────────────────
const core: SeedEntry[] = [
  e('cc', 'continue', { class: 'C', fPerWeek: 5, family: 'cc' }),
  e('wi', 'what is …?', { class: 'C', fPerWeek: 3 }),
  e('wut', 'what do you think?', { class: 'B', fPerWeek: 2, family: 'wut', aliases: ['wyt'] }),
  e('wta', 'what is this about?', { class: 'C', fPerWeek: 1 }),
  e('cuu', 'confirm you understand', {
    type: 'directive', class: 'D', fPerWeek: 1,
    semantics: 'Explicitly confirm understanding of the preceding instruction before doing anything else.',
  }),
  e('r&a', 'review and advise', {
    type: 'directive', class: 'B', fPerWeek: 2, family: 'r', aliases: ['ra'],
    semantics: 'Review the subject and report findings/advice only — do not implement changes.',
  }),
  e('pmo', 'plan mode only — no terminal commands', {
    type: 'directive', class: 'C', fPerWeek: 1, family: 'pmo',
    semantics: 'Plan mode only — no terminal commands, no execution of any kind.',
  }),
  e('fst', 'file stats: char/token/word counts', {
    type: 'directive', class: 'C', fPerWeek: 1,
    semantics: 'Report character, token, and word counts for the file in question.',
  }),
  e('lat', 'latest status of …', { class: 'A', fPerWeek: 7, family: 'lat' }),
  e('tf', 'task file', {
    type: 'term', class: 'C', fPerWeek: 20,
    definition: 'The written task record for the current piece of work. (Collides with Terraform in a dev context; the registry definition resolves it.)',
  }),
  e('us', 'you and me — the user and the AI, as a working pair', {
    type: 'term', class: 'D', fPerWeek: 3,
    definition: 'You and me — the user and the AI, as a working pair.',
  }),
  e('ey', 'explain yourself — what do you mean?', { class: 'D', fPerWeek: 1 }),
  e('ex', 'explain', { class: 'B', fPerWeek: 3, family: 'ex' }),
  e('du', 'Demo User', {
    type: 'term', class: 'B', fPerWeek: 1,
    definition: 'The seeded Demo User identity used in demo/sandbox data.',
  }),
  e('iw', 'improve wording', { class: 'D', fPerWeek: 1 }),
  e('fn', 'file name', { class: 'C', fPerWeek: 3 }),
  e('fo', 'file output', { class: 'C', fPerWeek: 1 }),
  e('fi', 'file input', { class: 'C', fPerWeek: 1 }),
  e('op', 'output', { class: 'C', fPerWeek: 1 }),
  e('op smry', 'output summary of this chat', { class: 'D', fPerWeek: 1, tier: 'tail' }),
  e('pert', 'pertinent', { class: 'D', fPerWeek: 1 }),
  e('rp', 'report', { class: 'C', fPerWeek: 1, aliases: ['rpt'] }),
  e('rs', 'restart', { class: 'C', fPerWeek: 1 }),
  e('ts', 'troubleshooting', { class: 'B', fPerWeek: 5 }),
  e('dt', 'determine', { class: 'C', fPerWeek: 1 }),
  e('dtv', 'directive', { class: 'D', fPerWeek: 1 }),
  e('bi', 'background info', { class: 'D', fPerWeek: 1, family: 'bi' }),
  e('bk', 'backup', { class: 'D', fPerWeek: 1, aliases: ['bak'] }),
  e('cv', 'convert', { class: 'D', fPerWeek: 1, aliases: ['cvt'] }),
  e('hn', 'hostname', { class: 'D', fPerWeek: 1 }),
  e('ln', 'link', { class: 'D', fPerWeek: 1, aliases: ['lnk'] }),
  e('ne', 'non-existent', { class: 'D', fPerWeek: 1 }),
  e('scr', 'script', { class: 'C', fPerWeek: 1 }),
  e('sst', 'spreadsheet', { class: 'C', fPerWeek: 1 }),
  e('ag', 'all good', { class: 'C', fPerWeek: 1 }),
  e('req', 'requirement', { class: 'B', fPerWeek: 2 }),
  e('def', 'default', { class: 'B', fPerWeek: 1 }),
  e('upd', 'update', { class: 'B', fPerWeek: 4, aliases: ['ud'] }),
  e('svc', 'service', { class: 'A', fPerWeek: 1 }),
  e('no-con', 'unable to connect', { class: 'D', fPerWeek: 1, tier: 'tail' }),
  // Literal word forms: one entry per form, never an inflection rule. Their
  // classes come from recorded benchmark runs (eval/fixtures), not the seed.
  e('eff', 'efficient', { fPerWeek: 1 }),
  e('effcy', 'efficiency', { fPerWeek: 1 }),
  e('co', 'company', { class: 'B', fPerWeek: 1 }),
];

// ── Premium 1-char set (standalone-position only) ────────────────────────────
const p = (code: string, expansion: string, over: Partial<SeedEntry> = {}): SeedEntry =>
  e(code, expansion, { tier: 'premium', standaloneOnly: true, ...over });

const premium: SeedEntry[] = [
  p('c', 'continue', { family: 'cc' }),
  p('d', 'done', { class: 'A', fPerWeek: 2 }),
  p('e', 'explain this / the latest output', { family: 'ex' }),
  p('f', 'fix this'),
  p('g', 'go — proceed, approved'),
  p('h', 'how? — how does this work / how do we do this'),
  p('i', 'more info / background on this', { family: 'bi' }),
  p('m', 'more — expand on that'),
  p('p', 'plan mode only — no execution', {
    type: 'directive', family: 'pmo',
    semantics: 'Standalone trigger for the pmo directive: plan mode only, no terminal commands.',
  }),
  p('q', 'question — clarification incoming', {
    type: 'directive',
    semantics: 'A clarification question is coming next — hold execution until it is answered.',
  }),
  p('r', 'review this / the latest', { family: 'r' }),
  p('s', 'status — what is the latest?', { family: 'lat' }),
  p('w', 'what do you think?', { family: 'wut' }),
  p('x', 'stop / reject that', {
    type: 'directive',
    semantics: 'Stop the current action / reject the latest proposal.',
  }),
];

// ── Retired (class X — poisoned by a dominant native reading) ────────────────
const retired: SeedEntry[] = [
  e('utc', 'Coordinated Universal Time (native)', {
    status: 'retired', layer: 'native', class: 'X',
    definition: 'Was "unable to connect" — retired after the seed benchmark; meaning moved to no-con. utc reverts to native UTC.',
  }),
  e('n', 'no / not (native negation)', {
    status: 'retired', layer: 'native', class: 'X',
    definition: 'Was "efficiency" — retired after the seed benchmark; meaning moved to effcy. n reverts to native negation.',
  }),
  e('cos', 'cosine / because (native)', {
    status: 'retired', layer: 'native', class: 'X',
    definition: 'Was "companies" — retired after the seed benchmark; meaning moved to co = company (singular form).',
  }),
];

// ── Reserved catalogue (never assign; collision protection) ──────────────────
const rsv = (code: string, expansion: string): SeedEntry =>
  e(code, expansion, { status: 'reserved', layer: 'native' });

const reserved: SeedEntry[] = [
  rsv('y', 'yes / why — ambiguous, do not assign'),
  rsv('a', 'article/variable — premium slot held free'),
  rsv('b', 'be/variable — premium slot held free'),
  rsv('l', 'list/variable — premium slot held free'),
  rsv('o', 'zero/oh — premium slot held free'),
  rsv('t', 'time/variable — premium slot held free'),
  rsv('v', 'version / verbose — do not assign'),
  rsv('z', 'variable — premium slot held free'),
  rsv('j', 'variable — premium slot held free'),
  rsv('cont', 'continue (models’ preferred long-safe form)'),
  rsv('mk', 'make / create (model preference)'),
  rsv('fx', 'fix (model preference)'),
  rsv('root', 'superuser'),
  rsv('out', 'output'),
];

export const seedEntry: SeedEntry[] = [...native, ...core, ...premium, ...retired, ...reserved];

export const seedFamily: { root: string; note: string }[] = [
  { root: 'cc', note: 'continue family: cc (any position), c (standalone ACK)' },
  { root: 'ex', note: 'explain family: ex (command position), e (standalone — explain the latest output)' },
  { root: 'wut', note: 'opinion family: wut/wyt (any position), w (standalone)' },
  { root: 'lat', note: 'status family: lat (command position), s (standalone)' },
  { root: 'bi', note: 'background-info family: bi (any position), i (standalone — more info on this)' },
  { root: 'pmo', note: 'plan-mode family: pmo (directive), p (standalone trigger)' },
  { root: 'r', note: 'review family: r (standalone), r&a/ra (review and advise directive)' },
];

// Remaps recorded at seed time so change_log carries provenance from day one.
export const seedChangeLog: { code: string; old: string; new_: string; reason: string; approvedBy: string }[] = [
  { code: 'utc', old: 'unable to connect', new_: 'RETIRED — reverts to native UTC; meaning moved to no-con',
    reason: 'Seed benchmark: class X (UTC dominates in all models).', approvedBy: 'sample seed' },
  { code: 'n', old: 'efficiency', new_: 'RETIRED — reverts to native negation; meaning moved to effcy',
    reason: 'Seed benchmark: class X (no/not dominates in command position).', approvedBy: 'sample seed' },
  { code: 'cos', old: 'companies', new_: 'RETIRED — meaning moved to co = company (singular form)',
    reason: 'Seed benchmark: class X (cosine/’cause dominates).', approvedBy: 'sample seed' },
];

/** Date the sample classes and usage figures were measured. */
export const SEED_DATE = '2026-08-27';
export const SEED_BENCHMARK_MODEL = 'seed aggregate (codex and claude CLIs; per-probe outputs not retained)';
export const SEED_USAGE_SOURCE = 'sample-seed';
/** Recorded as sync_meta.shared_seed: two installs seeded from this same data
 * share this baseline, so peer sync can count the seed usage once. */
export const SEED_ID = 'short sample seed v1';
