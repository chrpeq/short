// Authoring advisories — nonblocking notes shown when an entry is written or
// checked. They never change a meaning, never refuse a
// save, call no model and add no approval step: they put possible spelling
// slips and near neighbours in front of the owner, who decides.

import { existsSync, readFileSync } from 'node:fs';
import type { Db } from './sqlite.js';
import { paths } from './paths.js';

export type Advisory = {
  /** Words found in no dictionary form, no British/Australian variant and no
   * other registry entry. */
  spelling: { field: 'expansion' | 'definition' | 'semantics'; word: string }[];
  /** Active codes one edit away, or one a prefix of the other. */
  nearCode: { code: string; expansion: string; relation: 'one edit apart' | 'prefix' }[];
  /** Active entries whose expansions share most of their content words. */
  nearMeaning: { code: string; expansion: string; shared: string[] }[];
};

type Input = {
  code: string; expansion: string; definition?: string | null; semantics?: string | null;
  id?: number; family_id?: number | null;
};

let words: Set<string> | null = null;
function dictionaryWords(): Set<string> {
  if (words) return words;
  words = new Set(
    existsSync(paths.dict)
      ? readFileSync(paths.dict, 'utf8').split('\n').map((w) => w.trim().toLowerCase()).filter(Boolean)
      : [],
  );
  return words;
}

// Regular British/Australian spellings and inflections, reduced to a form the
// American list holds: summarise → summarize, colour → color, centre → center,
// travelled → traveled, catalogue → catalog, analyse → analyze.
function variants(w: string): string[] {
  const out = new Set<string>([w]);
  const add = (v: string) => { if (v.length > 1) out.add(v); };
  for (const base of [...out]) {
    add(base.replace(/'s$/, ''));
    add(base.replace(/s$/, '')); add(base.replace(/es$/, ''));
    add(base.replace(/ed$/, '')); add(base.replace(/ed$/, 'e')); add(base.replace(/d$/, ''));
    add(base.replace(/ing$/, '')); add(base.replace(/ing$/, 'e'));
    add(base.replace(/ly$/, ''));
  }
  for (const base of [...out]) {
    add(base.replace(/is(e|ed|es|ing|ation|ations|er|ers)$/, 'iz$1'));
    add(base.replace(/ys(e|ed|es|ing)$/, 'yz$1'));
    add(base.replace(/our/, 'or'));
    add(base.replace(/re$/, 'er'));
    add(base.replace(/ogue$/, 'og'));
    add(base.replace(/mme$/, 'm'));
    add(base.replace(/ll(ed|ing|er|ers)$/, 'l$1'));
    add(base.replace(/^(.+)ce$/, '$1se')); add(base.replace(/^(.+)se$/, '$1ce'));
  }
  return [...out];
}

const known = (w: string, local: Set<string>) => {
  const dict = dictionaryWords();
  return variants(w).some((v) => dict.has(v) || local.has(v));
};

// Code-like spans are not prose: paths, backticked code, URLs, #x tokens.
const stripCode = (text: string) => text
  .replace(/`[^`]*`/g, ' ')
  .replace(/\b\w+:\/\/\S+/g, ' ')
  .replace(/\S*[/\\]\S*/g, ' ')
  .replace(/#\S+/g, ' ');

function spelling(text: string, local: Set<string>): string[] {
  if (!dictionaryWords().size) return [];          // no word list on this seat: no advice
  const out: string[] = [];
  for (const raw of stripCode(text).match(/[A-Za-z][A-Za-z'’-]*/g) ?? []) {
    const tok = raw.replace(/[’]/g, "'").replace(/^'+|'+$/g, '');
    if (tok.length < 4) continue;                   // abbreviations and short codes
    if (/[A-Z]/.test(tok.slice(1))) continue;       // acronyms and camelCase identifiers
    const w = tok.toLowerCase();
    if (known(w, local)) continue;
    if (w.includes('-') && w.split('-').every((s) => s.length < 4 || known(s, local))) continue;
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

function oneEdit(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let d = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false;
    return d === 1;
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true;
  return false;
}

const STOP = new Set(('the this that with from into onto what when which while your you and for are was were have has '
  + 'not but all any can its our out per via who how why one two').split(' '));
const contentWords = (text: string) =>
  new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)));

/** Advisories for an entry being written. Bounded: one pass over active
 * entries (a few hundred rows); the dictionary is read once per process. */
export function authoringAdvisory(db: Db, input: Input): Advisory {
  const code = String(input.code ?? '').trim().toLowerCase();
  const expansion = String(input.expansion ?? '');
  const others = db.prepare(
    `SELECT id, code, expansion, definition, semantics, family_id, status FROM entry
      WHERE lower(code) != @code AND (@id IS NULL OR id != @id)`,
  ).all({ code, id: input.id ?? null }) as {
    id: number; code: string; expansion: string; definition: string | null; semantics: string | null;
    family_id: number | null; status: string;
  }[];

  // Proper and local vocabulary: every word the owner already uses elsewhere
  // in the register, plus every code.
  const local = new Set<string>();
  for (const o of others) {
    local.add(o.code.toLowerCase());
    for (const t of [o.expansion, o.definition, o.semantics]) {
      for (const w of (t ?? '').toLowerCase().match(/[a-z][a-z'-]*/g) ?? []) local.add(w);
    }
  }
  const spellingOut: Advisory['spelling'] = [];
  for (const field of ['expansion', 'definition', 'semantics'] as const) {
    for (const word of spelling(String(input[field] ?? ''), local)) spellingOut.push({ field, word });
  }

  const sameFamily = (o: { family_id: number | null }) =>
    input.family_id !== undefined && input.family_id !== null && o.family_id === input.family_id;
  const active = others.filter((o) => o.status === 'active' && !sameFamily(o));

  const nearCode: Advisory['nearCode'] = [];
  if (code.length >= 2) {
    for (const o of active) {
      const c = o.code.toLowerCase();
      if (oneEdit(code, c)) nearCode.push({ code: o.code, expansion: o.expansion, relation: 'one edit apart' });
      else if (c.length >= 2 && (c.startsWith(code) || code.startsWith(c))) {
        nearCode.push({ code: o.code, expansion: o.expansion, relation: 'prefix' });
      }
    }
  }

  const mine = contentWords(expansion);
  const nearMeaning: Advisory['nearMeaning'] = [];
  if (mine.size) {
    const scored = active.map((o) => {
      const theirs = contentWords(o.expansion);
      const shared = [...mine].filter((w) => theirs.has(w));
      return { o, shared, score: theirs.size ? shared.length / Math.min(mine.size, theirs.size) : 0 };
    }).filter((s) => s.shared.length && s.score >= 0.6)
      .sort((a, b) => b.score - a.score || a.o.code.length - b.o.code.length || a.o.code.localeCompare(b.o.code));
    for (const s of scored.slice(0, 5)) nearMeaning.push({ code: s.o.code, expansion: s.o.expansion, shared: s.shared });
  }

  return { spelling: spellingOut, nearCode: nearCode.slice(0, 8), nearMeaning };
}
