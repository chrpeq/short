// Seat identity, configuration, resolved locations, and the guards that keep
// them in one file.
//
// Two kinds of test live here. The first kind exercises paths.ts and
// config.ts directly. The second kind reads the SOURCE of the other modules
// and asserts a property about how they are written — that no module
// re-derives a state path, and that every POSIX-only syscall sits behind a
// platform branch. Source pinning is the only way to catch the regression that
// matters: a future edit that hardcodes a state path would pass every
// behavioural test on one platform and fail silently on another.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScratchRoot, removeScratchRoot } from '../fixture/scratch.js';

const scratch = createScratchRoot('short-paths-');
process.env.SHORT_STATE_DIR = scratch;
after(() => removeScratchRoot(scratch, 'paths test scratch'));
delete process.env.SHORT_CONFIG;
delete process.env.SHORT_SEAT;
delete process.env.SHORT_LOCAL_HOSTNAMES;

const {
  STATE_DIR, LIVE_DB, config, defaultStateDir, isWindows, localHostnames, paths, peer, seat,
} = await import('../core/paths.js');
const { ConfigError, DEFAULT_CONFIG, parseConfig } = await import('../core/config.js');

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = (rel: string): string => readFileSync(join(APP, 'src', rel), 'utf8');
/** Source with comments removed — a path named in a comment is documentation,
 * not a dependency. */
const code = (rel: string): string => source(rel)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

const withEnv = <T>(vars: Record<string, string | undefined>, fn: () => T): T => {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

let configN = 0;
/** A fresh config file path per call: loadConfig caches by path. */
const writeConfig = (body: unknown): string => {
  const file = join(scratch, `config-${++configN}.json`);
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
};

test('with no config file every setting has its documented default', () => {
  assert.deepEqual(config(), { ...DEFAULT_CONFIG, localHostnames: [] });
  assert.equal(seat(), 'local');
  assert.equal(peer(), null, 'an install is unpaired unless a peer is configured');
  assert.deepEqual(localHostnames(), []);
});

test('the seat comes from SHORT_SEAT, else the config file, and an invalid id is refused', () => {
  const file = writeConfig({ seat: 'desktop' });
  withEnv({ SHORT_CONFIG: file }, () => {
    assert.equal(seat(), 'desktop');
    assert.equal(withEnv({ SHORT_SEAT: 'laptop' }, seat), 'laptop', 'the environment wins');
    // An unrecognised origin would make a peer replay a seat's own rows back
    // at it, so a malformed id fails loudly instead of being guessed around.
    for (const bad of ['Desktop', '9x', 'a b', 'x'.repeat(40)]) {
      assert.throws(() => withEnv({ SHORT_SEAT: bad }, seat), ConfigError, `"${bad}" is refused`);
    }
  });
});

test('the config file is validated: unknown keys, bad seats, bad hostnames and bad JSON are refused by name', () => {
  assert.throws(() => parseConfig('{"seet":"x"}', 'c.json'), /unknown top-level key\(s\): seet/);
  assert.throws(() => parseConfig('{"seat":"a","peer":{"seat":"a","stateDir":"/x"}}', 'c.json'), /peer\.seat must differ/);
  assert.throws(() => parseConfig('{"peer":{"seat":"b"}}', 'c.json'), /peer\.stateDir/);
  assert.throws(() => parseConfig('{"peer":{"seat":"b","stateDir":"/x","extra":1}}', 'c.json'), /unknown peer key/);
  assert.throws(() => parseConfig('{"localHostnames":["dev box"]}', 'c.json'), /localHostnames\[0\]/);
  assert.throws(() => parseConfig('{"localHostnames":"devbox"}', 'c.json'), /must be an array/);
  assert.throws(() => parseConfig('{', 'c.json'), /not valid JSON/);
  assert.throws(() => parseConfig('[]', 'c.json'), /JSON object/);
  assert.deepEqual(
    parseConfig('{"seat":"linux","peer":{"seat":"windows","stateDir":"/media/peer/short"},"localHostnames":["DevBox"]}', 'c.json'),
    { seat: 'linux', peer: { seat: 'windows', stateDir: '/media/peer/short' }, localHostnames: ['devbox'] },
    'a full file parses, hostnames lower-cased',
  );
});

test('a configured peer and local hostnames are read from the config file; the hostname variable overrides it', () => {
  const file = writeConfig({ seat: 'linux', peer: { seat: 'windows', stateDir: '/media/peer/short' }, localHostnames: ['devbox'] });
  withEnv({ SHORT_CONFIG: file }, () => {
    assert.deepEqual(peer(), { seat: 'windows', stateDir: '/media/peer/short' });
    assert.deepEqual(localHostnames(), ['devbox']);
    assert.deepEqual(withEnv({ SHORT_LOCAL_HOSTNAMES: 'alpha, beta' }, localHostnames), ['alpha', 'beta']);
    assert.deepEqual(withEnv({ SHORT_LOCAL_HOSTNAMES: '' }, localHostnames), [], 'an empty variable means none');
  });
});

test('the default state directory follows the platform convention', () => {
  assert.equal(defaultStateDir({ XDG_STATE_HOME: '/x/state' }, false, '/h'), join('/x/state', 'short'));
  assert.equal(defaultStateDir({}, false, '/h'), join('/h', '.local', 'state', 'short'));
  assert.equal(defaultStateDir({ LOCALAPPDATA: 'L' }, true, 'H'), join('L', 'short'));
  assert.equal(defaultStateDir({}, true, 'H'), join('H', 'AppData', 'Local', 'short'));
  assert.equal(STATE_DIR, scratch, 'SHORT_STATE_DIR overrides the default');
});

test('every state location resolves under the state directory', () => {
  withEnv({ SHORT_DB: undefined, SHORT_VIEW_DIR: undefined, SHORT_DICT: undefined, SHORT_BENCH_CWD: undefined }, () => {
    for (const p of [paths.db, paths.viewDir, paths.exportDir, paths.backupDir, paths.corpusDenylist, paths.corpusAllowlist]) {
      assert.ok(isAbsolute(p), `${p} is absolute`);
      assert.ok(p.startsWith(STATE_DIR), `${p} sits under ${STATE_DIR}`);
    }
    assert.equal(paths.db, LIVE_DB, 'the default database IS this install\'s live registry');
    // The dictionary is the one exception on POSIX, which ships a system word
    // list; Windows has none, so a copy goes in the state directory.
    assert.equal(paths.dict, isWindows ? join(STATE_DIR, 'dict', 'words') : '/usr/share/dict/words');
    assert.equal(paths.benchCwd, tmpdir(), 'the probe cwd is the OS temp directory');
  });
});

test('every single-location override still wins, and is read at call time', () => {
  withEnv({ SHORT_DB: join(STATE_DIR, 'scratch', 'reg.db') }, () => {
    assert.equal(paths.db, join(STATE_DIR, 'scratch', 'reg.db'), 'SHORT_DB redirects the registry');
    assert.equal(paths.backupDir, join(STATE_DIR, 'scratch', 'bk'),
      'and snapshots follow the database, so an isolated test keeps its own');
  });
  withEnv({ SHORT_VIEW_DIR: 'X_VIEW' }, () => assert.equal(paths.viewDir, 'X_VIEW'));
  withEnv({ SHORT_DICT: 'X_DICT' }, () => assert.equal(paths.dict, 'X_DICT'));
  withEnv({ SHORT_BENCH_CWD: 'X_CWD' }, () => assert.equal(paths.benchCwd, 'X_CWD'));
  withEnv({ SHORT_CORPUS_CLAUDE: 'X_C', SHORT_CORPUS_CODEX: 'X_X' }, () => {
    assert.equal(paths.corpusClaude, 'X_C');
    assert.equal(paths.corpusCodex, 'X_X');
  });
  // The single-location overrides are read at call time. The state directory
  // itself (SHORT_STATE_DIR) is the exception: it is bound at module load,
  // which is why every suite sets it before importing any core module.
  assert.equal(withEnv({ SHORT_VIEW_DIR: undefined }, () => paths.viewDir), join(STATE_DIR, 'view'));
  assert.equal(withEnv({ SHORT_STATE_DIR: 'X_STATE' }, () => STATE_DIR), scratch,
    'SHORT_STATE_DIR was bound when this module loaded; a later change does not move it');
});

// ═══ Class guards — properties of how the other modules are written ═════════

test('no module outside paths.ts re-derives a state path', () => {
  // Comments are stripped first, so documentation naming a location is unaffected.
  const OFFENDERS = ['core/db.ts', 'core/config.ts', 'core/view.ts', 'core/backup.ts', 'core/corpus.ts',
    'core/api.ts', 'core/export-write.ts', 'core/server.ts', 'core/benchmark.ts', 'core/probe.ts',
    'core/sync.ts', 'core/seed.ts', 'cli/main.ts', 'mcp/main.ts'];
  for (const rel of OFFENDERS) {
    const src = code(rel);
    for (const marker of ['XDG_STATE_HOME', 'LOCALAPPDATA', "'.local'", "'state'"]) {
      assert.ok(!src.includes(marker), `${rel} must take its state directory from paths.ts (found ${marker})`);
    }
    assert.ok(!src.includes("'.claude'") && !src.includes("'.codex'"), `${rel} must take the transcript trees from paths.ts`);
    assert.ok(!src.includes('/usr/share/dict'), `${rel} must take the dictionary from paths.ts`);
  }
});

test('every POSIX-only syscall sits behind a platform branch', () => {
  // chmod, geteuid, O_NOFOLLOW and O_DIRECTORY either do nothing on Windows or
  // fail there. Each surviving use must be reachable only on POSIX — otherwise
  // it reads as a guard that holds when it does not.
  const db = code('core/db.ts');
  // The guard must be the FIRST statement of the clamp. Comparing the guard's
  // offset against the first `chmodSync` anywhere in the file would match the
  // import line instead and pass whatever the body did.
  assert.match(db, /function clampPermissions\(\): void \{\s*if \(isWindows\) return;/,
    'the permission clamp returns early on win32, before touching any mode');

  const backup = code('core/backup.ts');
  assert.match(backup, /if \(!isWindows\) chmodSync\(dir, 0o700\);/, 'the snapshot directory clamp is POSIX-only');
  assert.match(backup, /if \(!isWindows\) chmodSync\(path, 0o600\)/, 'the snapshot file clamp is POSIX-only');
  // The reparse-point refusal is NOT platform-gated: it holds everywhere.
  assert.match(backup, /stat\.isSymbolicLink\(\)/, 'a redirected backup directory fails closed everywhere');

  const write = code('core/export-write.ts');
  assert.match(write, /if \(isWindows\) return writeExportToWin32\(/, 'the POSIX export writer is not entered on win32');
  // Exactly one uid judgement and one descriptor chmod remain, and both are in
  // the POSIX writer the dispatch above has already stepped around.
  // Count CALLS, not mentions: both names also appear in the import list.
  assert.equal((write.match(/geteuid\?\.\(\)/g) ?? []).length, 1, 'the uid check was not duplicated into the win32 writer');
  assert.equal((write.match(/fchmodSync\(/g) ?? []).length, 1, 'nor was the descriptor chmod');
});

test('the build script is platform-neutral and the Windows launchers exist', () => {
  const pkg = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts.build, 'node script/build.js',
    'the build runs through Node, not a POSIX shell pipeline');
  for (const shellism of ['cp ', 'chmod ', '&&']) {
    assert.ok(!pkg.scripts.build.includes(shellism), `the build script carries no ${shellism.trim()}`);
  }
  const build = readFileSync(join(APP, 'script', 'build.js'), 'utf8');
  assert.match(build, /if \(!isWindows\) \{/, 'the executable-bit restore is POSIX-only');
  assert.match(build, /copyFileSync\(/, 'schema.sql is still shipped beside the compiled core');
  // The suites are handed to Node as an explicit file list: `--test dist/test/`
  // resolves as a module path on Windows.
  assert.equal(pkg.scripts.test, 'pnpm build && node script/test.js');
  const runner = readFileSync(join(APP, 'script', 'test.js'), 'utf8');
  assert.match(runner, /\['--test', '--test-concurrency=1', \.\.\.files\.map/,
    'the runner serializes isolated suites and passes explicit files, not a directory or a glob');
  for (const launcher of ['short.cmd', 'sho.cmd']) {
    const text = readFileSync(join(APP, 'bin', launcher), 'utf8');
    assert.match(text, /node "%~dp0\.\.\\dist\\cli\\main\.js" %\*/,
      `${launcher} launches the same entry point the POSIX symlinks point at`);
    // CRLF and ASCII, deliberately. cmd.exe mis-parses an LF-only batch file:
    // it prints "not recognized as an internal or external command" on every
    // call while still running the command. Nothing else keeps these files in
    // Windows form when the repository is edited on POSIX.
    assert.ok(text.includes('\r\n'), `${launcher} must keep CRLF line endings`);
    assert.ok(!/[^\x00-\x7F]/.test(text), `${launcher} must stay ASCII — cmd reads it in the OEM code page`);
  }
});
