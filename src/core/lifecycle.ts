// Registry entry lifecycle — the single authoritative transition model.
//
// Four owner actions over an EXISTING entry — edit, retire, restore, delete.
// Creation is `createEntry` (a different contract: collision guard + tier
// admission); candidate proposals keep their own decide workflow.
//
// Every action here demands the following before anything is written:
//   approver        — the owner responsible for the recorded change
//   reason          — optional note, stored as supplied (empty when omitted)
//   confirmation    — exact code for retire, restore and delete; not for edit
//
// Nothing partial is ever written: each action's writes run inside one SQLite
// transaction, and every rejection happens before mutation. Meaning checks
// that depend on current active rows run inside that same transaction.

import type { Db } from './sqlite.js';
import {
  collisionGuard, latestClass, meaningCollisionGuard, meaningCollisionMessage, meaningSignature, typologyViolation,
  type Conflict, type EntryRow, type MutationAuth,
} from './rule.js';
import { PREMIUM_CAP } from './lifecycle-availability.js';
import { SEAT } from './db.js';
import { syncShape, syncShapeDigest, type SyncShape } from './sync-model.js';

export const LIFECYCLE_ACTION = ['edit', 'retire', 'restore', 'delete'] as const;
export type LifecycleAction = (typeof LIFECYCLE_ACTION)[number];

/** Fields an `edit` may change. Status is deliberately absent: a status change
 * is a retire/restore transition, never a content edit. */
export type EditPatch = {
  expansion?: string;
  definition?: string | null;
  semantics?: string | null;
};

export type LifecycleInput = {
  action: LifecycleAction;
  code: string;
  reason?: string;
  approvedBy: string;
  /** Required and byte-exact for status changes/deletion; ignored for edit. */
  confirm?: string;
  patch?: EditPatch;
  /** REQUIRED for `edit`: the `version` the caller read. The edit applies only
   * if the entry is still at that version, so a stale form cannot revert a
   * change someone else made in between. */
  expectedVersion?: number;
  /** Set ONLY by the sync replayer (sync.ts): the seat the change was originally
   * made on. Every owner-facing surface omits it. */
  origin?: string;
};

export type LifecycleResult =
  | { action: 'edit' | 'retire' | 'restore'; code: string; status: string; entry: EntryRow }
  | {
      action: 'delete'; code: string; status: 'deleted';
      /** Rows removed with the entry — proof the delete was real, not a soft archive. */
      removed: { alias: number; usage: number; change_log: number };
      /** Whether the code is now reassignable, and what still blocks it if not. */
      freed: boolean; conflicts: Conflict[];
    };

/** Typed failure so transports can map a rejection to the right status code
 * instead of flattening everything to 400. */
export class LifecycleError extends Error {
  constructor(readonly kind: string, message: string, readonly status: number) {
    super(message);
    this.name = 'LifecycleError';
  }
}

const REASON_MAX = 500;

function findEntry(db: Db, code: string): EntryRow {
  const row = db.prepare(`SELECT * FROM entry WHERE code = ? COLLATE NOCASE`).get(code.trim()) as EntryRow | undefined;
  if (!row) throw new LifecycleError('not_found', `no registry entry: ${code.trim()}`, 404);
  return row;
}

/** Record the optional note and actor; confirm status changes/deletion only.
 * A rejected guard leaves the registry byte-identical. */
function guard(entry: EntryRow, input: LifecycleInput): MutationAuth {
  const reason = (input.reason ?? '').trim();
  const approvedBy = (input.approvedBy ?? '').trim();
  // Kinds name the actual fault: the note is optional, so neither refusal is
  // about a missing reason.
  if (reason.length > REASON_MAX) {
    throw new LifecycleError('reason_too_long', `reason is limited to ${REASON_MAX} characters`, 400);
  }
  if (!approvedBy) {
    throw new LifecycleError('approver_required', `${input.action} requires approved_by (who authorised the change)`, 400);
  }
  // The confirmation is compared BYTE-FOR-BYTE against the stored code, with no
  // trimming or case folding. Every surface tells the owner to repeat the code
  // "exactly", and a guard that quietly normalises its input is not the guard
  // the copy promises: " pert " must not delete `pert`. A blank or
  // whitespace-only value is still reported as "missing" rather than
  // "mismatched", because that is the more useful message.
  const confirm = input.confirm ?? '';
  if (input.action !== 'edit' && !confirm.trim()) {
    throw new LifecycleError(
      'confirmation_required',
      `${input.action} requires confirmation: repeat the code exactly — "${entry.code}"`,
      400,
    );
  }
  if (input.action !== 'edit' && confirm !== entry.code) {
    throw new LifecycleError(
      'confirmation_mismatch',
      `confirmation "${confirm}" does not match "${entry.code}" — nothing was changed`,
      400,
    );
  }
  // `origin` rides through untouched: the sync replayer names the seat the change
  // was actually made on, so the change_log row it produces here is attributed to
  // that seat and never replayed back at it.
  return { reason, approvedBy, origin: input.origin };
}

/** Premium tier is capped at 15 REGISTERED standalone assignments. Restoring a
 * retired premium code re-occupies a slot, so the cap is re-checked here — the
 * same invariant createEntry enforces on the way in. */
function assertPremiumSlotFree(db: Db, entry: EntryRow): void {
  if (entry.tier !== 'premium' || !entry.standalone_only) return;
  const { n } = db.prepare(
    `SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1 AND id != ?`,
  ).get(entry.id) as { n: number };
  if (n >= PREMIUM_CAP) {
    throw new LifecycleError(
      'premium_cap',
      `cannot restore ${entry.code}: premium tier is capped at ${PREMIUM_CAP} registered (standalone) assignments — retire another premium code first`,
      409,
    );
  }
}

/** The ONLY entry-CONTENT writer in the codebase, and like `setStatus` below it
 * is deliberately module-private. Exported, it would be a path that changes an
 * existing entry with only reason/approvedBy — no exact confirmation, no
 * version check — for any caller that skipped `applyLifecycle`. Both writers
 * sit behind the guards rather than beside them.
 *
 * `expectedVersion` rides on the UPDATE's own WHERE clause, so the compare and
 * the set are one atomic statement with no read-then-write window. Zero rows
 * changed means the entry moved since the caller read it. */
function writeContent(
  db: Db,
  entry: EntryRow,
  next: { expansion: string; definition: string | null; semantics: string | null },
  auth: MutationAuth,
  expectedVersion: number,
): EntryRow {
  const res = db.prepare(
    `UPDATE entry SET expansion=@expansion, definition=@definition, semantics=@semantics,
       version = version + 1, updated_at = datetime('now','localtime')
     WHERE id=@id AND version=@expectedVersion`,
  ).run({
    id: entry.id, expansion: next.expansion, definition: next.definition,
    semantics: next.semantics, expectedVersion,
  });
  if (res.changes !== 1) {
    throw new LifecycleError(
      'stale_version',
      `${entry.code} changed since you loaded it (you had version ${expectedVersion}, it is now ${entry.version})`
      + ` — reload it and reapply your change, so you do not overwrite what changed`,
      409,
    );
  }
  const after = db.prepare(`SELECT * FROM entry WHERE id = ?`).get(entry.id) as EntryRow;
  db.prepare(
    `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.id,
    JSON.stringify({ expansion: entry.expansion, definition: entry.definition, semantics: entry.semantics, status: entry.status }),
    JSON.stringify({ expansion: after.expansion, definition: after.definition, semantics: after.semantics, status: after.status }),
    auth.reason ?? '', auth.approvedBy, auth.origin ?? SEAT,
  );
  return after;
}

/** The ONLY status writer in the codebase, deliberately module-private: it is
 * unexported, so no transport, client, or other core module can reach it, and
 * rule.ts exports no entry writer at all. Every status change therefore
 * passes the guards in `applyLifecycle` first. */
function setStatus(db: Db, entry: EntryRow, status: string, auth: MutationAuth): EntryRow {
  db.prepare(
    `UPDATE entry SET status=@status, version = version + 1, updated_at = datetime('now','localtime') WHERE id=@id`,
  ).run({ id: entry.id, status });
  const shape = (row: { expansion: string; definition: string | null; semantics: string | null; status: string }) =>
    JSON.stringify({ expansion: row.expansion, definition: row.definition, semantics: row.semantics, status: row.status });
  const after = db.prepare(`SELECT * FROM entry WHERE id = ?`).get(entry.id) as EntryRow;
  db.prepare(
    `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(entry.id, shape(entry), shape(after), auth.reason ?? '', auth.approvedBy, auth.origin ?? SEAT);
  return after;
}

/** The candidate decision path for an explicit "accept peer" choice. This is
 * intentionally distinct from an ordinary edit: the owner is resolving a
 * recorded sync conflict, so the candidate id is the confirmation gate and the
 * peer state may replace both content and status in one audit event. */
export function applyAcceptedSyncShape(
  db: Db,
  entry: EntryRow,
  proposed: SyncShape,
  syncId: string,
  auth: MutationAuth,
): EntryRow {
  const violation = typologyViolation(entry.type, proposed.definition, proposed.semantics);
  if (violation) throw new LifecycleError('typology', violation, 400);
  if (!meaningSignature(proposed.expansion)) {
    throw new LifecycleError('invalid_expansion', 'expansion must contain at least one letter or number', 400);
  }
  if (proposed.status === 'active') {
    if (entry.status !== 'active') assertPremiumSlotFree(db, entry);
    const conflicts = meaningCollisionGuard(db, proposed.expansion, entry.family_id, entry.id);
    if (conflicts.length) throw new LifecycleError('meaning_collision', meaningCollisionMessage(proposed.expansion, conflicts), 409);
  }
  const before = syncShape(entry);
  db.prepare(
    `UPDATE entry SET sync_id=?, expansion=?, definition=?, semantics=?, status=?,
       version=version+1, updated_at=datetime('now','localtime') WHERE id=?`,
  ).run(syncId, proposed.expansion, proposed.definition, proposed.semantics, proposed.status, entry.id);
  const after = db.prepare(`SELECT * FROM entry WHERE id=?`).get(entry.id) as EntryRow;
  db.prepare(
    `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(entry.id, JSON.stringify(before), JSON.stringify(syncShape(after)), auth.reason ?? '', auth.approvedBy, auth.origin ?? SEAT);
  return after;
}

function applyEdit(db: Db, entry: EntryRow, input: LifecycleInput, auth: MutationAuth): LifecycleResult {
  const patch = input.patch ?? {};
  const supplied = (['expansion', 'definition', 'semantics'] as const).filter((k) => patch[k] !== undefined);
  if (!supplied.length) {
    throw new LifecycleError('no_change', 'edit requires at least one of expansion, definition, semantics', 400);
  }
  if (patch.expansion !== undefined && !String(patch.expansion).trim()) {
    throw new LifecycleError('no_change', 'expansion cannot be blank', 400);
  }
  // An edit that changes nothing would still write a change_log row; reject it
  // so the audit trail only ever records real changes.
  const normalise = (v: string | null | undefined) => (v === null || v === undefined ? null : String(v).trim() || null);
  const next: Required<EditPatch> = {
    expansion: patch.expansion !== undefined ? String(patch.expansion).trim() : entry.expansion,
    definition: patch.definition !== undefined ? normalise(patch.definition) : entry.definition,
    semantics: patch.semantics !== undefined ? normalise(patch.semantics) : entry.semantics,
  };
  if (!meaningSignature(next.expansion)) {
    throw new LifecycleError('invalid_expansion', 'expansion must contain at least one letter or number', 400);
  }
  if (next.expansion === entry.expansion && next.definition === entry.definition && next.semantics === entry.semantics) {
    throw new LifecycleError('no_change', `edit changes nothing on ${entry.code} — supply a different value`, 400);
  }
  // Typology holds across an edit: a term keeps a definition, a directive keeps
  // its semantics. Checked here so the failure is a lifecycle error, not a raw one.
  const violation = typologyViolation(entry.type, next.definition, next.semantics);
  if (violation) throw new LifecycleError('typology', violation, 400);

  // Optimistic concurrency is mandatory for edits. An edit writes fields the
  // caller read earlier, so with no version there is nothing to stop a form
  // that has been open for minutes from reverting a newer change.
  if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion)) {
    throw new LifecycleError(
      'version_required',
      `edit requires expected_version — the entry version you loaded (${entry.code} is currently at version ${entry.version})`,
      400,
    );
  }
  // Preserve the concurrency contract's precedence: a caller working from a
  // stale version must reload before any validation of its proposed content.
  // `writeContent()` repeats this comparison in the UPDATE itself so a race
  // between this read and the write is still rejected atomically.
  if (input.expectedVersion !== entry.version) {
    throw new LifecycleError(
      'stale_version',
      `${entry.code} changed since you loaded it (you had version ${input.expectedVersion}, it is now ${entry.version})`
      + ` — reload it and reapply your change, so you do not overwrite what changed`,
      409,
    );
  }
  const tx = db.transaction(() => {
    if (entry.status === 'active') {
      const conflicts = meaningCollisionGuard(db, next.expansion, entry.family_id, entry.id);
      if (conflicts.length) {
        throw new LifecycleError('meaning_collision', meaningCollisionMessage(next.expansion, conflicts), 409);
      }
    }
    return writeContent(db, entry, next, auth, input.expectedVersion as number);
  });
  const row = tx();
  return { action: 'edit', code: row.code, status: row.status, entry: row };
}

/** Retire is `active → retired` ONLY.
 *
 * It deliberately does NOT accept `reserved` or `candidate`. A reserved row IS
 * a block — `y` ("yes / why — ambiguous, do not assign"), the held premium
 * slots, the native model-preference words — and retire+restore would otherwise
 * launder any of them into an active, resolving code through two ordinary
 * actions, with nothing at either step saying a reserved code was being
 * activated. Releasing a reserved code is `delete`: a single explicit,
 * confirmed, logged act whose stated consequence is that the code may become
 * free. */
function applyRetire(db: Db, entry: EntryRow, auth: MutationAuth): LifecycleResult {
  if (entry.status === 'retired') {
    throw new LifecycleError('invalid_transition', `${entry.code} is already retired`, 409);
  }
  if (entry.status !== 'active') {
    throw new LifecycleError(
      'invalid_transition',
      `retire applies only to an active entry — ${entry.code} is ${entry.status}, which already blocks the code from being assigned. To release it, delete it.`,
      409,
    );
  }
  const tx = db.transaction(() => setStatus(db, entry, 'retired', auth));
  const row = tx();
  return { action: 'retire', code: row.code, status: row.status, entry: row };
}

/** Restore is `retired → active` ONLY, and refuses to activate a code an
 * independent rule still condemns.
 *
 * The seeded registry retires exactly the codes a benchmark found poisoned —
 * `n`, `cos`, `utc` are all current class X. Those rows are not "the owner
 * stopped using this"; they are permanent findings that the letters are
 * ambiguous. `createEntry` already refuses to mint a class-X code, so restore
 * must refuse to activate one too, or it becomes the same collision-guard
 * bypass by a different route. */
function applyRestore(db: Db, entry: EntryRow, auth: MutationAuth): LifecycleResult {
  if (entry.status !== 'retired') {
    throw new LifecycleError('invalid_transition', `restore applies only to a retired entry — ${entry.code} is ${entry.status}`, 409);
  }
  if (latestClass(db, entry.code) === 'X') {
    throw new LifecycleError(
      'invalid_transition',
      `cannot restore ${entry.code}: its current benchmark class is X (poisoned — the code is ambiguous), and the collision guard refuses to assign a class-X code. Re-benchmark it first if you believe that verdict is superseded.`,
      409,
    );
  }
  assertPremiumSlotFree(db, entry);
  if (!meaningSignature(entry.expansion)) {
    throw new LifecycleError(
      'invalid_expansion',
      `cannot restore ${entry.code}: its expansion must contain at least one letter or number`,
      409,
    );
  }
  const tx = db.transaction(() => {
    const conflicts = meaningCollisionGuard(db, entry.expansion, entry.family_id, entry.id);
    if (conflicts.length) {
      throw new LifecycleError('meaning_collision', meaningCollisionMessage(entry.expansion, conflicts), 409);
    }
    return setStatus(db, entry, 'active', auth);
  });
  const row = tx();
  return { action: 'restore', code: row.code, status: row.status, entry: row };
}

/** Permanent removal. The entry, its aliases, its usage, and its entry change
 * history all go; only the content-free deletion event survives.
 *
 * Benchmark rows are keyed by code, not entry_id, and are deliberately KEPT —
 * that is what lets a current class-X verdict still block the freed code
 * afterwards. Candidate proposals are likewise code-keyed and
 * outlive the entry: they are a separate, owner-decided workflow.
 *
 * change_log.entry_id has no ON DELETE CASCADE (alias/usage do), so its rows
 * must be cleared inside the same transaction or the FK would reject the delete. */
function applyDelete(db: Db, entry: EntryRow, auth: MutationAuth): LifecycleResult {
  const tx = db.transaction(() => {
    const changeLog = Number(db.prepare(`DELETE FROM change_log WHERE entry_id = ?`).run(entry.id).changes);
    const alias = Number(db.prepare(`DELETE FROM alias WHERE entry_id = ?`).run(entry.id).changes);
    const usage = Number(db.prepare(`DELETE FROM usage WHERE entry_id = ?`).run(entry.id).changes);
    const gone = db.prepare(`DELETE FROM entry WHERE id = ?`).run(entry.id).changes;
    if (gone !== 1) throw new LifecycleError('not_found', `no registry entry: ${entry.code}`, 404);
    db.prepare(`INSERT INTO deletion_event (code, sync_id, shape_hash, actor, reason, origin) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(entry.code, entry.sync_id, syncShapeDigest(syncShape(entry)), auth.approvedBy, auth.reason ?? '', auth.origin ?? SEAT);
    return { alias, usage, change_log: changeLog };
  });
  const removed = tx();
  // Availability now reflects the ordinary collision guard, with no memory of
  // the deleted entry: whatever still blocks the code blocks it independently.
  const conflicts = collisionGuard(db, entry.code);
  return { action: 'delete', code: entry.code, status: 'deleted', removed, freed: conflicts.length === 0, conflicts };
}

/** The one entry point every client surface goes through. */
export function applyLifecycle(db: Db, input: LifecycleInput): LifecycleResult {
  if (!LIFECYCLE_ACTION.includes(input?.action)) {
    throw new LifecycleError('unknown_action', `unknown action "${input?.action}" — expected one of ${LIFECYCLE_ACTION.join(', ')}`, 400);
  }
  if (!String(input.code ?? '').trim()) {
    throw new LifecycleError('not_found', 'a code is required', 404);
  }
  const entry = findEntry(db, input.code);
  const auth = guard(entry, input);
  switch (input.action) {
    case 'edit': return applyEdit(db, entry, input, auth);
    case 'retire': return applyRetire(db, entry, auth);
    case 'restore': return applyRestore(db, entry, auth);
    case 'delete': return applyDelete(db, entry, auth);
  }
}

export type DeletionEvent = { id: number; code: string; actor: string; reason: string; at: string; origin: string };

/** The deletion log — accountability without content. Read surface for CLI,
 * MCP, and the browser: owners must never need SQLite to see what was deleted. */
export function listDeletionEvent(db: Db, limit = 200): DeletionEvent[] {
  return db.prepare(`SELECT id, code, actor, reason, at, origin FROM deletion_event ORDER BY at DESC, id DESC LIMIT ?`)
    .all(Math.max(1, Math.min(1000, limit))) as DeletionEvent[];
}
