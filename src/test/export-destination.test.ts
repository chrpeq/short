// `short export` destination: where it lands, what it is called, permissions,
// ownership, symlinks, races, cleanup, --stdout, and the override's authority.
//
// Every destructive branch below runs against a directory this process created
// under the system temp area. The user's real managed directory is never
// created, chmod'd, written to, or removed by this file — a test resolving a
// production path is the hazard class that once destroyed a working registry,
// so the discipline here is explicit rather than incidental.
//
// The parser and the CLI wiring are exercised by running the real CLI binary,
// because half of what is asserted is the exit code and the message.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, statSync, symlinkSync, writeFileSync, chownSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { ExportAudience, ExportFormat } from '../core/export.js';

// The scratch root comes from the scratch helper, which creates it atomically
// and records that this process made it. A plain mkdtemp is refused — the
// fixture's builders accept only a root they created, which is what stops a
// nominated directory from being wiped. The helper imports no core module, so
// every SHORT_* location below is set before core/paths.js and core/db.js
// resolve theirs at module load.
const { createScratchRoot, removeScratchRoot } = await import('../fixture/scratch.js');
const scratch = createScratchRoot('short-expdest-');
// The state directory the user running the suite actually has, read before the
// suite replaces it: the guard below protects that directory's export folder.
const OUTER_STATE_DIR = process.env.SHORT_STATE_DIR;
process.env.SHORT_DB = join(scratch, 'reg.db');
process.env.SHORT_STATE_DIR = scratch;   // config and default locations stay in scratch
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_PORT = '47997';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');
process.env.SHORT_URL = 'http://127.0.0.1:47997';

const { openDb, closeDb } = await import('../core/db.js');
const ex = await import('../core/export.js');
const w = await import('../core/export-write.js');
const fx = await import('../fixture/export-fixture.js');

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(APP, 'dist', 'cli', 'main.js');
// Spelled out rather than imported from the module under test: the point of the
// guard is to notice if that module's idea of "managed" ever moves. This is
// the managed directory of the user running the suite — under their own
// SHORT_STATE_DIR when one was set, else the platform default — while the
// suite itself points SHORT_STATE_DIR at scratch.
const REAL_MANAGED = OUTER_STATE_DIR
  ? join(OUTER_STATE_DIR, 'export')
  : process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'short', 'export')
    : join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'short', 'export');

// Four of the permission tests assert POSIX filesystem properties that NTFS does not
// have — mode repair, mode refusal, uid ownership, and the descriptor pinning
// that makes a mid-flight directory swap impossible rather than merely detected.
// They are skipped on win32 rather than weakened, and the guarantees the Windows
// writer does deliver are asserted by the win32 tests at the end of this file.
const posixOnly = {
  skip: process.platform === 'win32'
    ? 'POSIX-only property; the win32 equivalent is asserted by the win32 tests below'
    : false,
};
const win32Only = {
  skip: process.platform === 'win32' ? false : 'win32-only property',
};

let db: ReturnType<typeof openDb>;
let core: ChildProcess;
let realManagedBefore: string;

/** A fresh, process-created destination for one test. */
const freshDir = (): string => mkdtempSync(join(scratch, 'dest-'));

const snapshotReal = (): string => (existsSync(REAL_MANAGED)
  ? `${statSync(REAL_MANAGED).mode.toString(8)}:${readdirSync(REAL_MANAGED).sort().join(',')}`
  : 'absent');

before(async () => {
  db = openDb();
  fx.buildExportFixture(db, scratch);
  // The core runs as a CHILD process, not in this one. The CLI is driven with
  // execFileSync, which blocks this event loop — an in-process server could
  // never answer the child's request, and the suite would deadlock.
  core = spawn(process.execPath, [join(APP, 'dist', 'core', 'server.js')],
    { env: { ...process.env }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await fetch('http://127.0.0.1:47997/api/health'); break; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  realManagedBefore = snapshotReal();
});

after(() => {
  core?.kill();
  closeDb();
  // The real managed directory must be exactly as it was found.
  assert.equal(snapshotReal(), realManagedBefore,
    `this suite must not touch ${REAL_MANAGED}`);
  // Windows releases a killed child's file handles asynchronously, so the scratch
  // database can still be locked here (EBUSY) for a few milliseconds; the
  // helper retries briefly, then leaves a temp directory the OS will reclaim.
  removeScratchRoot(scratch, 'export destination evidence');
});

/** Run the real CLI with an explicit destination, returning exit code and streams. */
function cli(args: string[], dir?: string): { status: number; stdout: string; stderr: string } {
  const env = { ...process.env };
  if (dir) env.SHORT_EXPORT_DIR = dir; else delete env.SHORT_EXPORT_DIR;
  try {
    const stdout = execFileSync(process.execPath, [CLI, 'export', ...args], { env, encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

const IDENTITIES: [ExportFormat, ExportAudience][] = [
  ['md', 'portable'],
  ['csv', 'local-full'], ['csv', 'portable'],
  ['html', 'local-full'], ['html', 'portable'],
  ['json', 'local-full'], ['json', 'portable'],
];

// ═══ where it lands and what it is called ═══════════════════════

test('every identity writes to the managed directory and prints a usable path', () => {
  const dir = freshDir();
  for (const [format, audience] of IDENTITIES) {
    const args = ['--format', format, ...(audience === 'portable' && format !== 'md' ? ['--portable'] : [])];
    const r = cli(args, dir);
    assert.equal(r.status, 0, `${format}/${audience} exits 0`);

    // stdout is EXACTLY the path and nothing else, so `$(short export …)` works.
    const printed = r.stdout.replace(/\n$/, '');
    assert.ok(!printed.includes('\n'), 'stdout is a single line');
    assert.equal(printed, join(dir, w.managedExportName(format, audience)));

    // "Usable" proven by identity, not by string shape: the printed path must
    // resolve to the artifact that was written.
    const seen = statSync(printed);
    assert.ok(seen.isFile() && seen.size > 0);
    if (!posixOnly.skip) assert.equal(seen.mode & 0o7777, 0o600, 'the artifact is 0600');
    const viaApi = ex.generateExport(db, { format, portable: audience === 'portable' });
    assert.equal(readFileSync(printed, 'utf8').split('\n')[0], viaApi.body.split('\n')[0],
      'the file holds this format\'s artifact');
  }
  // Mode is the POSIX expression of "only the owner reaches these"; on NTFS the
  // state directory's ACL carries it and there is no mode to read back.
  if (!posixOnly.skip) assert.equal(statSync(dir).mode & 0o7777, 0o700, 'the directory ends 0700');
  assert.equal(readdirSync(dir).length, IDENTITIES.length, 'exactly seven artifacts');
});

test('managed names carry no date and differ from the dated download name', async () => {
  assert.deepEqual([...w.MANAGED_EXPORT_NAME].sort(), [
    'short-registry-portable.csv', 'short-registry-portable.html', 'short-registry-portable.json',
    'short-registry.csv', 'short-registry.html', 'short-registry.json', 'short-registry.md',
  ]);
  for (const name of w.MANAGED_EXPORT_NAME) {
    assert.match(name, /^short-registry(-portable)?\.(md|csv|html|json)$/);
    assert.ok(!/\d/.test(name), `${name} carries no date — this is what makes overwrite unconditional`);
  }
  // The download name IS dated, and the two must not be conflated.
  for (const [format, audience] of IDENTITIES) {
    const res = await fetch(`http://127.0.0.1:47997/api/export?format=${format}`
      + `&portable=${audience === 'portable' ? 1 : 0}`);
    const dated = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')![1];
    await res.text();
    assert.match(dated, /\d{6}/, 'the download name is dated');
    assert.notEqual(dated, w.managedExportName(format, audience),
      'managed and download names are deliberately different');
  }
  // No client-side filename computation.
  const cliSrc = readFileSync(join(APP, 'src', 'cli', 'main.ts'), 'utf8');
  assert.ok(!/exportFilename/.test(cliSrc), 'the CLI never computes the dated download name');
});

test('re-export overwrites in place, whatever the clock does', () => {
  const dir = freshDir();
  const first = cli(['--format', 'csv'], dir).stdout.trim();
  const a = readFileSync(first, 'utf8');
  // Change the registry so the second export must differ, then export again.
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('rollover', 'added between exports', 'expansion', 'tail', 'core', 'active')`).run();
  const second = cli(['--format', 'csv'], dir).stdout.trim();
  db.prepare(`DELETE FROM entry WHERE code='rollover'`).run();

  assert.equal(second, first, 'the path is unchanged — no date in it to roll over');
  assert.equal(readdirSync(dir).length, 1, 'exactly one file for this identity');
  const b = readFileSync(second, 'utf8');
  assert.notEqual(b, a, 'and it holds the later export');
  assert.ok(b.includes('rollover'));

  // Prove the dated download name WOULD have changed across a boundary, so the
  // stability above is a property of the managed name and not of the clock.
  const before = ex.generateExport(db, { format: 'csv', now: new Date('2026-08-31T19:06:21Z') });
  const afterMidnight = ex.generateExport(db, { format: 'csv', now: new Date('2026-09-01T19:06:21Z') });
  assert.notEqual(before.filename, afterMidnight.filename, 'the dated name really does move');
  assert.equal(w.managedExportName('csv', 'local-full'), 'short-registry.csv', 'the managed one does not');
});

// ═══ permissions, ownership, symlinks, races, cleanup ═════════════════

test('the default branch repairs a permissive directory and succeeds', posixOnly, () => {
  const dir = freshDir();
  chmodSync(dir, 0o755);
  const target = join(dir, 'short-registry.csv');
  writeFileSync(target, 'stale', { mode: 0o644 });
  assert.equal(statSync(target).mode & 0o7777, 0o644);

  // isDefault = true: this is the directory the app owns, so its mode is repaired.
  const body = ex.generateExport(db, { format: 'csv' }).body;
  const p = w.writeExportTo(dir, true, body, 'csv', 'local-full');

  assert.equal(p, target);
  assert.equal(statSync(dir).mode & 0o7777, 0o700, 'the directory was clamped');
  assert.equal(statSync(target).mode & 0o7777, 0o600, "and the replaced file's mode discarded with it");
  assert.equal(readFileSync(target, 'utf8'), body);
});

test('a nominated directory is never chmod\'d; a permissive one is refused', posixOnly, () => {
  const dir = freshDir();
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, 'unrelated.txt'), 'keep me');

  assert.throws(
    () => w.writeExportTo(dir, false, 'body', 'csv', 'local-full'),
    /not 0700/,
    'a nominated 0755 directory is refused',
  );
  assert.equal(statSync(dir).mode & 0o7777, 0o755, 'its mode is untouched');
  assert.deepEqual(readdirSync(dir), ['unrelated.txt'], 'and nothing was written or removed');
  assert.equal(readFileSync(join(dir, 'unrelated.txt'), 'utf8'), 'keep me');
});

test('a foreign-owned directory is refused whatever its mode', posixOnly, () => {
  if ((process.geteuid?.() ?? 1) !== 0) return;      // needs root to chown
  const dir = freshDir();
  chmodSync(dir, 0o700);
  chownSync(dir, 65534, 65534);                      // nobody
  for (const isDefault of [true, false]) {
    assert.throws(
      () => w.writeExportTo(dir, isDefault, 'body', 'csv', 'local-full'),
      /owned by uid/,
      `refused for isDefault=${isDefault} — ownership is checked before mode, and is never repaired`,
    );
  }
  assert.equal(statSync(dir).uid, 65534, 'ownership unchanged');
  assert.equal(statSync(dir).mode & 0o7777, 0o700, 'mode unchanged — no chmod was attempted');
  assert.deepEqual(readdirSync(dir), [], 'nothing written');
});

test('a symlinked destination is refused and its target is not chmod\'d', posixOnly, () => {
  const home = freshDir();
  const real = join(home, 'real');
  mkdirSync(real, { mode: 0o755 });
  chmodSync(real, 0o755);
  const link = join(home, 'link');
  symlinkSync(real, link);

  assert.throws(() => w.writeExportTo(link, true, 'body', 'csv', 'local-full'),
    /could not be opened as a real directory/, 'the non-following open fails closed');
  assert.equal(statSync(real).mode & 0o7777, 0o755, 'the target was not chmod\'d');
  assert.deepEqual(readdirSync(real), [], 'and nothing was written through it');
  assert.ok(lstatSync(link).isSymbolicLink(), 'the link itself is left alone');
});

test('a directory swapped after validation cannot redirect the write', posixOnly, () => {
  const home = freshDir();
  const dir = join(home, 'dest');
  mkdirSync(dir, { mode: 0o700 });
  const decoy = join(home, 'decoy');
  mkdirSync(decoy, { mode: 0o700 });
  writeFileSync(join(decoy, 'sentinel'), 'untouched');

  const body = ex.generateExport(db, { format: 'csv' }).body;
  // Swap the path for a symlink to the decoy at the exact moment a race would.
  // Two things must then hold, and they are separate properties:
  //   - the BYTES follow the pinned descriptor, never the substituted path;
  //   - the command still FAILS, because the path it would report no longer
  //     leads to the artifact. Writing safely and then reporting a path that
  //     resolves elsewhere would be the worse outcome of the two.
  assert.throws(
    () => w.writeExportTo(dir, true, body, 'csv', 'local-full', {
      afterOpen: () => { renameSync(dir, join(home, 'moved')); symlinkSync(decoy, dir); },
    }),
    /no longer resolves|resolves to a different file/,
    'the path proof refuses to report a path that no longer leads to the artifact',
  );

  assert.deepEqual(readdirSync(decoy), ['sentinel'], 'the decoy received nothing');
  assert.equal(readFileSync(join(decoy, 'sentinel'), 'utf8'), 'untouched',
    'the substituted directory was never written through');
  // And the bytes did land, through the pinned descriptor, in the real directory.
  assert.equal(readFileSync(join(home, 'moved', 'short-registry.csv'), 'utf8'), body,
    'the write followed the descriptor, not the path');
});

test('a destination moved in flight fails loudly rather than printing a stale path', posixOnly, () => {
  const home = freshDir();
  const parent = join(home, 'parent');
  mkdirSync(parent, { mode: 0o700 });
  const dir = join(parent, 'dest');
  mkdirSync(dir, { mode: 0o700 });

  assert.throws(
    () => w.writeExportTo(dir, true, 'body', 'csv', 'local-full', {
      afterOpen: () => { renameSync(parent, join(home, 'elsewhere')); },
    }),
    /no longer resolves|resolves to a different file/,
    'the command fails rather than reporting a path that leads nowhere',
  );
});

test('a short write is cleaned up, never committed', () => {
  const dir = freshDir();
  const body = ex.generateExport(db, { format: 'csv' }).body;
  assert.throws(
    () => w.writeExportTo(dir, true, body, 'csv', 'local-full', { write: () => 0 }),
    /write stalled/,
    'a write making no progress fails',
  );
  assert.deepEqual(readdirSync(dir), [], 'no temporary and no partial artifact survive');

  // And a write that stops PART WAY must not commit what it managed to write.
  const half = (fd: number, buf: Buffer, off: number, len: number): number => {
    void fd; void buf; void len;
    return off === 0 ? 10 : 0;                        // ten bytes, then stall
  };
  assert.throws(() => w.writeExportTo(dir, true, body, 'csv', 'local-full', { write: half }), /write stalled/);
  assert.deepEqual(readdirSync(dir), [], 'the partial file is removed rather than renamed into place');
});

test('a failed commit is cleaned up', () => {
  const dir = freshDir();
  // Occupy the target name with a directory so the rename cannot succeed.
  mkdirSync(join(dir, 'short-registry.csv'));
  assert.throws(() => w.writeExportTo(dir, true, 'body', 'csv', 'local-full'), /.*/);
  assert.deepEqual(readdirSync(dir), ['short-registry.csv'], 'no temporary survives the failure');
  assert.ok(statSync(join(dir, 'short-registry.csv')).isDirectory(), 'and the obstruction is untouched');
});

test('a stale temporary name does not block a valid export', () => {
  const dir = freshDir();
  // A crashed run can leave one behind; PID reuse must not make this periodic.
  writeFileSync(join(dir, '.tmp-short-registry.csv-deadbeefdeadbeef00'), 'leftover', { mode: 0o600 });
  const body = ex.generateExport(db, { format: 'csv' }).body;
  const p = w.writeExportTo(dir, true, body, 'csv', 'local-full');
  assert.equal(readFileSync(p, 'utf8'), body, 'the export still succeeds');
});

test('source: the sequence is descriptor-relative with no chmod-after-write', () => {
  const src = readFileSync(join(APP, 'src', 'core', 'export-write.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  assert.match(src, /O_RDONLY \| C\.O_DIRECTORY \| C\.O_NOFOLLOW/, 'the directory open is non-following');
  assert.match(src, /fchmodSync\(fd, 0o700\)/, 'the mode is set on the descriptor');
  assert.ok(!/chmodSync\(\s*dir/.test(src), 'no chmod by path on the destination');
  assert.match(src, /O_CREAT \| C\.O_EXCL \| C\.O_WRONLY \| C\.O_NOFOLLOW, 0o600/,
    'the temporary is created exclusively, non-following, at 0600');
  // Create, rename, and cleanup all go through /proc/self/fd/<dirfd>.
  for (const call of [/openSync\(`\$\{at\}\//, /renameSync\(`\$\{at\}\/.*`\$\{at\}\//s, /unlinkSync\(`\$\{at\}\//]) {
    assert.match(src, call, 'operand is descriptor-relative');
  }
  assert.ok(!/renameSync\(join\(/.test(src), 'no by-pathname rename into the destination');
});

// ═══ --stdout and the strict parser ═══════════════════════════════════

test('--stdout streams the artifact byte-for-byte and creates no file', () => {
  const dir = freshDir();
  for (const [format, audience] of IDENTITIES) {
    const args = ['--format', format, ...(audience === 'portable' && format !== 'md' ? ['--portable'] : []), '--stdout'];
    const r = cli(args, dir);
    assert.equal(r.status, 0);
    const expected = ex.generateExport(db, { format, portable: audience === 'portable' }).body;
    // Every artifact embeds its own generation stamp, and the CLI subprocess
    // ran a moment after this one, so the stamps differ whenever the second
    // ticks. Normalising it is what makes the comparison about the STREAM
    // rather than about the clock — and the property under test is that the
    // stream is unmodified: console.log's appended newline would still fail here.
    const stamp = (t: string) => t.replace(/\d{6}-\d{6}/g, '<stamp>');
    assert.equal(stamp(r.stdout), stamp(expected), `${format}/${audience} streams the artifact exactly`);
    assert.equal(r.stdout.length, expected.length, 'and to the byte — no trailing newline added');
  }
  assert.deepEqual(readdirSync(dir), [], 'no artifact and no temporary was created');
});

test('--stdout is byte-for-byte literal, proven against a fixed response', async () => {
  // The test above normalises the generation stamp, because the CLI subprocess
  // generates its artifact a moment after this process does. That keeps the
  // comparison honest about the STREAM but stops it being a literal byte
  // assertion. This one removes the clock entirely: a stub server returns a
  // fixed body, so any modification by the CLI — an appended newline, an
  // encoding change, a truncation — shows up as an exact mismatch.
  //
  // The stub runs as a CHILD PROCESS for the same reason the core does:
  // execFileSync blocks this event loop, so an in-process server could never
  // answer the CLI child and the test would hang until its timeout.
  const FIXED = 'code,expansion\r\nws,workspace\r\n\u0001caf\u00e9 \u2014 \u26a1 no trailing newline';
  const b64 = Buffer.from(FIXED, 'utf8').toString('base64');
  const stubPath = join(scratch, 'stub-server.mjs');
  writeFileSync(stubPath, `import { createServer } from 'node:http';
const body = Buffer.from('${b64}', 'base64');
createServer((_q, res) => {
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="short-registry-260901.csv"',
  });
  res.end(body);
}).listen(47996, '127.0.0.1');
`);
  const stub = spawn(process.execPath, [stubPath], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch('http://127.0.0.1:47996/api/export'); break; }
      catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    const dir = freshDir();
    const env = { ...process.env, SHORT_EXPORT_DIR: dir, SHORT_URL: 'http://127.0.0.1:47996' };
    const stdout = execFileSync(process.execPath, [CLI, 'export', '--format', 'csv', '--stdout'],
      { env, encoding: 'buffer' }) as unknown as Buffer;
    assert.equal(Buffer.compare(stdout, Buffer.from(FIXED, 'utf8')), 0,
      '--stdout reproduces the received bytes exactly — no newline added, nothing re-encoded');
    assert.deepEqual(readdirSync(dir), [], 'and creates no file');

    // The same fixed bytes must also survive the managed write unchanged, so
    // the stream and the file are provably the same artifact.
    const written = execFileSync(process.execPath, [CLI, 'export', '--format', 'csv'],
      { env, encoding: 'utf8' }).trim();
    assert.equal(Buffer.compare(readFileSync(written), Buffer.from(FIXED, 'utf8')), 0,
      'the managed file holds exactly the received bytes too');
  } finally {
    stub.kill();
  }
});

// Drives a real shell pipeline through /bin/bash to close the reader early, which
// is how SIGPIPE/EPIPE is provoked deterministically. Windows has neither /bin/bash
// nor SIGPIPE, so there is no equivalent to assert — the test is skipped rather
// than reshaped into something that proves nothing.
test('--stdout survives a reader that closes the pipe early', posixOnly, async () => {
  // console.log swallows EPIPE; process.stdout.write does not. Changing one for
  // the other to gain byte-exactness cost pipe safety, and every other stdout
  // test captures the output IN FULL, so none of them has a closing reader.
  // `short export --format json --stdout | jq .` is in the CLI's own help.
  // Regression: `--stdout | head` once died with an unhandled EPIPE mid-artifact.
  //
  // Two things had to be right for this test to mean anything, and neither was
  // obvious:
  //   - STDOUT itself must be the pipe with the early-exiting reader. An
  //     earlier version wrote `2>&1 >/dev/null | head`, sending stdout to
  //     /dev/null — which never closes — so no EPIPE could occur at all.
  //   - The body must EXCEED THE PIPE BUFFER (64 KiB on Linux). The fixture
  //     registry is tiny, so its artifact fits entirely in the buffer, the
  //     write completes before the reader exits, and no EPIPE is generated.
  //     A stub server supplies a body large enough to be certain.
  // Both versions passed with the guard deliberately removed. This one does not.
  const BIG = 'x'.repeat(4 * 1024 * 1024);
  const stubPath = join(scratch, 'stub-big.mjs');
  writeFileSync(stubPath, `import { createServer } from 'node:http';
const body = Buffer.alloc(${BIG.length}, 0x78);
createServer((_q, res) => {
  res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
  res.end(body);
}).listen(47995, '127.0.0.1');
`);
  const stub = spawn(process.execPath, [stubPath], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch('http://127.0.0.1:47995/api/export'); break; }
      catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    const dir = freshDir();
    const errFile = join(dir, 'err.txt');
    const env = { ...process.env, SHORT_EXPORT_DIR: dir, SHORT_URL: 'http://127.0.0.1:47995' };
    const status = execFileSync('/bin/bash', ['-c',
      '"' + process.execPath + '" "' + CLI + '" export --format csv --stdout 2>"'
      + errFile + '" | head -c 46 >/dev/null; echo "${PIPESTATUS[0]}"',
    ], { env, encoding: 'utf8' }).trim();

    assert.equal(readFileSync(errFile, 'utf8'), '',
      'nothing on stderr — an unhandled EPIPE prints a stack trace here');
    assert.equal(status, '0', 'the CLI itself exits 0 when the reader closes early');
  } finally {
    stub.kill();
  }
});

test('every malformed invocation is rejected before anything is written', () => {
  const cases: [string[], RegExp][] = [
    [['--out', '/tmp/x'], /--out was removed/],
    [['--out'], /--out was removed/],
    [['--out', '--stdout'], /--out was removed/],
    [['--format', 'csv', '--format', 'json'], /repeated option --format/],
    [['--portable', '--portable'], /repeated option --portable/],
    [['--stdout', '--stdout'], /repeated option --stdout/],
    [['--portible'], /unknown option --portible/],
    [['csv'], /unexpected argument "csv"/],
    [['--stdout', 'stray'], /unexpected argument "stray"/],
    [['--format'], /invalid format/],
    [['--format', '--stdout'], /invalid format/],
    [['--format', 'xml'], /invalid format/],
  ];
  for (const [args, message] of cases) {
    const dir = freshDir();
    const r = cli(args, dir);
    assert.equal(r.status, 1, `${args.join(' ')} exits non-zero`);
    assert.match(r.stderr, message, `${args.join(' ')} says why`);
    assert.equal(r.stdout, '', 'and prints no path');
    assert.deepEqual(readdirSync(dir), [], `${args.join(' ')} wrote nothing`);
  }
});

// ═══ the override's bounded authority ═════════════════════════════════

test('the override resolves the directory and touches only the seven identities', () => {
  const dir = freshDir();
  // Unrelated content the app must leave completely alone.
  writeFileSync(join(dir, 'notes.txt'), 'owner data');
  mkdirSync(join(dir, 'subdir'));
  writeFileSync(join(dir, 'subdir', 'deep.txt'), 'deeper owner data');

  for (const [format, audience] of IDENTITIES) {
    const args = ['--format', format, ...(audience === 'portable' && format !== 'md' ? ['--portable'] : [])];
    assert.equal(cli(args, dir).status, 0);
  }
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'owner data', 'unrelated file untouched');
  assert.equal(readFileSync(join(dir, 'subdir', 'deep.txt'), 'utf8'), 'deeper owner data', 'and not recursed into');
  assert.deepEqual(readdirSync(dir).sort(),
    [...w.MANAGED_EXPORT_NAME, 'notes.txt', 'subdir'].sort(),
    'exactly the seven identities were added, nothing removed');
});

test('a missing override directory is created at 0700; absent, the default resolves', () => {
  const dir = join(freshDir(), 'not', 'yet', 'there');
  assert.ok(!existsSync(dir));
  const r = cli(['--format', 'csv'], dir);
  assert.equal(r.status, 0);
  assert.ok(existsSync(dir), 'the missing directory was created');
  if (!posixOnly.skip) assert.equal(statSync(dir).mode & 0o7777, 0o700, 'created 0700');

  // With the variable absent the default is <state dir>/export — resolved
  // only, never written to by this suite. The state directory is the one THIS
  // suite set before any core module loaded, so the default sits in scratch
  // whatever SHORT_STATE_DIR the outer shell carries; the real managed path is
  // never resolved into.
  const saved = process.env.SHORT_EXPORT_DIR;
  delete process.env.SHORT_EXPORT_DIR;
  const resolved = w.resolveExportDir();
  if (saved !== undefined) process.env.SHORT_EXPORT_DIR = saved;
  assert.equal(resolved.dir, join(scratch, 'export'), 'the default follows the state directory this suite configured');
  assert.equal(w.EXPORT_DIR_DEFAULT, join(scratch, 'export'), 'and was bound at load from this suite, not from the outer shell');
  assert.notEqual(resolved.dir, REAL_MANAGED, 'the user\'s real managed directory is never the default under test');
  assert.equal(resolved.isDefault, true, 'and only that path takes the mode-repair branch');
});

// ═══ win32 — what the Windows writer does deliver ═══════════════════════
//
// NTFS has no mode bits, no uid, and Node offers no openat, so four of the
// properties above cannot exist there. These tests pin the ones that can, so
// the win32 branch is not simply "the POSIX one minus its checks".

test('win32 — a junction at the destination is refused, not followed', win32Only, () => {
  const home = freshDir();
  const real = join(home, 'real');
  mkdirSync(real);
  const link = join(home, 'link');
  // A junction, not a symlink: creating a directory symlink on Windows needs
  // either elevation or developer mode, and a junction is the redirection an
  // unprivileged process can actually plant.
  symlinkSync(real, link, 'junction');

  assert.throws(() => w.writeExportTo(link, true, 'body', 'csv', 'local-full'),
    /reparse point/, 'the reparse point fails closed');
  assert.deepEqual(readdirSync(real), [], 'and nothing was written through it');
});

test('win32 — a planted file at the temporary name cannot be followed or truncated', win32Only, () => {
  const dir = freshDir();
  const body = ex.generateExport(db, { format: 'csv' }).body;
  // The temporary carries a random nonce, so the realistic adversarial shape is
  // the managed NAME being pre-placed: the commit must replace it wholesale.
  writeFileSync(join(dir, 'short-registry.csv'), 'stale content that must not survive');
  const p = w.writeExportTo(dir, true, body, 'csv', 'local-full');
  assert.equal(readFileSync(p, 'utf8'), body, 'the artifact replaced the stale file entirely');
});

test('win32 — a stalled write is removed, never committed', win32Only, () => {
  const dir = freshDir();
  const body = ex.generateExport(db, { format: 'csv' }).body;
  assert.throws(
    () => w.writeExportTo(dir, true, body, 'csv', 'local-full', { write: () => 0 }),
    /write stalled/,
  );
  assert.deepEqual(readdirSync(dir), [], 'no temporary and no artifact are left behind');
});

test('win32 — source: the win32 branch is separate and keeps its own guards', win32Only, () => {
  const src = readFileSync(join(APP, 'src', 'core', 'export-write.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  assert.match(src, /if \(isWindows\) return writeExportToWin32\(/, 'the POSIX writer dispatches, it does not branch inline');
  assert.match(src, /isSymbolicLink\(\)/, 'the win32 branch refuses a reparse point');
  assert.match(src, /C\.O_CREAT \| C\.O_EXCL \| C\.O_WRONLY, 0o600/, 'the temporary is still created exclusively');
  assert.match(src, /seen\.size !== buf\.length/, 'and the reported path is proven to hold the committed bytes');
});
