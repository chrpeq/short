#!/usr/bin/env node
// Benchmark replay evaluation: run the real benchmark (prompts, agreement
// rules, adversarial step, classing, row writes) over recorded model answers
// instead of live CLIs, on a scratch registry, and compare every class with
// the class the fixture records.
//
//   node dist/eval/benchmark-replay.js [--fixtures <file>]
//
// Exit 0 when every case classes as recorded, 1 when any differs, 2 when the
// fixture cannot be used. Needs no model account and never touches a real
// registry: the scratch database is created before the database module loads.

import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScratchRoot, removeScratchRoot } from '../fixture/scratch.js';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURE = join(here, '..', '..', 'eval', 'fixtures', 'benchmark-replay.json');

function fixturePath(argv: string[]): string {
  const i = argv.indexOf('--fixtures');
  if (i < 0) return DEFAULT_FIXTURE;
  const value = argv[i + 1];
  if (!value) {
    console.error('usage: benchmark-replay [--fixtures <file>]');
    process.exit(2);
  }
  return resolve(value);
}

const fixtures = fixturePath(process.argv.slice(2));
const scratch = createScratchRoot('short-bench-replay-');
// Set before the database module is imported: it resolves its path at load.
process.env.SHORT_DB = join(scratch, 'replay.db');
process.env.SHORT_VIEW_DIR = join(scratch, 'view');

const { openDb, closeDb } = await import('../core/db.js');
const { createEntry } = await import('../core/rule.js');
const { runBenchmark } = await import('../core/benchmark.js');
const { BenchmarkError, loadFixture, replaySource } = await import('../core/probe.js');

// The scratch registry is removed when the run ends (SHORT_KEEP_TEST_SCRATCH=1
// keeps it and prints its path), on every exit path.
let exitCode = 2;
try {
  const fixture = loadFixture(fixtures);
  const db = openDb();
  for (const c of fixture.cases) {
    createEntry(db, { code: c.code, expansion: c.meaning, type: 'expansion' }, { approvedBy: 'benchmark replay', reason: 'replay target' });
  }
  const result = await runBenchmark(db, replaySource(fixture, basename(fixtures)), {
    codes: fixture.cases.map((c) => c.code),
  });
  const got = new Map(result.tested.map((t) => [t.code, t.class]));
  const rows = fixture.cases.map((c) => ({
    code: c.code, meaning: c.meaning, provenance: c.provenance,
    expected: c.expected_class, got: got.get(c.code) ?? '—',
  }));
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log(`fixture: ${fixtures}`);
  console.log(`${pad('code', 8)}${pad('meaning', 20)}${pad('provenance', 12)}${pad('expected', 10)}${pad('got', 6)}result`);
  for (const r of rows) {
    console.log(`${pad(r.code, 8)}${pad(r.meaning, 20)}${pad(r.provenance, 12)}${pad(r.expected, 10)}${pad(r.got, 6)}${r.expected === r.got ? 'pass' : 'FAIL'}`);
  }
  const failed = rows.filter((r) => r.expected !== r.got).length;
  const recorded = rows.filter((r) => r.provenance === 'recorded').length;
  console.log(`${rows.length - failed}/${rows.length} cases class as recorded (${recorded} recorded, ${rows.length - recorded} synthetic)`);
  exitCode = failed ? 1 : 0;
} catch (err) {
  if (!(err instanceof BenchmarkError)) throw err;
  console.error(`benchmark replay: ${err.message}`);
} finally {
  closeDb();
  removeScratchRoot(scratch, 'benchmark replay scratch registry');
}
process.exit(exitCode);
