#!/usr/bin/env node
// Test runner — enumerate the built suites and hand Node an explicit file list.
//
// `node --test dist/test/` is resolved as a MODULE path on Windows and fails
// with "Cannot find module '…\dist\test'", and a glob argument behaves
// differently across shells. An explicit list works on every platform.

import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(root, 'dist', 'test');

let files;
try {
  files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort();
} catch (e) {
  console.error(`test: no built suites at ${dir} — run the build first (${e.message})`);
  process.exit(1);
}
if (files.length === 0) {
  console.error(`test: ${dir} holds no *.test.js — the build emitted nothing to run`);
  process.exit(1);
}

// Every suite sets its own SHORT_* locations before importing the core, so
// nothing inherited from the shell may reach them: a user's SHORT_STATE_DIR or
// SHORT_DB (both documented settings) must neither redirect a suite nor leak
// into a child process a suite spawns with its own environment. The one
// variable passed through is the test-only opt-in to keep scratch directories.
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => !k.startsWith('SHORT_') || k === 'SHORT_KEEP_TEST_SCRATCH'));

// These suites set SHORT_DB before importing the singleton database module.
// Running files concurrently lets one file's environment/module cache take
// over and can redirect another file's destructive reseed fixture. Serial file execution
// is therefore a data-safety property, not a performance preference.
const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files.map((f) => join(dir, f))], {
  stdio: 'inherit',
  cwd: root,
  env,
});
if (r.error) { console.error(`test: could not start the runner: ${r.error.message}`); process.exit(1); }
process.exit(r.status ?? 1);
