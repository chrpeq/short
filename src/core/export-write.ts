// Managed export destination — where `short export` puts its artifact.
//
// A small feature with a large filesystem contract. The bytes are already
// generated elsewhere; everything here exists so that they cannot be written
// somewhere unintended, observed by anyone else on the way, or reported at a
// path that does not lead to them. Repeated design review produced this
// sequence — each check below closes a specific, named hole, and the comments
// say which, because a later reader will otherwise be tempted to simplify one
// away.
//
// The writer is the CLI process, not the service: the CLI fetches the artifact
// over HTTP and performs this write itself, so every ownership judgement is
// against ITS effective UID.

import {
  closeSync, constants as C, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync,
  renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import type { ExportAudience, ExportFormat } from './export.js';
import { isWindows, paths } from './paths.js';

/** The default managed directory: `export/` in the state directory, beside
 * `view/` and `bk/` (paths.ts). */
export const EXPORT_DIR_DEFAULT = paths.exportDir;

/** Supported runtime override, alongside SHORT_DB and SHORT_VIEW_DIR.
 * Deliberately NOT described as test-only: an environment variable cannot be,
 * and documenting an unenforceable restriction is worse than documenting none.
 * Its authority is bounded instead — see establishDirectory and writeManaged. */
export function resolveExportDir(): { dir: string; isDefault: boolean } {
  const override = process.env.SHORT_EXPORT_DIR;
  if (override) return { dir: resolve(override), isDefault: false };
  return { dir: EXPORT_DIR_DEFAULT, isDefault: true };
}

/** The managed filename: a stable identity, carrying NO date.
 *
 * This is deliberately not the API's `Content-Disposition` name, which IS
 * dated. A dated managed name would overwrite in place only until midnight;
 * across a rollover it silently becomes an archive, contradicting "re-export
 * always overwrites" — and
 * repairing that needs a delete-after-write whose failure mode leaves exactly
 * the archive the design forbids. Removing the date removes the problem.
 *
 * Nothing is lost: every artifact states its own generation time in band (the
 * CSV `export_generated` column, the HTML banner, JSON's `generated`, the
 * markdown preamble), so provenance survives being copied elsewhere — which a
 * filename does not guarantee. It also matches `view/`, whose current-state
 * artifacts carry no date either.
 *
 * Seven identities in total: markdown is always portable and suffix-free,
 * the other three formats have a local-full and a portable form. */
export function managedExportName(format: ExportFormat, audience: ExportAudience): string {
  const suffix = format !== 'md' && audience === 'portable' ? '-portable' : '';
  return `short-registry${suffix}.${format}`;
}

/** Every managed filename, for callers that need to reason about the set. */
export const MANAGED_EXPORT_NAME: readonly string[] = [
  managedExportName('md', 'portable'),
  ...(['csv', 'html', 'json'] as const).flatMap((f) => [
    managedExportName(f, 'local-full'), managedExportName(f, 'portable'),
  ]),
];

export class ExportWriteError extends Error {}

const refuse = (why: string): never => { throw new ExportWriteError(why); };

/** Steps 1a–1e of establishing the directory. The ORDER is load-bearing and is why this is one
 * function rather than a few inline calls:
 *
 *   1a create if absent            1d fchmod — DEFAULT PATH ONLY
 *   1b open O_NOFOLLOW             1e fstat again: mode is exactly 0700
 *   1c fstat: type + ownership
 *
 * Ownership is judged first and is never repairable — chmod'ing a directory
 * belonging to someone else is how `SHORT_EXPORT_DIR=/etc` would have stripped
 * access from unrelated data. Mode is judged last, after the one repair that is
 * legitimate, because a mode check placed before the clamp would reject the very
 * directory the clamp exists to fix.
 *
 * Returns an open descriptor. The caller owns closing it, and must perform every
 * subsequent operation relative to it. */
function establishDirectory(dir: string, isDefault: boolean): number {
  // 1a — create if absent. An existing directory is untouched by this.
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1b — a non-following open fails closed on a symlink. This, not an lstat,
  // is what makes "never followed through a symlink" true: a check-then-open
  // can be raced by replacing the path between the two calls.
  let fd: number;
  try {
    fd = openSync(dir, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  } catch (e) {
    return refuse(
      `export destination ${dir} could not be opened as a real directory `
      + `(a symlink is refused): ${(e as Error).message}`,
    );
  }

  try {
    // 1c — type and ownership, from the DESCRIPTOR. Mode is not judged yet.
    // A 0700 directory owned by another user is one THAT USER can create
    // entries in, which is exactly the capability the commit-race argument
    // assumes nobody has. Mode alone never meant "only us".
    const before = fstatSync(fd);
    if (!before.isDirectory()) refuse(`export destination ${dir} is not a directory`);
    const me = process.geteuid?.();
    if (me !== undefined && before.uid !== me) {
      refuse(
        `export destination ${dir} is owned by uid ${before.uid}, not by this process (uid ${me}). `
        + 'It is refused rather than adjusted: changing the mode of a directory belonging to '
        + 'someone else could strip access from unrelated data.',
      );
    }

    // 1d — repair the mode, DEFAULT PATH ONLY, and through the descriptor.
    // A nominated directory is never chmod'd; nomination confers no permission
    // to modify the directory itself.
    if (isDefault) fchmodSync(fd, 0o700);

    // 1e — now the mode must be exactly 0700. For the default this holds
    // because 1d just made it so; for a nominated directory nothing changed,
    // so this is where a non-0700 one is refused, having mutated nothing.
    const mode = fstatSync(fd).mode & 0o7777;
    if (mode !== 0o700) {
      refuse(
        `export destination ${dir} is mode ${mode.toString(8).padStart(4, '0')}, not 0700. `
        + 'Exports contain machine-local content, and a directory others can write to '
        + 'cannot be committed into safely; it is refused rather than modified.',
      );
    }
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}


/** Test seams, documented rather than hidden. Two properties of this module can
 * only be proven by controlling an interleaving or a syscall result, and a
 * comment claiming they hold is not proof:
 *
 * - `afterOpen` runs after the directory is established and before the
 *   temporary file is created — the exact moment a directory swap would occur.
 * - `write` substitutes for `writeSync`, so a short write can be simulated.
 *   `writeSync` returning fewer bytes than requested is real POSIX behaviour
 *   that is impractical to provoke on demand, and the consequence of getting it
 *   wrong is a truncated artifact committed as success.
 *
 * Production callers pass neither. */
export type ExportWriteHook = {
  afterOpen?: (dir: string) => void;
  write?: (fd: number, buf: Buffer, offset: number, length: number) => number;
};

/** Write one artifact into the managed directory and return its absolute path.
 *
 * Everything after the directory is established happens through the retained
 * descriptor, via Linux's descriptor-relative path form `/proc/self/fd/<fd>/x`.
 * Node exposes no openat/renameat; this resolves through the pinned inode and
 * is unaffected by any later change to the original path. Securing only the
 * fchmod would not be enough — a by-pathname create or rename can still follow
 * a directory swapped in after validation. (Linux-only, which this app is.) */
export function writeManagedExport(
  body: string, format: ExportFormat, audience: ExportAudience, hook: ExportWriteHook = {},
): string {
  const { dir, isDefault } = resolveExportDir();
  return writeExportTo(dir, isDefault, body, format, audience, hook);
}

/** The writer with its destination supplied explicitly. Exported so tests can
 * drive BOTH directory branches — default (mode is repaired) and nominated
 * (mode is never touched) — against a scratch directory. Driving them through
 * the environment cannot reach the default branch at all, and testing only one
 * proves nothing about the other, since they differ precisely in whether the
 * clamp runs. */
export function writeExportTo(
  dir: string, isDefault: boolean, body: string,
  format: ExportFormat, audience: ExportAudience, hook: ExportWriteHook = {},
): string {
  // The sequence below is Linux-specific by construction — O_DIRECTORY,
  // O_NOFOLLOW and the /proc/self/fd descriptor-relative form have no Windows
  // equivalent reachable from Node (there is no openat and no /proc). The win32
  // branch is a separate function rather than a set of conditionals inside this
  // one, so the POSIX sequence stays exactly as reviewed and neither branch can
  // be "simplified" into the other.
  if (isWindows) return writeExportToWin32(dir, body, format, audience, hook);
  const name = managedExportName(format, audience);
  const fd = establishDirectory(dir, isDefault);
  const at = `/proc/self/fd/${fd}`;
  // A random nonce, not pid-plus-counter. A crashed run can leave a temporary
  // file behind, and PIDs are reused — a later export would then collide at
  // counter zero and fail, contradicting "re-export always overwrites".
  // O_EXCL still does the real work; the nonce just makes a collision
  // vanishingly unlikely rather than periodic.
  //
  // Leftover temporaries from a crash are deliberately NOT swept: they are
  // 0600 files in a 0700 directory, so they are clutter rather than exposure,
  // and a sweep could delete the temporary of a concurrently running export.
  const tmp = `.tmp-${name}-${randomBytes(9).toString('hex')}`;
  let tmpCreated = false;

  try {
    hook.afterOpen?.(dir);

    // Exclusive create at an explicit 0600: never briefly broader whatever the
    // umask, never a collision, and O_EXCL refuses an existing entry —
    // including an existing symlink, the classic redirection.
    let fh: number;
    try {
      fh = openSync(`${at}/${tmp}`, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
    } catch (e) {
      return refuse(`could not create the temporary export file in ${dir}: ${(e as Error).message}`);
    }
    tmpCreated = true;
    try {
      // writeSync may return FEWER bytes than requested without throwing, so a
      // single call is not a complete write: it can leave a truncated file that
      // then gets renamed into place and reported as success. Loop to the end
      // of the buffer, and fail if it stops making progress.
      const buf = Buffer.from(body, 'utf8');
      let written = 0;
      while (written < buf.length) {
        const n = (hook.write ?? writeSync)(fh, buf, written, buf.length - written);
        if (n <= 0) {
          refuse(
            `the export write stalled after ${written} of ${buf.length} bytes in ${dir}; `
            + 'the partial file has been removed rather than committed.',
          );
        }
        written += n;
      }
    } finally {
      closeSync(fh);
    }

    // Atomic commit. rename() does not follow a symlink at its final component
    // — it replaces the link itself — and preserves the source's mode, so the
    // artifact is 0600 from birth and no reader ever sees a truncated file.
    renameSync(`${at}/${tmp}`, `${at}/${name}`);
    tmpCreated = false;

    // The descriptor pinned the directory, which kept the BYTES safe. The path
    // we are about to print is resolved by NAME, and a parent this process does
    // not control can be renamed after the descriptor was opened — leaving the
    // artifact correct, committed, and unreachable by the name we would report.
    // So prove the reported path leads to what was written, or report nothing.
    const reported = join(dir, name);
    const committed = statSync(`${at}/${name}`);
    let seen;
    try {
      seen = statSync(reported);
    } catch {
      return refuse(
        `the export was written, but ${reported} no longer resolves — the destination was `
        + 'moved while the export was in flight. No path is reported, because a path that '
        + 'does not lead to the artifact is worse than none.',
      );
    }
    if (seen.dev !== committed.dev || seen.ino !== committed.ino) {
      refuse(
        `the export was written, but ${reported} now resolves to a different file — the `
        + 'destination was replaced while the export was in flight. No path is reported.',
      );
    }
    return reported;
  } catch (e) {
    // Cleanup covers EVERY failure — open, write, close, rename, or the path
    // proof — not only a failed rename.
    if (tmpCreated) { try { unlinkSync(`${at}/${tmp}`); } catch { /* nothing better to do */ } }
    throw e;
  } finally {
    closeSync(fd);
  }
}

/** The Windows writer. What it keeps from the POSIX sequence, and what it
 * cannot, stated plainly:
 *
 * KEPT — a reparse point (symlink or junction) at the destination is refused
 * before anything is written; the temporary file is created O_EXCL so an entry
 * planted at that name fails the create rather than being followed or truncated;
 * the write loops to completion and a stall removes the partial file instead of
 * committing it; the commit is a replacing rename, so no reader sees a truncated
 * artifact; and the reported path is proven to resolve to the committed bytes.
 *
 * NOT AVAILABLE — the directory cannot be pinned by descriptor, so a destination
 * renamed mid-flight is detected by the final path proof rather than made
 * impossible; there are no mode bits to clamp or to judge, and no uid to compare.
 * The property those checks deliver on POSIX — only the owner can create
 * entries here — must come from the state directory's ACL on Windows
 * (inheritance removed; full control for the owner, SYSTEM and Administrators
 * only); it is NOT re-derived at write time.
 *
 * A nominated directory (SHORT_EXPORT_DIR) therefore carries no mode contract on
 * this seat: it is created if absent, refused if it is a reparse point, and
 * otherwise trusted exactly as far as its own ACL goes. */
function writeExportToWin32(
  dir: string, body: string, format: ExportFormat, audience: ExportAudience, hook: ExportWriteHook = {},
): string {
  const name = managedExportName(format, audience);
  mkdirSync(dir, { recursive: true });
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (e) {
    return refuse(`export destination ${dir} could not be inspected: ${(e as Error).message}`);
  }
  if (dirStat.isSymbolicLink()) {
    refuse(
      `export destination ${dir} is a reparse point (symlink or junction); it is refused rather `
      + 'than followed, because the artifact would land somewhere the owner did not nominate.',
    );
  }
  if (!dirStat.isDirectory()) refuse(`export destination ${dir} is not a directory`);

  const tmp = join(dir, `.tmp-${name}-${randomBytes(9).toString('hex')}`);
  const target = join(dir, name);
  let tmpCreated = false;
  try {
    hook.afterOpen?.(dir);
    let fh: number;
    try {
      fh = openSync(tmp, C.O_CREAT | C.O_EXCL | C.O_WRONLY, 0o600);
    } catch (e) {
      return refuse(`could not create the temporary export file in ${dir}: ${(e as Error).message}`);
    }
    tmpCreated = true;
    const buf = Buffer.from(body, 'utf8');
    try {
      let written = 0;
      while (written < buf.length) {
        const n = (hook.write ?? writeSync)(fh, buf, written, buf.length - written);
        if (n <= 0) {
          refuse(
            `the export write stalled after ${written} of ${buf.length} bytes in ${dir}; `
            + 'the partial file has been removed rather than committed.',
          );
        }
        written += n;
      }
    } finally {
      closeSync(fh);
    }

    // Node's rename replaces an existing file on Windows (MOVEFILE_REPLACE_EXISTING),
    // so the commit is atomic for readers exactly as it is on POSIX.
    renameSync(tmp, target);
    tmpCreated = false;

    // Path proof: the name we are about to report must resolve to a file of the
    // byte length just committed. Without a pinned descriptor this is the only
    // available evidence that the destination was not swapped in flight — and
    // reporting a path that does not lead to the artifact is worse than none.
    let seen;
    try {
      seen = statSync(target);
    } catch {
      return refuse(
        `the export was written, but ${target} no longer resolves — the destination was `
        + 'moved while the export was in flight. No path is reported.',
      );
    }
    if (seen.size !== buf.length) {
      refuse(
        `the export was written, but ${target} is ${seen.size} bytes rather than the ${buf.length} `
        + 'just committed — the destination was replaced while the export was in flight. '
        + 'No path is reported.',
      );
    }
    return target;
  } catch (e) {
    if (tmpCreated) { try { unlinkSync(tmp); } catch { /* nothing better to do */ } }
    throw e;
  }
}

/** The seven managed paths, for documentation and tests. */
export const managedExportPath = (format: ExportFormat, audience: ExportAudience): string =>
  join(resolveExportDir().dir, managedExportName(format, audience));

/** Exported for the test asserting that the managed name is not the dated one. */
export const isManagedName = (p: string): boolean =>
  MANAGED_EXPORT_NAME.includes(basename(p)) && dirname(p).length > 0;
