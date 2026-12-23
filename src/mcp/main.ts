#!/usr/bin/env node
// short MCP server — stdio transport: a thin binary registered in each AI
// tool's MCP config, proxying to the localhost core. No rule lives here; every
// guard is enforced by the core. Tools surface as mcp__short__resolve etc. in
// Claude Code.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { core, recordResolvedUsage } from '../client/core-client.js';

const server = new McpServer({ name: 'short', version: '1.0.0' });

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 1) }] });

server.tool(
  'resolve',
  'Resolve a shorthand code or a whole message of shorthand to its expansion. Directives return their behavioral semantics; terms return their definition. 1-char premium codes resolve only as standalone messages (alone-position rule).',
  { text: z.string().describe('A single code (e.g. "r&a") or a whole message to expand') },
  async ({ text }) => {
    const isSingle = !/\s/.test(text.trim());
    if (isSingle) {
      const result = await core.resolve(text) as { found: boolean };
      // usage counts only actual resolutions, never unresolved input
      if (result.found) void core.recordUsage(text.trim(), 'mcp').catch(() => {});
      return json(result);
    }
    const result = await core.resolveText(text) as { text: string; resolved: { token: string }[] };
    void recordResolvedUsage(result.resolved, 'mcp');
    return json(result);
  },
);

server.tool(
  'get_entry',
  'Full registry entry for a code: typology, tier/layer/status, family, aliases, usage counts, change history.',
  { code: z.string() },
  async ({ code }) => json(await core.getEntry(code)),
);

server.tool(
  'search_meaning',
  'Ranked search for codes by meaning (alias exact match, then full-text, then substring).',
  { text: z.string().describe('The meaning to find a code for') },
  async ({ text }) => json(await core.search(text)),
);

server.tool(
  'record_usage',
  'Record one use of a code (feeds frequency data for the optimiser).',
  { code: z.string(), source_tool: z.string().optional() },
  async ({ code, source_tool }) => json(await core.recordUsage(code, source_tool ?? 'mcp')),
);

server.tool(
  'list_conflicts',
  'Assignment-time collision check: everything that makes a candidate code unassignable (existing entries, aliases, benchmark class-X, protocol tokens).',
  { code: z.string() },
  async ({ code }) => json(await core.listConflicts(code)),
);

server.tool(
  'get_family',
  'A compositional family by root code: grammar note plus member entries.',
  { root: z.string() },
  async ({ root }) => json(await core.getFamily(root)),
);

// ── Lifecycle tools ──────────────────────────────────────────────────────────
// Guarded twins of the CLI commands, over the same single core contract. Each
// carries its own consequence in the description so a calling model cannot
// treat retire and delete as interchangeable. Status changes and deletion
// require exact code confirmation; an ordinary edit needs no confirmation.

const CONFIRM = z.string().describe('The code repeated EXACTLY, confirming this specific entry. A mismatch makes no change.');
const REASON = z.string().optional().describe('Optional note about the change. Omit it or leave it blank when none is needed.');

const lifecycle = (code: string, action: string, extra: Record<string, unknown> = {}) =>
  core.lifecycle(code, { action, approved_by: 'owner (mcp)', ...extra });

server.tool(
  'create_entry',
  'Add a NEW active code to the registry — the MCP twin of `short add`. Refused, with nothing written, when the code '
  + 'is not free (existing entry, alias, benchmark class X, protocol token), breaks the code grammar (lowercase, '
  + 'no slashes, max 24 chars), or when an unrelated active code already owns the same words (reuse that code). A term '
  + 'needs a definition; a directive needs semantics (its behavioural obligation). Only add a code the owner asked '
  + 'for. The result includes `advisory`: possible misspellings and near codes or meanings, advice only.',
  {
    code: z.string().describe('The new code, e.g. "prv"'),
    expansion: z.string().describe('What the code means, in the owner\'s words'),
    type: z.enum(['expansion', 'term', 'directive']).optional().describe('Default expansion'),
    definition: z.string().optional().describe('Required for a term'),
    semantics: z.string().optional().describe('Required for a directive'),
    family_root: z.string().optional().describe('Root code of an existing family, for deliberate positional variants'),
    reason: REASON,
  },
  async ({ code, expansion, type, definition, semantics, family_root: familyRoot, reason }) => json(await core.addEntry({
    code, expansion, type: type ?? 'expansion', definition, semantics, familyRoot,
    reason: reason ?? '', approved_by: 'owner (mcp create_entry)',
  })),
);

server.tool(
  'edit_entry',
  "Change an existing entry's wording — expansion, definition, or semantics. Does NOT change status: use retire_entry/restore_entry for that. Supply at least one field, and a value that actually differs from the current one.",
  {
    code: z.string(),
    expansion: z.string().optional(),
    definition: z.string().optional(),
    semantics: z.string().optional(),
    reason: REASON,
    confirm: z.string().optional().describe('Legacy compatibility field; ignored for ordinary edits.'),
    expected_version: z.number().int().describe(
      'REQUIRED. The `version` from the get_entry response this edit was written against. Do NOT fetch a fresh '
      + 'version just to satisfy this field — that would silently overwrite any change made since you read the '
      + 'entry. If you do not have a version, call get_entry first, decide the new wording from THAT content, '
      + 'and pass ITS version. The edit is refused if the entry has moved on.',
    ),
  },
  async ({ code, expansion, definition, semantics, reason, confirm, expected_version: expectedVersion }) => {
    const patch: Record<string, string> = {};
    if (expansion !== undefined) patch.expansion = expansion;
    if (definition !== undefined) patch.definition = definition;
    if (semantics !== undefined) patch.semantics = semantics;
    return json(await lifecycle(code, 'edit', { patch, reason, confirm, expected_version: expectedVersion }));
  },
);

server.tool(
  'retire_entry',
  'Retire an active entry. REVERSIBLE. The code stops resolving, its full history is kept, and it remains blocked from reassignment so nobody can take the code. Use this — not delete_entry — when a code is simply no longer in use.',
  { code: z.string(), reason: REASON, confirm: CONFIRM },
  async ({ code, reason, confirm }) => json(await lifecycle(code, 'retire', { reason, confirm })),
);

server.tool(
  'restore_entry',
  'Return a retired entry to active. It resolves again as before. Fails if the entry is not retired; if its current benchmark class is X (poisoned/ambiguous — such a code cannot be minted, so it cannot be reactivated either); or if restoring it would exceed the 15-slot premium (1-char standalone) cap. get_entry reports which actions are actually available for an entry, so check there rather than guessing.',
  { code: z.string(), reason: REASON, confirm: CONFIRM },
  async ({ code, reason, confirm }) => json(await lifecycle(code, 'restore', { reason, confirm })),
);

server.tool(
  'delete_entry',
  'PERMANENTLY delete an entry. IRREVERSIBLE and NOT the same as retiring. Removes the entry, its aliases, its usage counts, and its change history; only a content-free record of code/actor/reason/timestamp is kept. The code may then become free to reassign. Prefer retire_entry unless the owner explicitly asked for permanent deletion.',
  { code: z.string(), reason: REASON, confirm: CONFIRM },
  async ({ code, reason, confirm }) => json(await lifecycle(code, 'delete', { reason, confirm })),
);

server.tool(
  'list_deletion_event',
  'The hard-delete accountability log: which codes were permanently deleted, by whom, why, and when. Deliberately holds no deleted content.',
  { limit: z.number().optional() },
  async ({ limit }) => json(await core.deletionLog(limit)),
);

server.tool(
  'sync',
  "Pull the configured peer seat's registry changes into this one (a peer is optional; with none configured this reports so and changes nothing). Neither seat is master: every change carries the seat it was made on, so nothing is replayed back where it came from and a second run replays nothing. A code changed on both seats is never auto-resolved — it becomes a candidate for the owner to decide.",
  { peerDir: z.string().optional() },
  async ({ peerDir }) => json(await core.syncPeer(peerDir)),
);

const transport = new StdioServerTransport();
await server.connect(transport);
