// End-to-end acceptance through the shipped binaries: the CLI and the MCP
// server talking to a real core service process, plus the model-probe
// benchmark replayed from recorded fixtures — its classes, its sensitivity to
// the evidence, and its refusals.
//
// Everything runs on a scratch registry and a scratch port. The benchmark
// cases never reach a model: answers come from the fixture, and the "no probe
// source" cases run the service with a PATH that holds no model CLI.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

// The scratch helper imports no core module, so every SHORT_* location below
// is set before core/paths.js and core/db.js resolve theirs at module load.
const { createScratchRoot, removeScratchRoot } = await import('../fixture/scratch.js');
const scratch = createScratchRoot('short-acceptance-');
const PORT = 47991;
const BASE = `http://127.0.0.1:${PORT}`;
process.env.SHORT_DB = join(scratch, 'acceptance.db');
process.env.SHORT_STATE_DIR = scratch;
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');
process.env.SHORT_URL = BASE;
delete process.env.SHORT_BENCH_FIXTURES;

const { openDb, closeDb } = await import('../core/db.js');
const { runSeed } = await import('../core/seed.js');
const { createEntry } = await import('../core/rule.js');
const { runBenchmark } = await import('../core/benchmark.js');
const { BenchmarkError, loadFixture, parseFixture, replaySource, resolveProbeSource } = await import('../core/probe.js');

const here = dirname(fileURLToPath(import.meta.url));
const APP = join(here, '..', '..');
const CLI = join(APP, 'dist', 'cli', 'main.js');
const FIXTURE = join(APP, 'eval', 'fixtures', 'benchmark-replay.json');
// A directory with no executables: the service's PATH when no model CLI may exist.
const EMPTY_PATH = join(scratch, 'empty-bin');
mkdirSync(EMPTY_PATH, { recursive: true });

let db: ReturnType<typeof openDb>;
let core: ChildProcess;

const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const benchRows = () => (db.prepare('SELECT COUNT(*) AS n FROM benchmark').get() as { n: number }).n;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

before(async () => {
  db = openDb();
  runSeed();
  // The core runs as a child so the CLI (spawnSync) and this process never
  // block each other. Its PATH has no codex or claude: a live probe is
  // impossible, so any class it records must have come from a fixture.
  core = spawn(process.execPath, [join(APP, 'dist', 'core', 'server.js')], {
    env: { ...process.env, SHORT_PORT: String(PORT), PATH: EMPTY_PATH }, stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${BASE}/api/health`); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('scratch core did not start');
});

after(() => {
  core?.kill();
  closeDb();
  removeScratchRoot(scratch, 'acceptance evidence');
});

// ── registry guards through the CLI ─────────────────────────────────────────

test('short add of a colliding code is refused with the collision reason, and writes nothing', () => {
  const before = db.prepare(`SELECT expansion, version FROM entry WHERE code = 'ws'`).get();
  const r = cli(['add', 'ws', 'website']);
  assert.equal(r.status, 1, 'non-zero exit');
  assert.match(r.err, /collision guard: ws is not free — workspace \[registry entry \(status=active/);
  assert.deepEqual(db.prepare(`SELECT expansion, version FROM entry WHERE code = 'ws'`).get(), before, 'the entry is unchanged');
});

test('a one-character code cannot be added to resolve inside a sentence', async () => {
  const res = await fetch(`${BASE}/api/entry`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '7', expansion: 'seven days', standaloneOnly: false, approved_by: 'acceptance' }),
  });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /alone-position rule: 7 is a one-character code/);
  assert.equal(db.prepare(`SELECT 1 FROM entry WHERE code = '7'`).get(), undefined, 'nothing was written');
  assert.throws(
    () => createEntry(db, { code: '8', expansion: 'eight hours', type: 'expansion', standaloneOnly: false }, { approvedBy: 'acceptance' }),
    /alone-position rule/,
    'the core refuses it whatever the caller',
  );
  // The same code added the ordinary way is standalone-only, and stays English in a sentence.
  const made = createEntry(db, { code: '8', expansion: 'eight hours', type: 'expansion' }, { approvedBy: 'acceptance' });
  assert.equal(made.standalone_only, 1);
  const { resolveText } = await import('../core/rule.js');
  assert.equal(resolveText(db, '8').text, 'eight hours');
  assert.equal(resolveText(db, 'back in 8 minutes').text, 'back in 8 minutes');
});

test('a stale version token on edit is refused, and the entry keeps its value', () => {
  const row = db.prepare(`SELECT expansion, version FROM entry WHERE code = 'pert'`).get() as { expansion: string; version: number };
  const r = cli(['edit', 'pert', 'pertinent and relevant', '--expect-version', String(row.version + 7)]);
  assert.equal(r.status, 1, 'non-zero exit');
  assert.match(r.err, /stale|moved on|version/i);
  assert.deepEqual(db.prepare(`SELECT expansion, version FROM entry WHERE code = 'pert'`).get(), row);
  const ok = cli(['edit', 'pert', 'pertinent and relevant', '--expect-version', String(row.version)]);
  assert.equal(ok.status, 0, ok.err);
  const reverted = cli(['edit', 'pert', row.expansion, '--expect-version', String(row.version + 1)]);
  assert.equal(reverted.status, 0, reverted.err);
});

test('the MCP server lists its tools and resolves a seeded code', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(APP, 'dist', 'mcp', 'main.js')],
    env: { ...process.env, SHORT_URL: BASE } as Record<string, string>,
  });
  const client = new Client({ name: 'acceptance', version: '1.0.0' });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    for (const name of ['resolve', 'get_entry', 'search_meaning', 'list_conflicts', 'create_entry', 'edit_entry',
      'retire_entry', 'restore_entry', 'delete_entry', 'list_deletion_event', 'sync']) {
      assert.ok(tools.includes(name), `${name} is listed (have: ${tools.join(', ')})`);
    }
    const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');
    const one = JSON.parse(text(await client.callTool({ name: 'resolve', arguments: { text: 'bc' } }))) as { found: boolean; expansion: string };
    assert.deepEqual([one.found, one.expansion], [true, 'because']);
    const msg = JSON.parse(text(await client.callTool({ name: 'resolve', arguments: { text: 'r&a ws b4 lunch' } }))) as { text: string };
    assert.equal(msg.text, 'review and advise workspace before lunch');
  } finally {
    await client.close();
  }
});

// ── the model-probe benchmark, replayed from recorded fixtures ──────────────

test('replay classes every fixture case into its recorded class', async () => {
  const fixture = loadFixture(FIXTURE);
  assert.ok(fixture.cases.some((c) => c.provenance === 'recorded'), 'the fixture carries recorded runs');
  for (const c of fixture.cases) {
    if (!db.prepare('SELECT 1 FROM entry WHERE code = ?').get(c.code)) {
      createEntry(db, { code: c.code, expansion: c.meaning, type: 'expansion' }, { approvedBy: 'acceptance' });
    }
  }
  // Some fixture codes exist in the seed with the same meaning; the benchmark
  // targets the registry's meaning, so they must agree for the comparison.
  for (const c of fixture.cases) {
    const stored = (db.prepare('SELECT expansion FROM entry WHERE code = ?').get(c.code) as { expansion: string }).expansion;
    assert.equal(stored, c.meaning, `${c.code} means the same in registry and fixture`);
  }
  const result = await runBenchmark(db, replaySource(fixture, 'benchmark-replay.json'), { codes: fixture.cases.map((c) => c.code) });
  const got = Object.fromEntries(result.tested.map((t) => [t.code, t.class]));
  assert.deepEqual(got, Object.fromEntries(fixture.cases.map((c) => [c.code, c.expected_class])));
  const agg = db.prepare(`SELECT model_version FROM benchmark WHERE code = 'eff' AND model = 'aggregate' ORDER BY id DESC LIMIT 1`).get() as { model_version: string };
  assert.match(agg.model_version, /codex-cli 0\.148\.0 \[replay: benchmark-replay\.json\]/, 'stored rows say they were replayed');
});

test('a changed fixture changes the class as expected', async () => {
  const base = loadFixture(FIXTURE);
  const classOf = async (mutate: (f: typeof base) => void, code: string) => {
    const f = clone(base);
    mutate(f);
    const r = await runBenchmark(db, replaySource(parseFixture(f, 'mutated'), 'mutated'), { codes: [code] });
    return r.tested[0]?.class;
  };
  const kase = (f: typeof base, code: string) => f.cases.find((c) => c.code === code)!;
  // effcy is B because both models would abbreviate "efficiency" as "eff". If
  // both proposed "effcy" instead, every A condition holds.
  assert.equal(await classOf((f) => {
    for (const m of Object.values(kase(f, 'effcy').probes)) m.meaning_to_code = 'effcy';
  }, 'effcy'), 'A');
  // eff is D: no frame of either model lands "efficient". One model doing so
  // in one frame lifts it to C, not higher.
  assert.equal(await classOf((f) => { kase(f, 'eff').probes['codex (codex exec)'].sentence = 'efficient'; }, 'eff'), 'C');
  // pr is X only because the adversarial probe flips. If the registered
  // meaning survives it, the competitor no longer poisons the code.
  assert.equal(await classOf((f) => {
    for (const m of Object.values(kase(f, 'pr').probes)) m.adversarial = 'progress report';
  }, 'pr'), 'D');
  // ws is capped at C by a model with no answers; supply them and it is A.
  assert.equal(await classOf((f) => {
    kase(f, 'ws').probes['claude (claude -p)'] = { ...kase(f, 'ws').probes['codex (codex exec)'] };
  }, 'ws'), 'A');
});

test('a replay refuses a code it has no recorded case for, before writing anything', async () => {
  const rows = benchRows();
  await assert.rejects(
    runBenchmark(db, replaySource(loadFixture(FIXTURE), 'benchmark-replay.json'), { codes: ['eff', 'bc'] }),
    (e: unknown) => e instanceof BenchmarkError && e.kind === 'fixture_missing' && /no recorded case for: bc/.test(e.message),
  );
  assert.equal(benchRows(), rows, 'no benchmark row was written');
});

test('a malformed fixture is refused with the field that is wrong', () => {
  const good = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;
  const bad = (mutate: (f: Record<string, unknown> & { cases: Record<string, unknown>[] }) => void) => {
    const f = clone(good) as Record<string, unknown> & { cases: Record<string, unknown>[] };
    mutate(f);
    return () => parseFixture(f, 'bad.json');
  };
  assert.throws(bad((f) => { f.format = 'v0'; }), /format must be/);
  assert.throws(bad((f) => { f.cases[0].provenance = 'guessed'; }), /cases\[0\]\.provenance/);
  assert.throws(bad((f) => { f.cases[0].expected_class = 'E'; }), /cases\[0\]\.expected_class/);
  assert.throws(bad((f) => { (f.cases[0].probes as Record<string, unknown>)['gpt-9'] = {}; }), /unknown model "gpt-9"/);
  assert.throws(bad((f) => { ((f.cases[0].probes as Record<string, Record<string, unknown>>)['codex (codex exec)']).vibe = 'x'; }), /not a probe kind/);
  assert.throws(() => loadFixture(join(scratch, 'absent.json')), /no fixture file at/);
});

test('with no fixture and no model CLI on PATH, the benchmark reports "no probe source" and records nothing', async () => {
  const savedPath = process.env.PATH;
  process.env.PATH = EMPTY_PATH;
  try {
    await assert.rejects(resolveProbeSource(),
      (e: unknown) => e instanceof BenchmarkError && e.kind === 'no_probe_source' && /^no probe source/.test(e.message));
  } finally {
    process.env.PATH = savedPath;
  }
  // Through the CLI and the service, whose PATH holds no model CLI.
  const rows = benchRows();
  const r = cli(['benchmark', 'eff']);
  assert.equal(r.status, 1, 'non-zero exit');
  assert.match(r.err, /no probe source: no recorded fixture was named/);
  assert.equal(r.out, '', 'no class is printed');
  assert.equal(benchRows(), rows, 'no benchmark row was written — no class was invented');
});

test('the CLI replays a named fixture through the service', () => {
  const r = cli(['benchmark', 'eff', 'effcy', '--fixtures', FIXTURE]);
  assert.equal(r.status, 0, r.err);
  const out = JSON.parse(r.out) as { source: string; tested: { code: string; class: string }[] };
  assert.equal(out.source, 'replay: benchmark-replay.json');
  assert.deepEqual(out.tested, [{ code: 'eff', class: 'D' }, { code: 'effcy', class: 'B' }]);
  const missing = cli(['benchmark', 'eff', '--fixtures', join(scratch, 'nope.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.err, /no fixture file at/);
});

test('a run in which every probe fails is refused through the CLI, and stores nothing', () => {
  // Same refusal as "no probe source", one step later: a source exists, but no
  // model gave a usable answer for the code (here, no recorded answer at all).
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: unknown[] };
  fixture.cases = [{ code: 'bc', meaning: 'because', provenance: 'synthetic',
    source: 'no answers from any model', expected_class: 'D', probes: {} }];
  const file = join(scratch, 'no-answers.json');
  writeFileSync(file, JSON.stringify(fixture));
  const rows = benchRows();
  const r = cli(['benchmark', 'bc', '--fixtures', file]);
  assert.equal(r.status, 1, 'non-zero exit');
  assert.match(r.err, /^no usable answer: every model's probes failed for bc \(first error: probe-error: Error: no recorded bare answer/);
  assert.equal(r.out, '', 'no class is printed');
  assert.equal(benchRows(), rows, 'no benchmark row was written — no class was invented');
});

test('the replay evaluation passes on the shipped fixture and fails on a changed one', () => {
  const evalJs = join(APP, 'dist', 'eval', 'benchmark-replay.js');
  const pass = spawnSync(process.execPath, [evalJs], { encoding: 'utf8' });
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /6\/6 cases class as recorded \(2 recorded, 4 synthetic\)/);
  const changed = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: { code: string; expected_class: string }[] };
  changed.cases.find((c) => c.code === 'effcy')!.expected_class = 'A';
  const file = join(scratch, 'changed.json');
  writeFileSync(file, JSON.stringify(changed));
  const fail = spawnSync(process.execPath, [evalJs, '--fixtures', file], { encoding: 'utf8' });
  assert.equal(fail.status, 1, 'a class that differs from the record fails the evaluation');
  assert.match(fail.stdout, /effcy\s+efficiency\s+recorded\s+A\s+B\s+FAIL/);
  const unusable = spawnSync(process.execPath, [evalJs, '--fixtures', join(scratch, 'absent.json')], { encoding: 'utf8' });
  assert.equal(unusable.status, 2, 'an unusable fixture is exit 2');
});
