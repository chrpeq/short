// Which lifecycle actions an entry may be offered, given its current state.
//
// Deliberately dependency-free so BOTH the core and the browser UI import this
// one module: the UI decides which buttons to render from it, and the core's
// regression suite asserts that anything it excludes is also rejected by
// `applyLifecycle`. A UI that computed availability independently would drift
// from the guards, and the first symptom would be an owner clicking a control
// that cannot succeed.
//
// The rule must therefore consider EVERY input the core's guards consider —
// status, benchmark class, premium capacity, and active meaning ownership. A
// guard the rule cannot see is a dead-end control waiting to happen.

export type LifecycleAction = 'edit' | 'retire' | 'restore' | 'delete';

/** Registered standalone premium (1-char) assignments allowed at once. */
export const PREMIUM_CAP = 15;

export type EntryState = {
  /** active | retired | reserved | candidate */
  status: string;
  /** Current benchmark class; 'X' means poisoned (ambiguous). */
  class?: string | null;
  tier?: string;
  /** True/1 when the entry occupies a registered premium slot. */
  standaloneOnly?: boolean | number;
  /** True when an unrelated active entry already owns this lexical meaning. */
  meaningBlocked?: boolean;
  /** False only for legacy/internally-created text with no letter or number. */
  meaningValid?: boolean;
};

export type Capacity = {
  /** Active entries with tier=premium and standalone_only=1, i.e. slots in use.
   * `undefined` means "not known here" — the action is then offered and the
   * core remains the authority, rather than hiding a restore that would work. */
  premiumStandaloneActive?: number;
};

/** Does restoring this entry need a premium slot that is not free? */
export function premiumSlotBlocked(entry: EntryState, capacity: Capacity = {}): boolean {
  const needsSlot = entry.tier === 'premium' && Boolean(entry.standaloneOnly);
  if (!needsSlot || capacity.premiumStandaloneActive === undefined) return false;
  // A retired entry does not occupy a slot, so the live count is the comparison.
  return capacity.premiumStandaloneActive >= PREMIUM_CAP;
}

export function availableActions(entry: EntryState, capacity: Capacity = {}): LifecycleAction[] {
  const actions: LifecycleAction[] = ['edit'];
  // Retire is active-only: a reserved/candidate row already blocks the code,
  // so offering it would be a two-step path to activating a held code.
  if (entry.status === 'active') actions.push('retire');
  // Restore is retired-only, never for a class-X code (the collision guard
  // refuses to assign one), never when the premium tier is full, and never
  // when an unrelated active entry owns the same meaning — in each case the
  // core would deterministically refuse.
  if (entry.status === 'retired' && entry.class !== 'X'
    && !premiumSlotBlocked(entry, capacity) && entry.meaningValid !== false && !entry.meaningBlocked) {
    actions.push('restore');
  }
  // Delete applies in every state — it is how a held, poisoned, or
  // cap-blocked code is released, as one explicit, confirmed, logged act.
  actions.push('delete');
  return actions;
}

/** Why the ordinary retire/restore control is absent, for the panel's
 * explanatory note. Returns null when it is available. */
export function unavailableKind(
  entry: EntryState, capacity: Capacity = {},
): 'blocked-status' | 'class-x' | 'premium-cap' | 'invalid-meaning' | 'meaning-collision' | null {
  if (entry.status === 'retired' && entry.class === 'X') return 'class-x';
  if (entry.status === 'retired' && premiumSlotBlocked(entry, capacity)) return 'premium-cap';
  if (entry.status === 'retired' && entry.meaningValid === false) return 'invalid-meaning';
  if (entry.status === 'retired' && entry.meaningBlocked) return 'meaning-collision';
  if (entry.status !== 'active' && entry.status !== 'retired') return 'blocked-status';
  return null;
}
