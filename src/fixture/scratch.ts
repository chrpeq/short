// Scratch roots for the test suites and the eval: created here, remembered here.
//
// This module imports nothing from core/. A suite therefore obtains its scratch
// root BEFORE it sets SHORT_DB and SHORT_STATE_DIR, and before any core module
// is loaded — db.ts and paths.ts resolve those variables at module load, so a
// core import that slips in ahead of the assignments would silently bind the
// suite to the outer shell's locations. export-fixture.ts re-exports
// createScratchRoot and checks isCreatedRoot before it deletes anything.

import { rmSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

/** The marker a creator writes to declare one directory disposable. */
export const SCRATCH_MARKER = '.short-fixture-scratch';

/** Real paths of every scratch root THIS PROCESS created through
 * createScratchRoot(). Membership — not a filename, not a path shape, not a
 * marker anyone could copy — is the authority the destructive fixture builders
 * and removeScratchRoot() check.
 *
 * A marker file can be written into any directory; "empty" can be true of a
 * durable directory that simply has nothing in it yet. Neither proves this
 * process created the place it is about to delete from. Provenance does. */
const createdRoots = new Set<string>();

/** Create a throwaway root for this run and return its real path.
 *
 * The caller cannot nominate a directory. `mkdtemp` creates a fresh, uniquely
 * named one atomically, so there is no window in which the root existed as
 * something else and nothing pre-existing can be inside it. This is the ONLY
 * way to obtain a root the fixture builders will accept.
 *
 * Call it before the fixture database is created, and put the database inside
 * the returned directory. */
export function createScratchRoot(prefix = 'short-fixture-'): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  writeFileSync(join(root, SCRATCH_MARKER), 'created by the short test fixture; this directory is disposable\n');
  createdRoots.add(root);
  return root;
}

/** Whether `realRoot` (already passed through realpath) was created by
 * createScratchRoot() in this process. */
export const isCreatedRoot = (realRoot: string): boolean => createdRoots.has(realRoot);

/** Remove a scratch root this process created, unless SHORT_KEEP_TEST_SCRATCH
 * is set, in which case its path is printed so the evidence can be inspected.
 *
 * Only a root from createScratchRoot() is removed: the same provenance rule
 * that bounds the destructive builders bounds the cleanup. A root that is
 * still held open by a just-killed child process can report EBUSY for a few
 * milliseconds on Windows, so the removal retries briefly before giving up
 * and leaving the directory to the operating system. */
export function removeScratchRoot(root: string, label = 'test scratch'): void {
  if (!isCreatedRoot(root)) throw new Error(`refusing to remove ${root}: not a scratch root this process created`);
  if (process.env.SHORT_KEEP_TEST_SCRATCH) {
    console.log(`Retained ${label}: ${root}`);
    return;
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    try { rmSync(root, { recursive: true, force: true }); createdRoots.delete(root); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw e;
      execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 50)']);   // ~50 ms, synchronously
    }
  }
}
