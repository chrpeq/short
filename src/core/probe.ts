// Probe sources for the model benchmark.
//
// A probe asks one model one question about one code. The benchmark does not
// care where the answer comes from, only that it is real evidence, so there
// are exactly two sources:
//
//   live    the `codex exec` and `claude -p` CLIs on PATH, spawned per probe;
//   replay  a fixture file of answers recorded from those CLIs (or written by
//           hand and labelled synthetic), looked up by code, model and probe
//           kind. Replay makes the classing logic testable and repeatable
//           without a model account, and lets anyone audit a recorded run.
//
// When neither is available the benchmark refuses with `no_probe_source`
// before writing anything; when a source exists but no model gives a usable
// answer for a code (a CLI that is installed but signed out, say), the run
// refuses with `no_usable_answer` and stores nothing. Classing zero answers
// would otherwise record class D: a class nobody measured.

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { isWindows, paths } from './paths.js';

export const PROBE_KIND = ['bare', 'sentence', 'meaning_to_code', 'competitor_elicit', 'adversarial'] as const;
export type ProbeKind = (typeof PROBE_KIND)[number];

export type ProbeRequest = {
  kind: ProbeKind;
  code: string;
  meaning: string;
  prompt: string;
};

export type ProbeModel = {
  name: string;
  version: string;
  /** Resolves with the model's answer; rejects when there is no answer
   * (CLI failure, timeout, or no recorded output). A rejection is recorded
   * as probe-error and never counts as evidence. */
  probe: (req: ProbeRequest) => Promise<string>;
};

export type ProbeSource = {
  kind: 'live' | 'replay';
  /** Shown in results and stored with every benchmark row's model version. */
  label: string;
  models: ProbeModel[];
  /** Codes this source can answer for; undefined means any code (live). */
  codes?: ReadonlySet<string>;
};

export type BenchmarkErrorKind = 'no_probe_source' | 'no_usable_answer' | 'invalid_fixture' | 'fixture_missing';

export class BenchmarkError extends Error {
  constructor(readonly kind: BenchmarkErrorKind, message: string) {
    super(message);
    this.name = 'BenchmarkError';
  }
}

// ── live ─────────────────────────────────────────────────────────────────────

const MAX_CAPTURE = 20000;   // probes answer in a sentence; cap runaway output
const PROBE_TIMEOUT_MS = 120_000;

function run(cmd: string, args: string[], opts: { timeout: number; cwd?: string }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    // stdin IGNORED: codex exec otherwise blocks on the parent's open stdin
    // pipe ("Reading additional input from stdin...") and emits nothing.
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectPromise(new Error('probe timeout')); }, opts.timeout);
    child.stdout.on('data', (d: Buffer) => { if (stdout.length < MAX_CAPTURE) stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { if (stderr.length < MAX_CAPTURE) stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); rejectPromise(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // A failed CLI's stdout is NOT model evidence: anything but a clean exit
      // rejects, so the caller records probe-error and classing excludes it.
      if (code !== 0 || signal) {
        rejectPromise(new Error(`exit ${code ?? `signal ${signal}`}; stderr: ${stderr.slice(-160)}`));
        return;
      }
      resolvePromise({ stdout: stdout.slice(0, MAX_CAPTURE), stderr: stderr.slice(0, MAX_CAPTURE) });
    });
  });
}

/** Absolute path of `cmd` on PATH, or null. */
export function findOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const exts = isWindows ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, cmd + ext);
      try {
        accessSync(candidate, isWindows ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch { /* not here */ }
    }
  }
  return null;
}

const LIVE_CLI = ['codex', 'claude'] as const;

async function cliVersion(cmd: string): Promise<string> {
  try {
    const { stdout } = await run(cmd, ['--version'], { timeout: 20000 });
    return stdout.trim().split('\n')[0].slice(0, 80);
  } catch {
    return 'unknown';
  }
}

/** Both model CLIs, always. A CLI that is missing or fails rejects each probe
 * as probe-error, which caps the class at C (classes A and B require complete
 * cross-model evidence); when every model fails, the run is refused. */
async function liveSource(): Promise<ProbeSource> {
  const cwd = paths.benchCwd;
  const [codexVersion, claudeVersion] = await Promise.all(LIVE_CLI.map(cliVersion));
  return {
    kind: 'live',
    label: 'live CLIs',
    models: [
      {
        // Named by the CLI, as the claude entry is: which model `codex` runs is
        // the user's configuration, and only the CLI's own version is observed.
        name: 'codex (codex exec)',
        version: codexVersion,
        probe: async ({ prompt }) => {
          // read-only sandbox + neutral cwd: a hardened service makes its own
          // working directory read-only, which silently breaks codex.
          const { stdout, stderr } = await run(
            'codex', ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-C', cwd, prompt],
            { timeout: PROBE_TIMEOUT_MS },
          );
          return stdout.trim() || `probe-error: empty stdout; stderr: ${stderr.slice(-200)}`;
        },
      },
      {
        name: 'claude (claude -p)',
        version: claudeVersion,
        probe: async ({ prompt }) => {
          const { stdout, stderr } = await run('claude', ['-p', prompt], { timeout: PROBE_TIMEOUT_MS, cwd });
          return stdout.trim() || `probe-error: empty stdout; stderr: ${stderr.slice(-200)}`;
        },
      },
    ],
  };
}

// ── replay ───────────────────────────────────────────────────────────────────

export const FIXTURE_FORMAT = 'short-benchmark-fixture/1';
const CLASSES = ['A', 'B', 'C', 'D', 'X'] as const;

export type FixtureCase = {
  code: string;
  meaning: string;
  /** `recorded`: verbatim CLI output from a real run. `synthetic`: written by
   * hand to exercise a classing path no recorded run covers. */
  provenance: 'recorded' | 'synthetic';
  /** Where a recorded case came from, or why a synthetic one exists. */
  source: string;
  /** The class the run produced (recorded) or is designed to produce (synthetic). */
  expected_class: (typeof CLASSES)[number];
  /** model name → probe kind → answer. A missing answer replays as a probe error. */
  probes: Record<string, Partial<Record<ProbeKind, string>>>;
};

export type Fixture = {
  format: typeof FIXTURE_FORMAT;
  description: string;
  models: { name: string; version: string }[];
  cases: FixtureCase[];
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validate a parsed fixture. Every refusal names the field, so a hand-edited
 * fixture fails with a message that says what to fix. */
export function parseFixture(raw: unknown, origin: string): Fixture {
  const bad = (why: string): never => { throw new BenchmarkError('invalid_fixture', `${origin}: ${why}`); };
  if (!isRecord(raw)) bad('must hold a JSON object');
  const r = raw as Record<string, unknown>;
  if (r.format !== FIXTURE_FORMAT) bad(`format must be "${FIXTURE_FORMAT}"`);
  if (typeof r.description !== 'string') bad('description must be a string');
  if (!Array.isArray(r.models) || !r.models.length) bad('models must be a non-empty array');
  const models = (r.models as unknown[]).map((m, i) => {
    if (!isRecord(m) || typeof m.name !== 'string' || !m.name || typeof m.version !== 'string') {
      return bad(`models[${i}] must be { "name": string, "version": string }`);
    }
    return { name: m.name, version: m.version };
  });
  const modelNames = new Set(models.map((m) => m.name));
  if (modelNames.size !== models.length) bad('model names must be unique');
  if (!Array.isArray(r.cases) || !r.cases.length) bad('cases must be a non-empty array');
  const seen = new Set<string>();
  const cases = (r.cases as unknown[]).map((c, i): FixtureCase => {
    const at = `cases[${i}]`;
    if (!isRecord(c)) return bad(`${at} must be an object`);
    if (typeof c.code !== 'string' || !c.code) bad(`${at}.code must be a non-empty string`);
    if (typeof c.meaning !== 'string' || !c.meaning) bad(`${at}.meaning must be a non-empty string`);
    if (c.provenance !== 'recorded' && c.provenance !== 'synthetic') bad(`${at}.provenance must be "recorded" or "synthetic"`);
    if (typeof c.source !== 'string' || !c.source) bad(`${at}.source must say where the case came from`);
    if (!CLASSES.includes(c.expected_class as never)) bad(`${at}.expected_class must be one of ${CLASSES.join(', ')}`);
    if (!isRecord(c.probes)) bad(`${at}.probes must be an object keyed by model name`);
    const key = String(c.code).toLowerCase();
    if (seen.has(key)) bad(`${at}.code "${c.code}" appears twice`);
    seen.add(key);
    const probes: FixtureCase['probes'] = {};
    for (const [model, answers] of Object.entries(c.probes as Record<string, unknown>)) {
      if (!modelNames.has(model)) bad(`${at}.probes names unknown model "${model}"`);
      if (!isRecord(answers)) bad(`${at}.probes["${model}"] must map probe kind to answer`);
      const out: Partial<Record<ProbeKind, string>> = {};
      for (const [kind, answer] of Object.entries(answers as Record<string, unknown>)) {
        if (!PROBE_KIND.includes(kind as ProbeKind)) bad(`${at}.probes["${model}"].${kind} is not a probe kind (${PROBE_KIND.join(', ')})`);
        if (typeof answer !== 'string') bad(`${at}.probes["${model}"].${kind} must be a string`);
        out[kind as ProbeKind] = answer as string;
      }
      probes[model] = out;
    }
    return {
      code: c.code as string, meaning: c.meaning as string, provenance: c.provenance as FixtureCase['provenance'],
      source: c.source as string, expected_class: c.expected_class as FixtureCase['expected_class'], probes,
    };
  });
  return { format: FIXTURE_FORMAT, description: r.description as string, models, cases };
}

export function loadFixture(path: string): Fixture {
  if (!existsSync(path)) throw new BenchmarkError('invalid_fixture', `no fixture file at ${path}`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    throw new BenchmarkError('invalid_fixture', `${path}: not valid JSON (${(e as Error).message})`);
  }
  return parseFixture(raw, path);
}

export function replaySource(fixture: Fixture, label: string): ProbeSource {
  const byCode = new Map(fixture.cases.map((c) => [c.code.toLowerCase(), c]));
  return {
    kind: 'replay',
    label: `replay: ${label}`,
    codes: new Set(byCode.keys()),
    models: fixture.models.map((m) => ({
      name: m.name,
      version: m.version,
      probe: async ({ code, kind }) => {
        const answer = byCode.get(code.toLowerCase())?.probes[m.name]?.[kind];
        if (answer === undefined) throw new Error(`no recorded ${kind} answer for ${code} from ${m.name}`);
        return answer;
      },
    })),
  };
}

/** Choose the probe source: a fixture when one is named (argument, then
 * SHORT_BENCH_FIXTURES), else the live CLIs when at least one is on PATH,
 * else refuse with `no_probe_source`. */
export async function resolveProbeSource(opts: { fixtures?: string } = {}): Promise<ProbeSource> {
  const fixtures = opts.fixtures || process.env.SHORT_BENCH_FIXTURES;
  if (fixtures) return replaySource(loadFixture(fixtures), basename(fixtures));
  if (LIVE_CLI.some((cmd) => findOnPath(cmd))) return liveSource();
  throw new BenchmarkError(
    'no_probe_source',
    'no probe source: no recorded fixture was named (--fixtures or SHORT_BENCH_FIXTURES) and neither '
    + '`codex` nor `claude` is on PATH — nothing was benchmarked and no class was recorded',
  );
}
