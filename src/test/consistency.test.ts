// Registry consistency regressions: atomic create history, one namespace rule
// for every status and a whitelisted public create, no lookup noise and
// labelled proposals, one corpus snapshot basis, one effective usage/last-use,
// the batched class read, nonblocking advisories, the MCP create tool and
// labelled snapshots. Runs against a throwaway DB and port, never a real registry.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SQLInputValue } from 'node:sqlite';
// Imports no core module, so the SHORT_* assignments below precede every core
// module load (paths.ts and db.ts bind their locations at load).
import { createScratchRoot, removeScratchRoot } from '../fixture/scratch.js';

const scratch = createScratchRoot('short-consistency-test-');
process.env.SHORT_SEAT = 'linux';
process.env.SHORT_DB = join(scratch, 'test.db');
process.env.SHORT_STATE_DIR = scratch;   // config and default locations stay in scratch
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_PORT = '47995';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');
process.env.SHORT_URL = 'http://127.0.0.1:47995';

const { openDb, closeDb, DB_PATH } = await import('../core/db.js');
const { runSeed } = await import('../core/seed.js');
const rule = await import('../core/rule.js');
const api = await import('../core/api.js');
const readModel = await import('../core/read-model.js');
const { readExportRecord } = await import('../core/export.js');
const { generateView } = await import('../core/view.js');
const { syncFromPeer } = await import('../core/sync.js');
const { startServer } = await import('../core/server.js');
const { Db } = await import('../core/sqlite.js');

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.SHORT_URL;
let db: ReturnType<typeof openDb>;
let server: ReturnType<typeof startServer>;
const AUTH = { reason: 'consistency fixture', approvedBy: 'test' };
const n = (sql: string, ...p: SQLInputValue[]) => (db.prepare(sql).get(...p) as { n: number }).n;

before(() => {
  assert.equal(DB_PATH, process.env.SHORT_DB);
  assert.ok(DB_PATH.startsWith(scratch), `refusing to run fixtures outside ${scratch}`);
  db = openDb();
  runSeed();
  server = startServer();
});

after(() => {
  server.close();
  closeDb();
  removeScratchRoot(scratch, 'isolated consistency test evidence');
});

const post = async (path: string, body: unknown) => {
  const r = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
};

// ── atomic create ────────────────────────────────────────────────────────

test('a failed history write rolls the create back; success writes one event', () => {
  db.exec(`CREATE TRIGGER fail_atom BEFORE INSERT ON change_log WHEN NEW.new LIKE 'zzatom %'
           BEGIN SELECT RAISE(ABORT, 'injected history failure'); END`);
  try {
    assert.throws(() => rule.createEntry(db, { code: 'zzatom', expansion: 'atomic fixture', type: 'expansion' }, AUTH),
      /injected history failure/);
    assert.equal(n(`SELECT COUNT(*) AS n FROM entry WHERE code = 'zzatom'`), 0, 'no orphan entry without its event');
    assert.equal(rule.resolveText(db, 'zzatom').resolved.length, 0);
  } finally {
    db.exec('DROP TRIGGER fail_atom');
  }
  const before = n(`SELECT COUNT(*) AS n FROM change_log`);
  const row = rule.createEntry(db, { code: 'zzatom', expansion: 'atomic fixture', type: 'expansion' }, { approvedBy: 'test' });
  assert.equal(n(`SELECT COUNT(*) AS n FROM change_log`), before + 1);
  const ev = db.prepare(`SELECT old, new, reason, approved_by, origin FROM change_log WHERE entry_id = ?`).all(row.id) as
    { old: string | null; new: string; reason: string; approved_by: string; origin: string }[];
  assert.equal(ev.length, 1);
  assert.deepEqual({ ...ev[0] }, { old: null, new: 'zzatom = atomic fixture (expansion, active)', reason: '', approved_by: 'test', origin: 'linux' },
    'the note is optional and stored empty — no filler prose; actor, seat and change are recorded');
  assert.throws(() => rule.createEntry(db, { code: 'zzanon', expansion: 'x y', type: 'expansion' }, { approvedBy: ' ' }),
    /no-silent-remapping/, 'the actor stays mandatory');
});

test('create nests inside an outer transaction as one unit', () => {
  const outer = db.transaction(() => {
    rule.createEntry(db, { code: 'zznest', expansion: 'nested fixture', type: 'expansion' }, AUTH);
    assert.equal(n(`SELECT COUNT(*) AS n FROM entry WHERE code = 'zznest'`), 1, 'visible inside the outer unit');
    throw new Error('outer abort');
  });
  assert.throws(() => outer(), /outer abort/);
  assert.equal(n(`SELECT COUNT(*) AS n FROM entry WHERE code = 'zznest'`), 0);
  assert.equal(n(`SELECT COUNT(*) AS n FROM change_log WHERE new LIKE 'zznest %'`), 0);
  db.transaction(() => rule.createEntry(db, { code: 'zznest', expansion: 'nested fixture', type: 'expansion' }, AUTH))();
  assert.equal(n(`SELECT COUNT(*) AS n FROM change_log WHERE new LIKE 'zznest %'`), 1);
});

// ── namespace ────────────────────────────────────────────────────────────

test('candidate status cannot squat an alias, a taken code or a class-X code', () => {
  assert.ok(db.prepare(`SELECT 1 FROM alias WHERE phrase = 'ra'`).get(), 'fixture: ra is the alias of r&a');
  for (const code of ['ra', 'ws', 'utc']) {
    const before = n(`SELECT COUNT(*) AS n FROM entry`);
    assert.throws(() => rule.createEntry(db, { code, expansion: 'squat fixture', type: 'expansion', status: 'candidate' }, AUTH),
      /collision guard/, `${code} refused for candidate status too`);
    assert.equal(n(`SELECT COUNT(*) AS n FROM entry`), before, 'refusal mutates nothing');
  }
  assert.equal(api.getEntry(db, 'ra')?.code, 'r&a', 'the alias still resolves to its owner');
});

test('public create accepts only active and ignores client sync id, tier and layer', async () => {
  const before = n(`SELECT COUNT(*) AS n FROM entry`);
  const refused = await post('/api/entry', { code: 'zzcand', expansion: 'candidate fixture', status: 'candidate', approved_by: 'test' });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /only active/);
  assert.equal(n(`SELECT COUNT(*) AS n FROM entry`), before);
  const ok = await post('/api/entry', {
    code: 'zzwhite', expansion: 'whitelist fixture', approved_by: 'test',
    syncId: 'client-chosen', tier: 'premium', layer: 'native',
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.notEqual(ok.body.sync_id, 'client-chosen');
  assert.equal(ok.body.tier, 'tail');
  assert.equal(ok.body.layer, 'core');
  assert.equal(ok.body.status, 'active');
  assert.ok(ok.body.advisory, 'create returns advisories');
});

// ── proposals ────────────────────────────────────────────────────────────

test('lookups never offer an identity guess and never file a proposal', async () => {
  const r = api.resolve(db, 'review');
  assert.equal(r.found, false);
  assert.notEqual((r as { guess?: { word: string } }).guess?.word, 'review', 'an ordinary word is not its own derivation');
  // Async spawn: the core runs in this process, so a synchronous child would
  // block the very server it calls. stdin is a pipe, i.e. not a TTY.
  const { spawn } = await import('node:child_process');
  const cli = (word: string) => new Promise<{ code: number; out: string }>((res) => {
    const child = spawn(process.execPath, [join(here, '..', 'cli', 'main.js'), word], { env: process.env });
    let buf = '';
    child.stdout.on('data', (c: Buffer) => { buf += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { buf += c.toString(); });
    child.stdin.end();
    child.on('close', (c) => res({ code: c ?? -1, out: buf }));
  });
  const before = n(`SELECT COUNT(*) AS n FROM candidate`);
  for (const word of ['review', 'flltng']) {
    const out = await cli(word);
    assert.equal(out.code, 0, out.out);
    if (word === 'flltng') assert.match(out.out, /short propose flltng/, 'the miss path shows how to propose');
  }
  assert.equal(n(`SELECT COUNT(*) AS n FROM candidate`), before, 'non-TTY lookups filed nothing');
});

test('explicit proposals are guarded and every queue row is labelled by kind', async () => {
  assert.match(String(api.proposeCandidate(db, 'review', 'review', 'owner-proposal').refused), /code itself/);
  assert.match(String(api.proposeCandidate(db, 'ws', 'website', 'owner-proposal').refused), /not free/);
  assert.equal(api.proposeCandidate(db, 'zzprop', 'proposal fixture', 'owner-proposal').logged, true);
  assert.equal(api.proposeCandidate(db, 'zzprop', 'proposal fixture', 'owner-proposal').logged, false, 'duplicate ignored');
  assert.equal((await post('/api/candidate/guess', { code: 'zzgss', meaning: 'guess fixture' })).body.logged, true);
  db.prepare(`INSERT INTO candidate (meaning, candidate_code, utility_score, component_scores, status) VALUES ('scored fixture','zzscr',12.5,'{}','proposed')`).run();
  db.prepare(`INSERT INTO candidate (meaning, candidate_code, status, kind, payload) VALUES ('sync fixture','zzsyn','proposed','sync_conflict','{}')`).run();
  const kinds = new Map(api.listCandidates(db).map((c) => [c.candidate_code, c.proposal_kind]));
  assert.equal(kinds.get('zzprop'), 'owner proposal');
  assert.equal(kinds.get('zzgss'), 'raw guess');
  assert.equal(kinds.get('zzscr'), 'scored proposal');
  assert.equal(kinds.get('zzsyn'), 'sync conflict');
  const http = await (await fetch(`${BASE}/api/candidate`)).json() as { candidate_code: string; proposal_kind: string }[];
  assert.equal(http.find((c) => c.candidate_code === 'zzprop')?.proposal_kind, 'owner proposal');
  const view = generateView(db);
  const candidateMd = readFileSync(join(view.dir, 'candidate.md'), 'utf8');
  assert.match(candidateMd, /\| owner proposal \| zzprop \|/);
  assert.match(candidateMd, /\| sync conflict \| zzsyn \|/);
});

// ── corpus basis ─────────────────────────────────────────────────────────

test('the corpus snapshot replaces repeated runs and never shrinks a week a later run sees only partly', () => {
  db.exec('DELETE FROM corpus_term; DELETE FROM corpus_run;');
  const run = (startedAt: string) => Number(db.prepare(
    `INSERT INTO corpus_run (started_at, finished_at, message_count) VALUES (?, ?, 0)`).run(startedAt, startedAt).lastInsertRowid);
  const term = db.prepare(`INSERT INTO corpus_term (term, week, count, run_id) VALUES (?, ?, ?, ?)`);
  const a = run('2026-08-27T19:45:59Z'); term.run('review', '2026-W34', 5, a); term.run('review', '2026-W35', 3, a);
  const b = run('2026-08-27T20:03:17Z'); term.run('review', '2026-W34', 5, b); term.run('review', '2026-W35', 3, b);
  const total = () => readModel.corpusSnapshot(db).reduce((s, r) => s + r.count, 0);
  assert.equal(total(), 8, 'an identical re-run does not add');
  assert.equal(api.stat(db).corpusTotal, 8);
  const c = run('2026-10-20T00:00:00Z'); term.run('review', '2026-W35', 4, c); term.run('check', '2026-W42', 2, c);
  // Pruned Claude transcripts, surviving Codex ones: a later run sees W34 only partly.
  term.run('review', '2026-W34', 2, c);
  assert.equal(total(), 5 + 4 + 2, 'W34 keeps its fullest observation (5, not 2); W35 and W42 from the fuller run');
  assert.equal(n(`SELECT COUNT(*) AS n FROM corpus_term`), 7, 'every run stays stored');
});

test('peer capture uses the peer snapshot, and a missing baseline is copied from the peer', () => {
  const SCHEMA = readFileSync(join(here, '..', 'core', 'schema.sql'), 'utf8');
  const peerDir = join(scratch, 'peer'); mkdirSync(peerDir, { recursive: true });
  writeFileSync(join(peerDir, 'config.json'), JSON.stringify({ seat: 'windows' }));
  const peer = new Db(join(peerDir, 'short.db'));
  peer.exec(SCHEMA);
  peer.exec(`INSERT INTO corpus_run (id, started_at) VALUES (1, '2026-08-27T19:45:59Z'), (2, '2026-08-27T20:03:17Z');
    INSERT INTO corpus_term (term, week, count, run_id) VALUES ('review','2026-W34',5,1), ('review','2026-W34',5,2), ('check','2026-W40',7,2);
    INSERT INTO sync_meta (key, value) VALUES ('shared_seed','peer seed');
    INSERT INTO sync_corpus_baseline (term, week, count) VALUES ('review','2026-W34',5);`);
  peer.close();
  db.exec(`DELETE FROM sync_meta; DELETE FROM sync_corpus_baseline; DELETE FROM sync_usage_baseline; DELETE FROM peer;`);
  const report = syncFromPeer(db, { peerDir });
  assert.equal(report.baselineCopied, true);
  assert.equal((db.prepare(`SELECT value FROM sync_meta WHERE key = 'shared_seed'`).get() as { value: string }).value, 'peer seed');
  const captured = db.prepare(`SELECT term, week, count FROM peer_corpus_term WHERE seat = 'windows' ORDER BY term`).all();
  assert.deepEqual(captured.map((r) => ({ ...r })), [{ term: 'check', week: '2026-W40', count: 7 }, { term: 'review', week: '2026-W34', count: 5 }],
    'the peer total is its snapshot (5), not the sum over its runs (10)');
  assert.equal(syncFromPeer(db, { peerDir }).corpusRows, 2, 'a second sync replaces, never adds');
  db.exec(`DELETE FROM peer_corpus_term; DELETE FROM peer_usage;`);
});

// ── usage parity ─────────────────────────────────────────────────────────

test('registry, exports and statistics agree on effective usage and last use', () => {
  const ws = db.prepare(`SELECT id FROM entry WHERE code = 'ws'`).get() as { id: number };
  db.prepare(`DELETE FROM usage WHERE entry_id = ?`).run(ws.id);
  db.prepare(`INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, 3, '2026-08-31', 'cli')`).run(ws.id);
  db.prepare(`INSERT OR REPLACE INTO sync_usage_baseline (code, count) VALUES ('ws', 26)`).run();
  db.prepare(`INSERT OR REPLACE INTO peer_usage (seat, code, source_tool, count, last_used) VALUES ('windows','ws','cli',66,'2026-12-01')`).run();
  const reg = api.listRegistry(db).find((r) => r.code === 'ws')!;
  const exp = readExportRecord(db).find((r) => r.code === 'ws')!;
  assert.equal(reg.usage_count, 3 + (66 - 26));
  assert.equal(exp.usage_count, reg.usage_count, 'export counts both seats, shared seed once');
  assert.equal(reg.usage_last_used, '2026-12-01');
  assert.equal(exp.usage_last_used, '2026-12-01', 'last use is the later of the two seats');
  const expected = api.listRegistry(db, 'active')
    .reduce((s, r) => s + (r.expansion.length - r.code.length) * (r.usage_count ?? 0), 0);
  assert.equal(api.stat(db).keystrokesSaved, expected, 'keystrokes use the same usage figure');
  const raw = db.prepare(`SELECT count FROM usage WHERE entry_id = ?`).get(ws.id) as { count: number };
  assert.equal(raw.count, 3, 'raw usage rows are not rewritten');
  db.exec(`DELETE FROM peer_usage; DELETE FROM sync_usage_baseline WHERE code = 'ws';`);
});

// ── batched class ────────────────────────────────────────────────────────

test('the batched class read equals latestClass for every code, ties included', () => {
  const ins = db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, class, tested_at) VALUES (?, ?, 'test', 'both', ?, ?)`);
  ins.run('zzatom', 'm', 'C', '2026-11-13 10:00:00');
  ins.run('ZZATOM', 'm', 'A', '2026-11-13 10:00:00');          // same second, higher id, other case: wins
  ins.run('zznest', 'm', 'X', '2026-11-13 09:00:00');
  ins.run('zznest', 'm', 'B', '2026-11-13 11:00:00');
  ins.run('zznest', 'm', null, '2026-11-13 12:00:00');          // non-aggregate row: ignored
  const map = readModel.latestClassByCode(db);
  const codes = (db.prepare(`SELECT code FROM entry UNION SELECT code FROM benchmark`).all() as { code: string }[]).map((r) => r.code);
  let mismatches = 0;
  for (const code of codes) if ((map.get(code.toLowerCase()) ?? null) !== rule.latestClass(db, code)) mismatches++;
  assert.equal(mismatches, 0);
  assert.equal(map.get('zzatom'), 'A');
  assert.equal(map.get('zznest'), 'B');
  const reg = new Map(api.listRegistry(db).map((r) => [r.code, r.class]));
  const exp = new Map(readExportRecord(db).map((r) => [r.code, r.class]));
  for (const [code, cls] of reg) {
    assert.equal(cls, rule.latestClass(db, code), `registry class for ${code}`);
    assert.equal(exp.get(code), cls, `export class for ${code}`);
  }
});

// ── advisories ───────────────────────────────────────────────────────────

test('advisories flag likely slips, keep valid British forms and never block', async () => {
  const a = api.authoringAdvisory(db, {
    code: 'zzadv', expansion: 'summarise the colour catalogue and disgard taht',
    semantics: 'analyse the centre of the travelled programme succintly',
  });
  const flagged = a.spelling.map((s) => s.word.toLowerCase());
  for (const w of ['disgard', 'taht', 'succintly']) assert.ok(flagged.includes(w), `${w} is flagged`);
  for (const w of ['summarise', 'colour', 'catalogue', 'analyse', 'centre', 'travelled', 'programme']) {
    assert.ok(!flagged.includes(w), `${w} is a valid British/Australian form`);
  }
  assert.ok(!api.authoringAdvisory(db, { code: 'zzadv', expansion: 'see /srv/docs/naming.md and `nmcv`' }).spelling.length,
    'paths and code spans are not prose');
  assert.ok(api.authoringAdvisory(db, { code: 'wutt', expansion: 'zz' }).nearCode.some((c) => c.code === 'wut'));
  const ws = db.prepare(`SELECT expansion FROM entry WHERE code = 'ws'`).get() as { expansion: string };
  assert.ok(api.authoringAdvisory(db, { code: 'zzws', expansion: `${ws.expansion} folder` }).nearMeaning.some((m) => m.code === 'ws'));
  const saved = await post('/api/entry', { code: 'zzspell', expansion: 'disgard fixture', approved_by: 'test' });
  assert.equal(saved.status, 201, 'a likely misspelling never blocks the save');
  assert.equal(saved.body.expansion, 'disgard fixture', 'and is never corrected');
  assert.ok((saved.body.advisory as { spelling: { word: string }[] }).spelling.some((s) => s.word === 'disgard'));
  const advice = await (await fetch(`${BASE}/api/advisory?code=zzspell&expansion=${encodeURIComponent('taht one')}`)).json() as { spelling: { word: string }[] };
  assert.ok(advice.spelling.some((s) => s.word === 'taht'));
  // An existing entry is advised as for an edit of it: its own family members are not "near".
  const fam = db.prepare(`SELECT e.code, e.family_id FROM entry e WHERE e.family_id IS NOT NULL AND
    (SELECT COUNT(*) FROM entry o WHERE o.family_id = e.family_id AND o.status = 'active') > 1 AND e.status = 'active' LIMIT 1`).get() as { code: string; family_id: number };
  const members = (db.prepare(`SELECT code FROM entry WHERE family_id = ?`).all(fam.family_id) as { code: string }[]).map((r) => r.code);
  const famAdvice = await (await fetch(`${BASE}/api/advisory?code=${encodeURIComponent(fam.code)}&expansion=x`)).json() as { nearCode: { code: string }[] };
  assert.ok(!famAdvice.nearCode.some((c) => members.includes(c.code)), `family of ${fam.code} is not listed as near codes`);
});

// ── MCP create ─────────────────────────────────────────────────────────

test('MCP create_entry adds an active entry through the core guards', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(here, '..', 'mcp', 'main.js')],
    env: { ...process.env, SHORT_URL: BASE } as Record<string, string>,
  });
  const client = new Client({ name: 'consistency-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes('create_entry'), 'create_entry is exposed');
    const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');
    const made = await client.callTool({ name: 'create_entry', arguments: { code: 'zzmcp', expansion: 'mcp create fixture' } });
    assert.ok(!made.isError, text(made));
    const entry = JSON.parse(text(made)) as { code: string; status: string; advisory: unknown };
    assert.equal(entry.code, 'zzmcp');
    assert.equal(entry.status, 'active');
    assert.ok(entry.advisory);
    const ev = db.prepare(`SELECT reason, approved_by FROM change_log c JOIN entry e ON e.id = c.entry_id WHERE e.code = 'zzmcp'`).get();
    assert.deepEqual({ ...ev }, { reason: '', approved_by: 'owner (mcp create_entry)' });
    const resolved = await client.callTool({ name: 'resolve', arguments: { text: 'zzmcp' } });
    assert.match(text(resolved), /mcp create fixture/, 'resolves at once, no regeneration');
    const dup = await client.callTool({ name: 'create_entry', arguments: { code: 'zzmcp2', expansion: 'mcp create fixture' } });
    assert.ok(dup.isError || /meaning guard/.test(text(dup)), 'the meaning guard applies');
    assert.equal(n(`SELECT COUNT(*) AS n FROM entry WHERE code = 'zzmcp2'`), 0);
  } finally {
    await client.close();
  }
});

// ── labelled snapshots ─────────────────────────────────────────────────

test('every generated view is labelled a dated snapshot', () => {
  const view = generateView(db);
  for (const f of readdirSync(view.dir).filter((x) => x.endsWith('.md'))) {
    const body = readFileSync(join(view.dir, f), 'utf8');
    assert.match(body, /GENERATED SNAPSHOT, \d{6}-\d{6}/, `${f} carries its snapshot stamp`);
    assert.match(body, /dated snapshot, not read by any lookup/, `${f} says no lookup reads it`);
  }
});
