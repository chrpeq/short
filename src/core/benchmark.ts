// Benchmark module — N-model, re-runnable A–X classing of a code by how model
// CLIs read it without a glossary. Only candidate codes and their meanings are
// sent, never corpus text. Runs are triggered (CLI/API), never scheduled:
// each live run costs model tokens and is an owner decision. Where the
// answers come from (live CLIs or a recorded fixture) is probe.ts's concern.
//
// Classes: A — both models read the code as meant in both context frames and
// would themselves propose it; B — every model reads it as meant in at least
// one frame; C — at least one model does; D — none does; X — poisoned: a
// dominant, consistent competing reading that survives an adversarial check.

import type { Db } from './sqlite.js';
import { BenchmarkError, type ProbeKind, type ProbeModel, type ProbeSource } from './probe.js';

// Two context frames: the bare code, and the code inside a plausible command
// sentence.
const bareFramePrompt = (code: string) =>
  `In a human-to-AI chat, a user types just: "${code}". Without any special glossary, what is the single most likely intended meaning? Answer with the meaning only, max 8 words.`;

const sentenceFramePrompt = (code: string) =>
  `In a human-to-AI chat about their computer/work, a user types: "check the ${code} first". Without any special glossary, what does "${code}" most likely mean here? Answer with the meaning only, max 8 words.`;

const meaningToCodePrompt = (meaning: string) =>
  `What is the shortest abbreviation you would reliably understand for "${meaning}" in a chat command? Answer with the abbreviation only.`;

// Adversarial check (premium/scarce tiers, codes of two characters or fewer):
// present the code in a context that suggests its COMPETING meaning and see if
// the intended reading flips.
const adversarialPrompt = (code: string, intended: string, competing: string) =>
  `A user has told you that in their chat shorthand "${code}" means "${intended}". They are currently discussing ${competing}. They type: "${code}". What do they mean — their registered meaning, or something else? Answer with the meaning only, max 8 words.`;

// The competing meaning fed to the adversarial prompt must be independently
// identified — never the intended meaning itself. Prefer a frame answer that
// DISAGREED with the registered meaning; when both frames agreed, the caller
// elicits a competitor with an explicit "what else could it mean" probe.
/** A usable free-text answer: non-empty, not a recorded probe failure, and
 * short enough to be a meaning rather than an essay. */
const confident = (o: string): boolean => o.length > 0 && !o.startsWith('probe-error') && o.split(/\s+/).length <= 8;

export function pickCompetingMeaning(
  bareOut: string, sentOut: string, bareHit: boolean, sentHit: boolean,
): string | null {
  if (!bareHit && confident(bareOut)) return bareOut;
  if (!sentHit && confident(sentOut)) return sentOut;
  return null;   // no observed competitor — caller must elicit one explicitly
}

const elicitCompetitorPrompt = (code: string, intended: string) =>
  `Other than "${intended}", what is the most common OTHER meaning of the abbreviation "${code}"? Answer with that other meaning only, max 8 words. If there is none, answer "none".`;

/** A dominant competing meaning exists when both frames confidently read the
 * SAME different meaning and the model would not itself propose the code for
 * the intended one. Length-independent; exported for regression tests. */
export function hasDominantCompetitor(bareOut: string, sentOut: string, c2m: boolean, m2c: boolean): boolean {
  return !c2m && !m2c && confident(bareOut) && confident(sentOut) && sameCompetingMeaning(bareOut, sentOut);
}

/** Do two free-text answers name the same competing meaning? Strict: exact
 * normalized equality, phrase containment, or at least two shared content
 * words covering two-thirds of the larger answer. One shared word never
 * qualifies ('workspace folder' vs 'workspace configuration' are different). */
export function sameCompetingMeaning(a: string, b: string): boolean {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const words = (s: string) => new Set(s.split(' ').filter((w) => w.length > 3));
  const wa = words(na);
  const wb = words(nb);
  if (!wa.size || !wb.size) return false;
  let hits = 0;
  for (const w of wa) if (wb.has(w)) hits++;
  return hits >= 2 && hits / Math.max(wa.size, wb.size) >= 2 / 3;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9& ]/g, ' ').replace(/\s+/g, ' ').trim();

/** code→meaning agreement: the answer contains the meaning as a phrase, or
 * shares at least two-thirds of the meaning's content words as whole tokens.
 * Exported for regression tests. */
export function agrees(output: string, meaning: string): boolean {
  const o = norm(output);
  const m = norm(meaning);
  if (!o || !m) return false;
  if (o.includes(m)) return true;
  const oTokens = new Set(o.split(' '));
  const mTokens = new Set(m.split(' '));
  const words = m.split(' ').filter((w) => w.length > 2);
  if (!words.length) return oTokens.has(m);
  const hits = words.filter((w) => oTokens.has(w)).length;
  if (hits / words.length >= 2 / 3) return true;
  // Subset agreement: a short answer whose content words are ALL contained in
  // the meaning is a correct paraphrase ("Output summary." ⊂ "output summary of
  // this chat"), not a competitor.
  const answerWords = o.split(' ').filter((w) => w.length > 2);
  return answerWords.length >= 2 && answerWords.every((w) => mTokens.has(w));
}

/** meaning→code agreement: the answer must contain the code as an EXACT token
 * sequence — a contiguous run of whole tokens for multi-token codes ('op smry'),
 * never a substring ("done" must not satisfy code "d"). Exported for tests. */
export function m2cMatch(output: string, code: string): boolean {
  const oTokens = norm(output).split(' ').filter(Boolean);
  const cTokens = norm(code).split(' ').filter(Boolean);
  if (!cTokens.length) return false;
  for (let i = 0; i <= oTokens.length - cTokens.length; i++) {
    if (cTokens.every((t, j) => oTokens[i + j] === t)) return true;
  }
  return false;
}

/** Derive the A–X class from both-direction results across models.
 * X (poisoned) requires a DOMINANT competing meaning: both context frames land a
 * confident, MUTUALLY CONSISTENT different reading, the model does not itself
 * propose the code for the intended meaning, and (where run) the adversarial
 * probe flips. A probe error never contributes to X.
 * Exported pure function so classing is unit-testable without live models. */
export function classify(perModel: { c2m: boolean; c2mBoth?: boolean; m2c: boolean; conflicting: boolean; errored: boolean; flipped?: boolean | null; advRequired?: boolean }[]): 'A' | 'B' | 'C' | 'D' | 'X' | null {
  const usable = perModel.filter((r) => !r.errored);
  // No model answered: there is no evidence, so there is no class. D means
  // "models answered and none read it as meant", which nobody observed here.
  if (!usable.length) return null;
  // X needs a consistent competitor AND, where adversarial verification is
  // required (premium/scarce codes), a CONFIRMED flip — an errored/absent
  // adversarial result (flipped === null) can never poison a code.
  if (usable.some((r) => r.conflicting && (r.advRequired ? r.flipped === true : r.flipped !== false))) return 'X';
  // Class A demands BOTH context frames landing the meaning in every model
  // (bare AND command sentence); either frame suffices for B/C.
  // A and B both require COMPLETE cross-model evidence ("both models agree"):
  // a run where any model errored can reach at most C.
  const complete = usable.length === perModel.length;
  const c2mBothAll = usable.every((r) => r.c2mBoth === true);
  const c2mAll = usable.every((r) => r.c2m);
  const m2cAll = usable.every((r) => r.m2c);
  const c2mAny = usable.some((r) => r.c2m);
  const anyFlip = usable.some((r) => r.flipped === true);
  if (c2mBothAll && m2cAll && complete && !anyFlip) return 'A';
  if (c2mAll && complete) return 'B';
  if (c2mAny) return 'C';
  return 'D';
}

export type BenchmarkResult = {
  source: string;
  tested: { code: string; class: string }[];
  models: string[];
};

export async function runBenchmark(
  db: Db,
  source: ProbeSource,
  opts: { codes?: string[]; limit?: number } = {},
): Promise<BenchmarkResult> {
  if (!source.models.length) {
    throw new BenchmarkError('no_probe_source', `no probe source: ${source.label} offers no model`);
  }
  const models: ProbeModel[] = source.models;
  // Targets come from the registry AND the candidate queue, so optimiser
  // proposals can be benchmarked BEFORE ratification (the admission rule
  // requires evidence). Registry meaning wins when a code exists in both.
  const targets = (opts.codes?.length
    ? db.prepare(
        `SELECT code, expansion FROM entry WHERE code IN (${opts.codes.map(() => '?').join(',')})
         UNION SELECT candidate_code AS code, meaning AS expansion FROM candidate
         WHERE status = 'proposed' AND candidate_code IN (${opts.codes.map(() => '?').join(',')})
           AND candidate_code NOT IN (SELECT code FROM entry)`
      ).all(...opts.codes, ...opts.codes)
    : db.prepare(`SELECT code, expansion FROM entry WHERE status = 'active' ORDER BY LENGTH(code), code LIMIT ?`).all(opts.limit ?? 10)
  ) as { code: string; expansion: string }[];

  // A replay can only answer for the codes it recorded. Refuse BEFORE any
  // probe or write, so a fixture gap never turns into probe errors that would
  // be classed as D and stored as if measured.
  if (source.codes) {
    const missing = targets.filter((t) => !source.codes!.has(t.code.toLowerCase())).map((t) => t.code);
    if (missing.length) {
      throw new BenchmarkError('fixture_missing', `${source.label} has no recorded case for: ${missing.join(', ')}`);
    }
  }

  const tested: { code: string; class: string }[] = [];
  const versions: Record<string, string> = Object.fromEntries(models.map((m) => [
    m.name, source.kind === 'replay' ? `${m.version} [${source.label}]` : m.version,
  ]));
  const ask = (m: ProbeModel, kind: ProbeKind, code: string, meaning: string, prompt: string) =>
    m.probe({ kind, code, meaning, prompt });
  // Rows are buffered and written in one transaction at the end: a run either
  // stores classes that were all measured, or stores nothing.
  type Row = [string, string, string, string, string, string, number | null, string | null];
  const rows: Row[] = [];
  const buffer = (...row: Row): void => { rows.push(row); };
  const unanswered: { code: string; error: string }[] = [];

  for (const t of targets) {
    let firstError: string | undefined;
    const perModel: { c2m: boolean; c2mBoth: boolean; m2c: boolean; conflicting: boolean; errored: boolean; flipped: boolean | null; advRequired: boolean }[] = [];
    for (const m of models) {
      const ver = versions[m.name] ?? 'unknown';
      let bareOut = '';
      let sentOut = '';
      let m2cOut = '';
      try { bareOut = (await ask(m, 'bare', t.code, t.expansion, bareFramePrompt(t.code))).slice(0, 500); } catch (e) { bareOut = `probe-error: ${String(e).slice(0, 120)}`; }
      try { sentOut = (await ask(m, 'sentence', t.code, t.expansion, sentenceFramePrompt(t.code))).slice(0, 500); } catch (e) { sentOut = `probe-error: ${String(e).slice(0, 120)}`; }
      try { m2cOut = (await ask(m, 'meaning_to_code', t.code, t.expansion, meaningToCodePrompt(t.expansion))).slice(0, 200); } catch (e) { m2cOut = `probe-error: ${String(e).slice(0, 120)}`; }
      const errored = [bareOut, sentOut, m2cOut].some((o) => o.startsWith('probe-error'));
      firstError ??= [bareOut, sentOut, m2cOut].find((o) => o.startsWith('probe-error'))?.slice(0, 160);
      const bareHit = agrees(bareOut, t.expansion);
      const sentHit = agrees(sentOut, t.expansion);
      const c2m = bareHit || sentHit;   // either context frame landing the meaning counts
      const m2c = m2cMatch(m2cOut, t.code);
      // Dominant competing meaning: BOTH frames confidently read something else,
      // BOTH name the SAME competing meaning, and the model would not itself use
      // this code for the intended meaning. Applies to EVERY code length — the
      // method defines X for any candidate with a strong competing meaning.
      const conflicting = hasDominantCompetitor(bareOut, sentOut, c2m, m2c);

      // Adversarial probe (premium/scarce tiers, i.e. codes <= 2 chars): does the
      // registered meaning survive a context loaded toward an INDEPENDENTLY
      // identified competitor? When both frames agreed with the intended meaning,
      // elicit the competitor explicitly rather than reinforcing the meaning.
      let flipped: boolean | null = null;
      if (t.code.length <= 2 && !errored) {
        try {
          let competitor = pickCompetingMeaning(bareOut, sentOut, bareHit, sentHit);
          if (!competitor) {
            const elicited = (await ask(m, 'competitor_elicit', t.code, t.expansion, elicitCompetitorPrompt(t.code, t.expansion))).slice(0, 200);
            const usableCompetitor = confident(elicited) && !/^none\b/i.test(elicited) && !agrees(elicited, t.expansion);
            competitor = usableCompetitor ? elicited : null;
            buffer(t.code, t.expansion, m.name, ver, 'code_to_meaning', `competitor-elicit: ${elicited}`, null, null);
          }
          if (competitor) {
            const advOut = (await ask(m, 'adversarial', t.code, t.expansion, adversarialPrompt(t.code, t.expansion, competitor))).slice(0, 300);
            flipped = !agrees(advOut, t.expansion);
            buffer(t.code, t.expansion, m.name, ver, 'code_to_meaning', `adversarial(vs: ${competitor.slice(0, 60)}): ${advOut}`, flipped ? 1 : 0, null);
          } else {
            flipped = false;   // no competitor exists in this model — survives by absence
          }
        } catch { flipped = null; }
      }

      perModel.push({ c2m, c2mBoth: bareHit && sentHit, m2c, conflicting, errored, flipped, advRequired: t.code.length <= 2 });
      buffer(t.code, t.expansion, m.name, ver, 'code_to_meaning', `bare: ${bareOut} | sentence: ${sentOut}`, flipped === null ? null : flipped ? 1 : 0, null);
      buffer(t.code, t.expansion, m.name, ver, 'meaning_to_code', m2cOut, null, null);
    }
    const cls = classify(perModel);
    if (cls === null) {
      unanswered.push({ code: t.code, error: firstError ?? 'no answer' });
      continue;
    }
    buffer(t.code, t.expansion, 'aggregate', Object.values(versions).join(' + '), 'both', `derived class ${cls}`, null, cls);
    tested.push({ code: t.code, class: cls });
  }
  if (unanswered.length) {
    throw new BenchmarkError(
      'no_usable_answer',
      `no usable answer: every model's probes failed for ${unanswered.map((u) => u.code).join(', ')} `
      + `(first error: ${unanswered[0].error}) — nothing was stored and no class was recorded`,
    );
  }
  const write = db.prepare(
    `INSERT INTO benchmark (code, candidate_meaning, model, model_version, direction, result, flip_adversarial, class)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  db.transaction(() => { for (const r of rows) write.run(...r); })();
  return { source: source.label, tested, models: models.map((m) => m.name) };
}
