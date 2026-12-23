// Seat identity and every filesystem location this application owns.
//
// This module is the single place that knows where state lives; every other
// module imports a resolved value. paths.test.ts enforces the rule by reading
// the other modules' source, so a hardcoded state path fails the build.
//
// Two binding times, stated so a test suite orders its setup correctly:
//   at module load   SHORT_STATE_DIR (the state directory itself, hence LIVE_DB
//                    and every default derived from it)
//   at call time     SHORT_CONFIG     the configuration file (default <state dir>/config.json)
//                    SHORT_DB, SHORT_VIEW_DIR, SHORT_DICT, SHORT_BENCH_CWD,
//                    SHORT_CORPUS_CLAUDE, SHORT_CORPUS_CODEX     single locations
//                    SHORT_SEAT, SHORT_LOCAL_HOSTNAMES           single settings
// A suite therefore sets every SHORT_* variable before importing this module or
// any module that imports it (db.ts also captures SHORT_DB once, at its load).
// SHORT_EXPORT_DIR is resolved in export-write.ts, which also bounds its authority.

import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig, parseHostnames, parseSeatId, type PeerConfig, type ShortConfig } from './config.js';

export const isWindows = process.platform === 'win32';

/** A seat is one install of this application with its own registry. Two
 * installs that share a disk (a dual-boot machine, say) can be paired as
 * peers and replay each other's change logs; a single install is one seat. */
export type Seat = string;

/** Default state directory: `%LOCALAPPDATA%\short` on Windows, otherwise
 * `$XDG_STATE_HOME/short` or `~/.local/state/short`. A system service sets
 * SHORT_STATE_DIR instead (the shipped systemd unit uses /var/lib/short). */
export function defaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
  windows: boolean = isWindows,
  home: string = homedir(),
): string {
  if (windows) return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'short');
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'short');
}

/** Where this install keeps its registry, generated views, exports and
 * snapshots. Mode/ACL expectations are enforced by the modules that write
 * here, not by this one. */
export const STATE_DIR = process.env.SHORT_STATE_DIR || defaultStateDir();

/** The canonical registry file of THIS install. `backup.ts` compares the
 * effective database path against it before taking an owner-facing snapshot,
 * so it is never an override. */
export const LIVE_DB = join(STATE_DIR, 'short.db');

export const configPath = (): string => process.env.SHORT_CONFIG || join(STATE_DIR, 'config.json');

/** The parsed configuration file (defaults when there is none). */
export const config = (): ShortConfig => loadConfig(configPath());

/** This install's seat id: SHORT_SEAT, else the config file, else `local`.
 * It is written into every change_log row as `origin`, so an invalid value is
 * refused rather than guessed around. */
export function seat(): Seat {
  const env = process.env.SHORT_SEAT;
  if (env) return parseSeatId('SHORT_SEAT', 'SHORT_SEAT', env);
  return config().seat;
}

/** The configured peer, or null when this install is not paired. */
export const peer = (): PeerConfig | null => config().peer;

/** Hostnames treated as this machine: SHORT_LOCAL_HOSTNAMES (comma-separated)
 * or the config file's `localHostnames`. */
export function localHostnames(): string[] {
  const env = process.env.SHORT_LOCAL_HOSTNAMES;
  if (env !== undefined) {
    return parseHostnames('SHORT_LOCAL_HOSTNAMES', 'SHORT_LOCAL_HOSTNAMES', env.split(',').map((h) => h.trim()).filter(Boolean));
  }
  return config().localHostnames;
}

export const paths = {
  /** Registry database. */
  get db(): string { return process.env.SHORT_DB ?? LIVE_DB; },
  /** Generated markdown views (`short view`). */
  get viewDir(): string { return process.env.SHORT_VIEW_DIR ?? join(STATE_DIR, 'view'); },
  /** Managed export destination default; the override is resolved in export-write.ts,
   * which also bounds the override's authority. */
  get exportDir(): string { return join(STATE_DIR, 'export'); },
  /** Verified recovery snapshots, beside the database in use, so an isolated
   * test database keeps its snapshots beside itself. */
  get backupDir(): string { return join(dirname(this.db), 'bk'); },
  /** Owner-extensible corpus word lists, one term per line. */
  get corpusDenylist(): string { return join(STATE_DIR, 'corpus-denylist.txt'); },
  get corpusAllowlist(): string { return join(STATE_DIR, 'corpus-allowlist.txt'); },
  /** AI transcript trees the corpus scan reads: Claude Code projects and
   * Codex sessions in the running user's home. */
  get corpusClaude(): string { return process.env.SHORT_CORPUS_CLAUDE ?? join(homedir(), '.claude', 'projects'); },
  get corpusCodex(): string { return process.env.SHORT_CORPUS_CODEX ?? join(homedir(), '.codex', 'sessions'); },
  /** Word list that keeps derivation guesses off ordinary English words. POSIX
   * systems usually ship one; on Windows place a copy in the state directory. */
  get dict(): string {
    return process.env.SHORT_DICT ?? (isWindows ? join(STATE_DIR, 'dict', 'words') : '/usr/share/dict/words');
  },
  /** Working directory for the benchmark probes: a neutral place with no
   * project files for a model CLI to read. */
  get benchCwd(): string { return process.env.SHORT_BENCH_CWD ?? tmpdir(); },
} as const;
