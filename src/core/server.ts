// short core service — localhost-only HTTP server over the six-op API.
// Clients (CLI, MCP, browser UI) are thin; every rule lives in rule.ts/api.ts.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { LifecycleError, type LifecycleAction } from './lifecycle.js';
import * as api from './api.js';
import { generateView } from './view.js';
import {
  EXPORT_FORMAT, INVALID_FORMAT_MESSAGE, INVALID_PORTABLE_MESSAGE,
  generateExport, parseExportFormat, parseExportPortable,
} from './export.js';
import { runCorpus } from './corpus.js';
import { runBenchmark } from './benchmark.js';
import { BenchmarkError, resolveProbeSource } from './probe.js';
import { runOptimiser } from './optimiser.js';
import { backupLiveDatabase } from './backup.js';
import { syncFromPeer } from './sync.js';

export const PORT = Number(process.env.SHORT_PORT ?? 4780);
// Loopback only, by design: the registry has no accounts, so the network
// boundary is the access boundary.
const HOST = '127.0.0.1';

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIST = join(here, '..', '..', 'ui', 'dist');

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body, null, 1);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(json);
}

/** Bodies are small JSON documents (an entry, a decision, a message to resolve);
 * 1 MiB is far above any of them and bounds what one request can make the
 * service hold in memory. */
const MAX_BODY_BYTES = 1 << 20;

/** A request body the service will not act on: oversized, or not JSON. Carries
 * the status and the named kind the client receives. */
class RequestBodyError extends Error {
  constructor(readonly status: number, readonly kind: 'body_too_large' | 'invalid_json', message: string) {
    super(message);
    this.name = 'RequestBodyError';
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new RequestBodyError(413, 'body_too_large', `request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) {
    throw new RequestBodyError(400, 'invalid_json', `request body is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RequestBodyError(400, 'invalid_json', 'request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

const ENTRY_TYPE = ['expansion', 'term', 'directive'] as const;
const DECISION = ['ratified', 'rejected'] as const;

export function startServer(): ReturnType<typeof createServer> {
  const db = openDb();
  // Advice is computed AFTER a write has committed, so it must never turn a
  // saved create or edit into a reported failure (a retry would then hit
  // "not free"). On any error the response carries advisory: null.
  const adviseSafely = (entry: Parameters<typeof api.authoringAdvisory>[1]) => {
    try { return api.authoringAdvisory(db, entry); } catch { return null; }
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
      const path = url.pathname;
      const method = req.method ?? 'GET';
      const q = (name: string) => url.searchParams.get(name) ?? '';

      // This single-owner, loopback-only app is directly editable from its UI.
      // Entry writes still pass the core guards below (actor recorded, notes
      // optional, exact-code confirmation for status changes and deletion,
      // version check for edits); there is no write token.

      // ── six-op API ────────────────────────────────────────────────────────
      if (path === '/api/resolve' && method === 'GET') return send(res, 200, api.resolve(db, q('code')));
      if (path === '/api/resolve' && method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, api.resolveText(db, String(b.text ?? '')));
      }
      if (path.startsWith('/api/entry/') && method === 'GET') {
        const row = api.getEntry(db, decodeURIComponent(path.slice('/api/entry/'.length)));
        return row ? send(res, 200, row) : send(res, 404, { error: 'not_found' });
      }
      if (path === '/api/search' && method === 'GET') return send(res, 200, api.searchMeaning(db, q('q')));
      if (path === '/api/usage' && method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, api.recordUsage(db, String(b.code ?? ''), String(b.source_tool ?? 'api')));
      }
      if (path === '/api/conflict' && method === 'GET') return send(res, 200, api.listConflicts(db, q('code')));
      if (path.startsWith('/api/family/') && method === 'GET') {
        const fam = api.getFamily(db, decodeURIComponent(path.slice('/api/family/'.length)));
        return fam ? send(res, 200, fam) : send(res, 404, { error: 'not_found' });
      }

      // ── registry / candidate / stat ───────────────────────────────────────
      if (path === '/api/registry' && method === 'GET') return send(res, 200, api.listRegistry(db, q('status') || undefined));
      if (path === '/api/entry' && method === 'POST') {
        // Public create mints ACTIVE entries only. Proposals belong in the
        // candidate table (POST /api/candidate/propose); sync identity, tier and
        // layer are set by the core, or by sync replay and seeding, which call
        // the core directly — never by a client.
        const b = await readBody(req) as Record<string, unknown>;
        if (b.status !== undefined && b.status !== 'active') {
          return send(res, 400, { error: `create accepts only active entries (got status "${String(b.status)}") — file a proposal instead: short propose <code> <meaning>` });
        }
        const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
        // Validated here, by name, so a typo never reaches SQLite's CHECK
        // constraint and comes back as raw constraint text.
        const type = str(b.type) ?? 'expansion';
        if (!ENTRY_TYPE.includes(type as (typeof ENTRY_TYPE)[number])) {
          return send(res, 400, { error: `invalid type "${type}" — one of ${ENTRY_TYPE.join(', ')}`, kind: 'invalid_type', valid: ENTRY_TYPE });
        }
        const entry = api.addEntry(db, {
          code: String(b.code ?? ''), expansion: String(b.expansion ?? ''),
          type: type as (typeof ENTRY_TYPE)[number],
          definition: str(b.definition), semantics: str(b.semantics), scope: str(b.scope),
          familyRoot: str(b.familyRoot),
          standaloneOnly: b.standaloneOnly === undefined ? undefined : b.standaloneOnly === true || b.standaloneOnly === 'true',
        }, { reason: str(b.reason) ?? '', approvedBy: str(b.approved_by) ?? '' });
        return send(res, 201, { ...entry, advisory: adviseSafely(entry) });
      }
      if (path === '/api/advisory' && method === 'GET') {
        // For an existing entry, advise as for an edit of it: exclude the entry
        // itself and its own family members, as create and edit responses do.
        const stored = db.prepare(`SELECT id, family_id FROM entry WHERE code = ? COLLATE NOCASE`).get(q('code')) as
          { id: number; family_id: number | null } | undefined;
        return send(res, 200, api.authoringAdvisory(db, {
          code: q('code'), expansion: q('expansion'), definition: q('definition') || null, semantics: q('semantics') || null,
          id: stored?.id, family_id: stored?.family_id ?? null,
        }));
      }
      // Sole mutation path for an existing entry: edit / retire / restore /
      // delete. Each records its actor (approved_by) and an optional note;
      // retire, restore and delete also need the exact code as confirmation,
      // and edit needs the version it was written against. (The former
      // unguarded PATCH /api/entry/:code was removed with this route — a
      // second, looser path would defeat the transition contract.)
      if (/^\/api\/entry\/[^/]+\/lifecycle$/.test(path) && method === 'POST') {
        const b = await readBody(req);
        const code = decodeURIComponent(path.split('/')[3]);
        try {
          const result = api.lifecycle(db, {
            action: b.action as LifecycleAction,
            code,
            reason: String(b.reason ?? ''),
            approvedBy: String(b.approved_by ?? ''),
            confirm: String(b.confirm ?? ''),
            patch: b.patch as Record<string, string> | undefined,
            expectedVersion: typeof b.expected_version === 'number' ? b.expected_version : undefined,
          });
          // Advisory only: the edit is already saved; the notes never block it.
          return send(res, 200, result.action === 'edit'
            ? { ...result, advisory: adviseSafely(result.entry) }
            : result);
        } catch (err) {
          // A rejection may mean the caller's view of what is possible is out
          // of date — another surface (CLI, MCP, a second tab) can change
          // status or premium capacity between a client's read and its write.
          // Return the CURRENT availability with the error so the caller can
          // correct itself immediately instead of holding a control that no
          // longer applies. `null` means the entry no longer exists.
          if (err instanceof LifecycleError) {
            return send(res, err.status, { error: err.message, kind: err.kind, lifecycle: api.lifecycleFor(db, code) });
          }
          throw err;
        }
      }
      if (path === '/api/deletion-event' && method === 'GET') {
        return send(res, 200, api.deletionLog(db, Number(q('limit')) || undefined));
      }
      // Filing a proposal is an explicit act. `guess` keeps its original
      // meaning (a derivation guess the caller chose to file); `propose` is the
      // owner's own proposal. Neither is called by an ordinary lookup.
      if ((path === '/api/candidate/guess' || path === '/api/candidate/propose') && method === 'POST') {
        const b = await readBody(req);
        const source = path.endsWith('/propose') ? 'owner-proposal' : 'derivation-guess';
        return send(res, 200, api.proposeCandidate(db, String(b.code ?? ''), String(b.meaning ?? ''), source));
      }
      if (path === '/api/candidate' && method === 'GET') return send(res, 200, api.listCandidates(db));
      if (/^\/api\/candidate\/\d+\/decide$/.test(path) && method === 'POST') {
        const id = Number(path.split('/')[3]);
        const b = await readBody(req);
        const decision = String(b.decision ?? '');
        if (!DECISION.includes(decision as (typeof DECISION)[number])) {
          return send(res, 400, { error: `invalid decision "${decision}" — one of ${DECISION.join(', ')}`, kind: 'invalid_decision', valid: DECISION });
        }
        return send(res, 200, { decided: true, entry: api.decideCandidate(db, id, decision as (typeof DECISION)[number], String(b.decided_by ?? 'owner')) });
      }
      if (path === '/api/stat' && method === 'GET') return send(res, 200, api.stat(db));
      if (path === '/api/bkup' && method === 'POST') return send(res, 200, backupLiveDatabase(db));
      if (path === '/api/export' && method === 'GET') {
        // Registry download — raw artifact bytes, not JSON. Public loopback read
        // like every other GET. Format and audience are read with
        // searchParams.get and NOT with the q() helper above: q() collapses an
        // absent parameter and a supplied-empty one to the same '', while the
        // grammar defaults only on ABSENT. Collapsing them would turn a
        // malformed `?portable=` into a successful local-full download.
        const format = parseExportFormat(url.searchParams.get('format'));
        if (format === null) {
          return send(res, 400, { error: 'invalid_format', message: INVALID_FORMAT_MESSAGE, valid: EXPORT_FORMAT });
        }
        const wantPortable = parseExportPortable(url.searchParams.get('portable'));
        if (wantPortable === null) {
          return send(res, 400, { error: 'invalid_portable', message: INVALID_PORTABLE_MESSAGE, valid: ['1', 'true', '0', 'false'] });
        }
        const out = generateExport(db, { format, portable: wantPortable });
        res.writeHead(200, {
          'content-type': out.contentType,
          'content-disposition': `attachment; filename="${out.filename}"`,
        });
        return res.end(out.body);
      }
      if (path === '/api/health' && method === 'GET') return send(res, 200, { ok: true, service: 'short', port: PORT });

      // ── background modules (triggered, never automatic) ───────────────────
      // Pull the peer seat's changes. A write route: it replays real mutations,
      // so it uses POST like the other explicit local operations.
      if (path === '/api/sync' && method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, syncFromPeer(db, b.peerDir ? { peerDir: String(b.peerDir) } : {}));
      }
      if (path === '/api/view/generate' && method === 'POST') return send(res, 200, generateView(db));
      if (path === '/api/corpus/run' && method === 'POST') return send(res, 200, await runCorpus(db));
      if (path === '/api/benchmark/run' && method === 'POST') {
        const b = await readBody(req);
        const codes = Array.isArray(b.codes) ? b.codes.map(String) : undefined;
        const limit = typeof b.limit === 'number' && Number.isInteger(b.limit) && b.limit > 0 ? b.limit : undefined;
        const fixtures = typeof b.fixtures === 'string' && b.fixtures ? b.fixtures : undefined;
        try {
          const source = await resolveProbeSource({ fixtures });
          return send(res, 200, await runBenchmark(db, source, { codes, limit }));
        } catch (err) {
          if (err instanceof BenchmarkError) return send(res, 422, { error: err.message, kind: err.kind });
          throw err;
        }
      }
      if (path === '/api/optimiser/run' && method === 'POST') return send(res, 200, runOptimiser(db));

      // ── static UI (built by ui/; presentation-only) ───────────────────────
      if (method === 'GET' && !path.startsWith('/api/')) {
        const rel = path === '/' ? 'index.html' : path.slice(1);
        const file = normalize(join(UI_DIST, rel));
        if (file.startsWith(UI_DIST) && existsSync(file) && statSync(file).isFile()) {
          res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
          return res.end(readFileSync(file));
        }
        if (existsSync(join(UI_DIST, 'index.html'))) {   // SPA fallback
          res.writeHead(200, { 'content-type': 'text/html' });
          return res.end(readFileSync(join(UI_DIST, 'index.html')));
        }
      }

      send(res, 404, { error: 'not_found', path });
    } catch (err) {
      if (err instanceof LifecycleError || err instanceof RequestBodyError) {
        return send(res, err.status, { error: err.message, kind: err.kind });
      }
      send(res, 400, { error: String(err instanceof Error ? err.message : err) });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`short core listening on http://${HOST}:${PORT}`);
  });
  return server;
}

const invokedDirectly = process.argv[1]?.endsWith('server.js') || process.argv[1]?.endsWith('server.ts');
if (invokedDirectly) startServer();
