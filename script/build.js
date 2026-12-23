#!/usr/bin/env node
// Build — compile, ship schema.sql beside the compiled core, restore the
// executable bit on the two entry points.
//
// Written in Node rather than as `tsc && cp … && chmod +x …`, which assumes a
// POSIX shell, `cp` and `chmod`, so the same build runs on Windows.
//
// tsc is invoked through its own JS entry point with THIS node, not through the
// `.bin` shim: the shim is a shell script on POSIX and a `.CMD` on Windows, and
// spawning either correctly from Node differs by platform for no benefit.

import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const isWindows = process.platform === 'win32';

const step = (label, result) => {
  if (result.error) {
    console.error(`build: ${label} could not start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`build: ${label} failed with status ${result.status}`);
    process.exit(result.status ?? 1);
  }
};

step('tsc', spawnSync(
  process.execPath,
  [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'tsconfig.json')],
  { stdio: 'inherit', cwd: root },
));

// schema.sql is read at runtime from beside the compiled db module (db.ts reads
// it relative to import.meta.url), so it is part of the build output, not a
// source-tree lookup.
mkdirSync(join(root, 'dist', 'core'), { recursive: true });
copyFileSync(join(root, 'src', 'core', 'schema.sql'), join(root, 'dist', 'core', 'schema.sql'));

// tsc emits mode 0644. On POSIX the installed commands are symlinks straight
// at these files, and the MCP server is spawned as a binary, so a build that
// does not restore the executable bit breaks both with "permission denied".
// NTFS carries no executable bit and Windows resolves commands by extension —
// the `bin\short.cmd` / `bin\sho.cmd` launchers do that job there — so the
// chmod is skipped rather than emulated.
if (!isWindows) {
  for (const rel of [join('dist', 'cli', 'main.js'), join('dist', 'mcp', 'main.js')]) {
    chmodSync(join(root, rel), 0o755);
  }
}

console.log(`build: complete (${process.platform})`);
