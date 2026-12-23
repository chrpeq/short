// The optional configuration file. Everything has a working default, so a
// fresh install runs with no file at all; the file exists for the settings a
// default cannot guess: which seat this install is, where its peer's state can
// be read, and which hostnames count as this machine.
//
// Location: $SHORT_CONFIG, else <state dir>/config.json (paths.ts). Unknown
// keys are refused rather than ignored, so a misspelt setting fails loudly
// instead of silently keeping its default.

import { existsSync, readFileSync } from 'node:fs';

export type PeerConfig = {
  /** The peer install's seat id, as recorded in its change log. */
  seat: string;
  /** A directory where this install can read the peer's `short.db`. */
  stateDir: string;
};

export type ShortConfig = {
  /** This install's seat id, stamped on every change it makes. */
  seat: string;
  /** The one peer `short sync` pulls from, or null when the install is alone. */
  peer: PeerConfig | null;
  /** Hostnames of this machine. A code spelled exactly like one is allowed as
   * a local registry code; every other code containing one is refused, and
   * portable exports scrub all of them. */
  localHostnames: string[];
};

export const DEFAULT_CONFIG: Readonly<ShortConfig> = Object.freeze({ seat: 'local', peer: null, localHostnames: [] });

/** A seat id is written into every change_log row and compared on replay, so
 * it is kept to a plain lowercase slug. */
export const SEAT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class ConfigError extends Error {
  constructor(readonly path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ConfigError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function refuseUnknown(path: string, where: string, value: Record<string, unknown>, known: string[]): void {
  const extra = Object.keys(value).filter((k) => !known.includes(k));
  if (extra.length) throw new ConfigError(path, `unknown ${where} key(s): ${extra.join(', ')} (known: ${known.join(', ')})`);
}

export function parseSeatId(path: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || !SEAT_ID.test(value)) {
    throw new ConfigError(path, `${field} must be a lowercase seat id matching ${SEAT_ID} (got ${JSON.stringify(value)})`);
  }
  return value;
}

export function parseHostnames(path: string, field: string, value: unknown): string[] {
  if (!Array.isArray(value)) throw new ConfigError(path, `${field} must be an array of hostname labels`);
  return value.map((h, i) => {
    if (typeof h !== 'string' || !HOSTNAME_LABEL.test(h.toLowerCase())) {
      throw new ConfigError(path, `${field}[${i}] must be a single hostname label such as "devbox" (got ${JSON.stringify(h)})`);
    }
    return h.toLowerCase();
  });
}

export function parseConfig(text: string, path: string): ShortConfig {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) {
    throw new ConfigError(path, `not valid JSON (${(e as Error).message})`);
  }
  if (!isRecord(raw)) throw new ConfigError(path, 'must hold a JSON object');
  refuseUnknown(path, 'top-level', raw, ['seat', 'peer', 'localHostnames']);
  const seat = raw.seat === undefined ? DEFAULT_CONFIG.seat : parseSeatId(path, 'seat', raw.seat);
  let peer: PeerConfig | null = null;
  if (raw.peer !== undefined && raw.peer !== null) {
    if (!isRecord(raw.peer)) throw new ConfigError(path, 'peer must be an object { "seat", "stateDir" } or null');
    refuseUnknown(path, 'peer', raw.peer, ['seat', 'stateDir']);
    const peerSeat = parseSeatId(path, 'peer.seat', raw.peer.seat);
    if (peerSeat === seat) throw new ConfigError(path, `peer.seat must differ from seat ("${seat}")`);
    if (typeof raw.peer.stateDir !== 'string' || !raw.peer.stateDir.trim()) {
      throw new ConfigError(path, 'peer.stateDir must be a non-empty directory path');
    }
    peer = { seat: peerSeat, stateDir: raw.peer.stateDir };
  }
  const localHostnames = raw.localHostnames === undefined
    ? [] : parseHostnames(path, 'localHostnames', raw.localHostnames);
  return { seat, peer, localHostnames };
}

const cache = new Map<string, ShortConfig>();

/** Read the file at `path`, or the defaults when it does not exist. Parsed
 * once per path for the life of the process. */
export function loadConfig(path: string): ShortConfig {
  const hit = cache.get(path);
  if (hit) return hit;
  const parsed = existsSync(path) ? parseConfig(readFileSync(path, 'utf8'), path) : { ...DEFAULT_CONFIG, localHostnames: [] };
  cache.set(path, parsed);
  return parsed;
}
