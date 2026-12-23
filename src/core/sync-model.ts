import { createHash } from 'node:crypto';

export type SyncShape = {
  expansion: string;
  definition: string | null;
  semantics: string | null;
  status: string;
};

export type SyncConflictPayload = {
  version: 1;
  peer: string;
  operation: 'create' | 'update' | 'delete';
  code: string;
  syncId: string | null;
  expected: SyncShape | null;
  proposed: SyncShape | null;
  expectedDigest?: string | null;
  attributes?: {
    type: 'expansion' | 'term' | 'directive';
    tier: string;
    layer: string;
    scope: string;
    standaloneOnly: boolean;
  } | null;
};

export const syncShape = (row: {
  expansion: string; definition: string | null; semantics: string | null; status: string;
}): SyncShape => ({
  expansion: row.expansion,
  definition: row.definition,
  semantics: row.semantics,
  status: row.status,
});

export const sameSyncShape = (a: SyncShape, b: SyncShape): boolean =>
  a.expansion === b.expansion
  && (a.definition ?? null) === (b.definition ?? null)
  && (a.semantics ?? null) === (b.semantics ?? null)
  && a.status === b.status;

/** Content-free equality token for delete replay. Canonical field order is part
 * of the replication contract; the digest never preserves deleted content. */
export const syncShapeDigest = (shape: SyncShape): string =>
  createHash('sha256').update(JSON.stringify([
    shape.expansion, shape.definition ?? null, shape.semantics ?? null, shape.status,
  ])).digest('hex');

/** Two installs seeded from the same data derive the same identity for each
 * seeded code independently (and older databases are migrated to it).
 * New entries use random UUIDs and therefore cannot be mistaken for a recreated
 * legacy code. */
export const legacySyncId = (code: string): string =>
  `legacy-${createHash('sha256').update(`short-seed-260911\0${code}`).digest('hex')}`;
