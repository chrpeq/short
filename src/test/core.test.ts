// Regression tests: seed-to-draft fidelity, premium cap/position semantics,
// typology, collision handling, no-silent-remapping, FTS search, and direct
// loopback writes. Runs against a throwaway DB + port (never the live short.db).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { EntryRow } from '../core/rule.js';
import type { SQLInputValue } from 'node:sqlite';
import { join } from 'node:path';
// Imports no core module, so the SHORT_* assignments below precede every core
// module load (paths.ts and db.ts bind their locations at load).
import { createScratchRoot, removeScratchRoot } from '../fixture/scratch.js';

// A handful of tests below assert POSIX-only facts — mode bits, an executable bit
// on a shim, a shell pipeline. They are skipped on win32 with the reason stated
// rather than weakened into something that passes everywhere and proves nothing.
// What Windows delivers instead is asserted in paths.test.ts and the win32
// export-destination tests.
const posixOnly = {
  skip: process.platform === 'win32' ? 'POSIX-only property — see paths.test.ts for the win32 equivalent' : false,
};

const scratch = createScratchRoot('short-test-');
process.env.SHORT_DB = join(scratch, 'test.db');
process.env.SHORT_STATE_DIR = scratch;   // config and default locations stay in scratch
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_PORT = '47999';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');
process.env.SHORT_URL = 'http://127.0.0.1:47999';

const { openDb, closeDb, DB_PATH, SEAT } = await import('../core/db.js');
const { runSeed } = await import('../core/seed.js');
const rule = await import('../core/rule.js');
const lifecycle = await import('../core/lifecycle.js');
const api = await import('../core/api.js');
const { startServer } = await import('../core/server.js');

let db: ReturnType<typeof openDb>;
let server: ReturnType<typeof startServer>;

before(() => {
  assert.equal(DB_PATH, process.env.SHORT_DB, 'test database singleton must resolve to this suite scratch path');
  assert.ok(DB_PATH.startsWith(scratch), `refusing to run destructive fixtures outside ${scratch}`);
  db = openDb();
  runSeed();
  server = startServer();
});

after(() => {
  server.close();
  closeDb();
  removeScratchRoot(scratch, 'isolated core test evidence');
});

test('seed fidelity — ratified counts and verbatim expansions', () => {
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  assert.equal(count(`SELECT COUNT(*) AS n FROM entry WHERE status='active'`), 80);
  assert.equal(count(`SELECT COUNT(*) AS n FROM entry WHERE status='retired'`), 3);
  assert.equal(count(`SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`), 14);
  // us carries its full expansion, not a truncation
  const us = db.prepare(`SELECT expansion, type FROM entry WHERE code='us'`).get() as { expansion: string; type: string };
  assert.equal(us.expansion, 'you and me — the user and the AI, as a working pair');
  assert.equal(us.type, 'term');
  // native 1-char catalogue rows resolve in any position and hold no registered slot
  for (const code of ['u', 'k']) {
    const row = db.prepare(`SELECT layer, standalone_only, status FROM entry WHERE code=?`).get(code) as { layer: string; standalone_only: number; status: string };
    assert.equal(row.layer, 'native');
    assert.equal(row.standalone_only, 0);
    assert.equal(row.status, 'active');
  }
});

test('premium cap — 15 registered standalone assignments, natives exempt', () => {
  db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code IN ('z','j') AND status='reserved')`).run();
  db.prepare(`DELETE FROM entry WHERE code IN ('z','j') AND status='reserved'`).run();
  db.prepare(`DELETE FROM benchmark WHERE code IN ('z','j')`).run();
  const auth = { reason: 'cap regression test', approvedBy: 'test' };
  const fifteenth = rule.createEntry(db, { code: 'z', expansion: 'test-15', type: 'expansion', standaloneOnly: true }, auth);
  assert.equal(fifteenth.standalone_only, 1);
  assert.throws(
    () => rule.createEntry(db, { code: 'j', expansion: 'test-16', type: 'expansion', standaloneOnly: true }, auth),
    /capped at 15/,
  );
  // cleanup: retire the test entry via the ONE audited transition path
  lifecycle.applyLifecycle(db, { action: 'retire', code: 'z', confirm: 'z', reason: 'test cleanup', approvedBy: 'test' });
});

test('alone-position rule — premium codes resolve only standalone', () => {
  assert.equal(rule.resolveText(db, 'd').text, 'done');
  assert.equal(rule.resolveText(db, 'd the cleanup').text, 'd the cleanup');
  assert.equal(rule.resolveText(db, 'g').text, 'go — proceed, approved');
  assert.equal(rule.resolveText(db, 'g home').text, 'g home');
  // multi-token codes and directives resolve in sentence position
  assert.equal(rule.resolveText(db, 'op smry').text, 'output summary of this chat');
  assert.match(rule.resolveText(db, 'r&a tf').text, /review and advise task file/);
});

test('no-silent-remapping — mutations demand an approver and log', () => {
  assert.throws(
    () => rule.createEntry(db, { code: 'qqz', expansion: 'x', type: 'expansion' }, { reason: '', approvedBy: '' }),
    /no-silent-remapping/,
  );
  const beforeRows = (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;
  const pertV = (db.prepare(`SELECT version FROM entry WHERE code='pert'`).get() as { version: number }).version;
  lifecycle.applyLifecycle(db, {
    action: 'edit', code: 'pert', confirm: 'pert', expectedVersion: pertV,
    reason: 'regression test', approvedBy: 'test', patch: { expansion: 'pertinent / relevant' },
  });
  const afterRows = (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;
  assert.equal(afterRows, beforeRows + 1);
  lifecycle.applyLifecycle(db, {
    action: 'edit', code: 'pert', confirm: 'pert', expectedVersion: pertV + 1,
    reason: 'regression test revert', approvedBy: 'test', patch: { expansion: 'pertinent' },
  });
});

test('collision guard + typology', () => {
  assert.ok(rule.collisionGuard(db, 'utc').length >= 1, 'retired class-X code must conflict');
  assert.ok(rule.collisionGuard(db, '#x').some((c) => c.source.includes('reply-addressing')), 'protocol token reserved for reply addressing');
  assert.throws(
    () => rule.createEntry(db, { code: 'ws', expansion: 'website', type: 'expansion' }, { reason: 't', approvedBy: 't' }),
    /collision guard/,
  );
  assert.throws(
    () => rule.createEntry(db, { code: 'qqt', expansion: 'x', type: 'term' }, { reason: 't', approvedBy: 't' }),
    /requires a definition/,
  );
  assert.throws(
    () => rule.createEntry(db, { code: 'qqd', expansion: 'x', type: 'directive' }, { reason: 't', approvedBy: 't' }),
    /requires semantics/,
  );
});

test('meaning integrity — normalized identity, family exception, and every activation path', () => {
  assert.equal(
    rule.normalizedMeaningText('  ＣＯＭＰＬＥＴＥ—task!  '),
    'complete task',
    'NFKC, case, punctuation, and whitespace normalize deterministically',
  );
  assert.equal(
    rule.meaningSignature('Complete task'),
    rule.meaningSignature('task — COMPLETE!'),
    'word order cannot create a second lexical meaning identity',
  );
  assert.notEqual(
    rule.meaningSignature('complete task'),
    rule.meaningSignature('complete task task'),
    'the signature remains a multiset and preserves repeated-token count',
  );
  assert.equal(rule.meaningSignature(' ... !!! '), '', 'punctuation alone has no lexical meaning signature');

  const auth = { reason: 'meaning-integrity regression', approvedBy: 'test' };
  db.exec('SAVEPOINT meaning_integrity_test');
  try {
    const base = rule.createEntry(db, { code: 'mga', expansion: 'Review task', type: 'expansion' }, auth);

    const beforeCreate = {
      entry: (db.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n,
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    };
    assert.throws(
      () => rule.createEntry(db, { code: 'mgz', expansion: '... !!!', type: 'expansion' }, auth),
      /at least one letter or number/,
      'create cannot activate or retain an empty meaning signature',
    );
    assert.throws(
      () => rule.createEntry(db, { code: 'mgb', expansion: 'task — review', type: 'expansion' }, auth),
      (error: unknown) => {
        assert.match(String(error), /meaning guard/);
        assert.match(String(error), /mga = "Review task" \(same normalized token multiset\)/);
        return true;
      },
    );
    assert.deepEqual({
      entry: (db.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n,
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    }, beforeCreate, 'a refused create writes neither entry nor audit row');

    const familyVariant = rule.createEntry(db, {
      code: 'mgc', expansion: 'CONTINUE!', type: 'expansion', familyRoot: 'cc',
    }, auth);
    const ccFamily = (db.prepare(`SELECT family_id FROM entry WHERE code='cc'`).get() as { family_id: number }).family_id;
    assert.equal(familyVariant.family_id, ccFamily, 'same-signature variants are allowed only in one explicit family');

    const editTarget = rule.createEntry(db, {
      code: 'mgd', expansion: 'separate wording', type: 'expansion',
    }, auth);
    const beforeEdit = JSON.stringify({
      row: db.prepare(`SELECT expansion, version FROM entry WHERE id = ?`).get(editTarget.id),
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    });
    assert.throws(
      () => lifecycle.applyLifecycle(db, {
        ...auth, action: 'edit', code: 'mgd', confirm: 'mgd', expectedVersion: editTarget.version,
        patch: { expansion: 'task review' },
      }),
      (error: unknown) => {
        assert.equal((error as { kind?: string }).kind, 'meaning_collision');
        assert.equal((error as { status?: number }).status, 409);
        assert.match(String(error), /mga = "Review task"/);
        return true;
      },
    );
    assert.equal(JSON.stringify({
      row: db.prepare(`SELECT expansion, version FROM entry WHERE id = ?`).get(editTarget.id),
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    }), beforeEdit, 'a refused active edit preserves content, version, and audit history');

    assert.throws(
      () => lifecycle.applyLifecycle(db, {
        ...auth, action: 'edit', code: 'mgd', confirm: 'mgd', expectedVersion: editTarget.version,
        patch: { expansion: '... !!!' },
      }),
      (error: unknown) => (error as { kind?: string }).kind === 'invalid_expansion',
      'active edit cannot manufacture an empty meaning signature',
    );
    assert.equal(JSON.stringify({
      row: db.prepare(`SELECT expansion, version FROM entry WHERE id = ?`).get(editTarget.id),
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    }), beforeEdit, 'an invalid-signature edit is atomic');

    rule.createEntry(db, { code: 'mge', expansion: 'TASK review!', type: 'expansion', status: 'retired' }, auth);
    const blockedDetail = api.lifecycleFor(db, 'mge') as {
      available: string[]; unavailable: string; meaningConflicts: { code: string }[];
    };
    assert.deepEqual(blockedDetail.available, ['edit', 'delete'],
      'entry detail withholds a Restore action the meaning guard would reject');
    assert.equal(blockedDetail.unavailable, 'meaning-collision');
    assert.deepEqual(blockedDetail.meaningConflicts.map((conflict) => conflict.code), ['mga'],
      'entry detail names the active meaning owner');
    const beforeRestoreLog = (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;
    assert.throws(
      () => lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'mge', confirm: 'mge' }),
      (error: unknown) => {
        assert.equal((error as { kind?: string }).kind, 'meaning_collision');
        assert.equal((error as { status?: number }).status, 409);
        return true;
      },
    );
    assert.equal((db.prepare(`SELECT status FROM entry WHERE code='mge'`).get() as { status: string }).status, 'retired');
    assert.equal(
      (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
      beforeRestoreLog,
      'a refused restore preserves status and audit history',
    );

    // A supported create can no longer make this row, but a legacy/direct DB
    // row still must not bypass the activation invariant through Restore.
    db.prepare(
      `INSERT INTO entry (code, expansion, type, tier, layer, scope, status, standalone_only)
       VALUES ('mgi', '... !!!', 'expansion', 'standard', 'core', 'global', 'retired', 0)`,
    ).run();
    const invalidDetail = api.lifecycleFor(db, 'mgi') as { available: string[]; unavailable: string };
    assert.deepEqual(invalidDetail.available, ['edit', 'delete']);
    assert.equal(invalidDetail.unavailable, 'invalid-meaning');
    assert.throws(
      () => lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'mgi', confirm: 'mgi' }),
      (error: unknown) => (error as { kind?: string }).kind === 'invalid_expansion',
      'legacy punctuation-only text cannot become active through Restore',
    );
    assert.equal((db.prepare(`SELECT status FROM entry WHERE code='mgi'`).get() as { status: string }).status, 'retired');

    rule.createEntry(db, {
      code: 'mgh', expansion: 'continue', type: 'expansion', status: 'retired', familyRoot: 'cc',
    }, auth);
    assert.ok((api.lifecycleFor(db, 'mgh') as { available: string[] }).available.includes('restore'),
      'the explicit-family exception remains actionable in entry detail');
    const restoredFamily = lifecycle.applyLifecycle(db, {
      ...auth, action: 'restore', code: 'mgh', confirm: 'mgh',
    });
    assert.equal(restoredFamily.status, 'active', 'restore retains the explicit-family exception');

    const candidateId = Number(db.prepare(
      `INSERT INTO candidate (meaning, candidate_code, status) VALUES ('task review', 'mgf', 'proposed')`,
    ).run().lastInsertRowid);
    db.prepare(
      `INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class)
       VALUES ('mgf','task review','aggregate','both','derived class D','D')`,
    ).run();
    const beforeCandidate = {
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
      entry: (db.prepare(`SELECT COUNT(*) AS n FROM entry WHERE code='mgf'`).get() as { n: number }).n,
    };
    assert.throws(() => api.decideCandidate(db, candidateId, 'ratified', 'test'), /meaning guard/);
    assert.equal(
      (db.prepare(`SELECT status FROM candidate WHERE id=?`).get(candidateId) as { status: string }).status,
      'proposed',
      'a meaning collision rolls candidate ratification back to proposed',
    );
    assert.deepEqual({
      log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
      entry: (db.prepare(`SELECT COUNT(*) AS n FROM entry WHERE code='mgf'`).get() as { n: number }).n,
    }, beforeCandidate, 'failed candidate ratification creates no entry or audit row');

    assert.equal(base.expansion, 'Review task');
  } finally {
    db.exec('ROLLBACK TO meaning_integrity_test');
    db.exec('RELEASE meaning_integrity_test');
  }
});

test('search — exact, FTS, and ranking', () => {
  const hits = api.searchMeaning(db, 'review');
  assert.ok(hits.some((h) => h.code === 'r&a'), 'FTS finds r&a for "review"');
  const exact = api.searchMeaning(db, 'wyt');
  assert.equal(exact[0]?.code, 'wut', 'alias exact match ranks first');
});

test('public GET resolve is strictly read-only — derivation guess writes nothing', async () => {
  const base = `http://127.0.0.1:${process.env.SHORT_PORT}`;
  const tableCounts = () => ({
    candidate: (db.prepare(`SELECT COUNT(*) AS n FROM candidate`).get() as { n: number }).n,
    usage: (db.prepare(`SELECT COUNT(*) AS n FROM usage`).get() as { n: number }).n,
    change_log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    entry: (db.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n,
  });
  const beforeCounts = tableCounts();
  const r = await fetch(`${base}/api/resolve?code=flltng`);   // unknown code with a derivation guess
  const body = await r.json() as { found: boolean; guess?: { word: string } };
  assert.equal(body.found, false);
  assert.ok(body.guess?.word, 'guess is returned to the caller');
  assert.deepEqual(tableCounts(), beforeCounts, 'no mutable table changed via public GET');
  // Recording the guess is a separate, explicit mutation on the local API.
  const noToken = await fetch(`${base}/api/candidate/guess`, {
    method: 'POST', body: JSON.stringify({ code: 'flltng', meaning: 'filleting' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(noToken.status, 200);
  assert.equal(tableCounts().candidate, beforeCounts.candidate + 1);
});

test('client usage recording — one event per resolved token, none for unresolved', async () => {
  const { core, recordResolvedUsage } = await import('../client/core-client.js');
  const usageOf = (code: string) =>
    (db.prepare(
      `SELECT COALESCE(SUM(count),0) AS n FROM usage u JOIN entry e ON e.id = u.entry_id
       WHERE e.code = ? AND u.source_tool = 'mcp-test'`
    ).get(code) as { n: number }).n;
  const before = { ra: usageOf('r&a'), ws: usageOf('ws') };
  const result = await core.resolveText('r&a snorkelwomble ws') as { resolved: { token: string }[] };
  assert.equal(result.resolved.length, 2, 'only the two registered codes resolve');
  await recordResolvedUsage(result.resolved, 'mcp-test');
  assert.equal(usageOf('r&a'), before.ra + 1);
  assert.equal(usageOf('ws'), before.ws + 1);
  const stray = db.prepare(
    `SELECT COUNT(*) AS n FROM usage u WHERE u.source_tool = 'mcp-test'
     AND u.entry_id NOT IN (SELECT id FROM entry WHERE code IN ('r&a','ws'))`
  ).get() as { n: number };
  assert.equal(stray.n, 0, 'no usage recorded for unresolved text');
});

test('MCP stdio integration — resolve records usage per token over the real transport', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join: pjoin } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const mcpBin = pjoin(here, '..', 'mcp', 'main.js');

  const usageOf = (code: string) =>
    (db.prepare(
      `SELECT COALESCE(SUM(count),0) AS n FROM usage u JOIN entry e ON e.id = u.entry_id
       WHERE e.code = ? AND u.source_tool = 'mcp'`
    ).get(code) as { n: number }).n;
  const before = { ra: usageOf('r&a'), ws: usageOf('ws') };
  const strayBefore = (db.prepare(`SELECT COUNT(*) AS n FROM usage WHERE source_tool='mcp'`).get() as { n: number }).n;

  const child = spawn(process.execPath, [mcpBin], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'resolve', arguments: { text: 'r&a snorkelwomble ws' } } },
  ];
  for (const m of messages) child.stdin.write(JSON.stringify(m) + '\n');

  const reply: { result?: { content: { text: string }[] } } = await new Promise((resolveP, rejectP) => {
    let buf = '';
    const timer = setTimeout(() => rejectP(new Error('MCP reply timeout')), 15000);
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      for (const line of buf.split('\n')) {
        try {
          const obj = JSON.parse(line);
          if (obj.id === 2) { clearTimeout(timer); resolveP(obj); return; }
        } catch { /* partial line */ }
      }
    });
  });
  await new Promise((r) => setTimeout(r, 500));   // let the fire-and-forget usage posts land
  child.kill();

  const payload = JSON.parse(reply.result!.content[0].text) as { text: string; resolved: { token: string }[] };
  assert.match(payload.text, /review and advise snorkelwomble workspace/);
  assert.equal(payload.resolved.length, 2);
  assert.equal(usageOf('r&a'), before.ra + 1, 'r&a incremented once via mcp');
  assert.equal(usageOf('ws'), before.ws + 1, 'ws incremented once via mcp');
  const strayAfter = (db.prepare(`SELECT COUNT(*) AS n FROM usage WHERE source_tool='mcp'`).get() as { n: number }).n;
  assert.ok(strayAfter <= strayBefore + 2, 'no usage rows for the unresolved token');
});

test('view generation — rendered metrics match read-only DB queries', async () => {
  const { generateView, VIEW_DIR } = await import('../core/view.js');
  const { readFileSync } = await import('node:fs');
  const { join: pjoin } = await import('node:path');
  generateView(db);

  // stat.md total must equal SUM(usage.count) across all sources
  const dbTotal = (db.prepare(`SELECT COALESCE(SUM(count),0) AS n FROM usage`).get() as { n: number }).n;
  const statMd = readFileSync(pjoin(VIEW_DIR, 'stat.md'), 'utf8');
  const totalLine = statMd.split('\n').find((l) => l.includes('Total recorded uses'));
  assert.ok(totalLine, 'stat.md carries the total-uses metric');
  assert.equal(Number(totalLine!.split('|')[2].trim()), dbTotal, 'stat.md total equals SUM(usage.count)');

  // hot.md rank 1 must be the DB's top entry by summed usage, with matching total
  const top = db.prepare(
    `SELECT e.code, SUM(u.count) AS total FROM usage u JOIN entry e ON e.id = u.entry_id
     WHERE e.status='active' GROUP BY e.id ORDER BY total DESC LIMIT 1`
  ).get() as { code: string; total: number };
  const hotMd = readFileSync(pjoin(VIEW_DIR, 'hot.md'), 'utf8');
  const rank1 = hotMd.split('\n').find((l) => l.startsWith('| 1 |'));
  assert.ok(rank1, 'hot.md has a rank-1 row');
  const cells = rank1!.split('|').map((c) => c.trim());
  assert.equal(cells[2], top.code, 'hot.md rank 1 matches DB top entry');
  assert.equal(Number(cells[4]), top.total, 'hot.md rank-1 total matches DB sum');

  // short.md active-entry row count matches the DB
  const activeN = (db.prepare(`SELECT COUNT(*) AS n FROM entry WHERE status='active'`).get() as { n: number }).n;
  const shortMd = readFileSync(pjoin(VIEW_DIR, 'short.md'), 'utf8');
  const tableRows = shortMd.split('## Retired')[0].split('\n')
    .filter((l) => l.startsWith('| ') && !l.startsWith('| Code |') && !/^\|-+/.test(l.replace(/\s/g, '')));
  assert.equal(tableRows.length, activeN, 'short.md renders every active entry');

  // The generated header: title, role, generation stamp, and the real line count substituted
  const headLines = hotMd.split('\n').slice(0, 6);
  assert.equal(headLines[0], '# Shorthand Hot List');
  assert.match(headLines[2], /^- \*\*Role:\*\* .*dated snapshot, not read by any lookup$/, 'role says it is a snapshot');
  assert.match(headLines[3], /^- \*\*Generated:\*\* \d{6}-\d{6} by the short core service/, 'generation stamp');
  assert.equal(headLines[4], `- **Lines:** ${hotMd.split('\n').length}`, 'Lines placeholder replaced');
  assert.ok(!hotMd.includes('__N__'), 'no unreplaced line-count placeholder');
});

test('portable export — self-contained, complete, no machine-local paths', async () => {
  const { exportRegistry } = await import('../core/view.js');
  const doc = exportRegistry(db);

  // Preamble a third-party assistant can act on, plus the position rule.
  assert.match(doc, /Instructions for the assistant/, 'export carries the assistant preamble');
  assert.match(doc, /standalone-only/, 'export explains the alone-position rule');

  // Every active code renders as a table row (multi-token codes included).
  const activeCodes = db.prepare(`SELECT code FROM entry WHERE status='active'`).all() as { code: string }[];
  for (const { code } of activeCodes) assert.ok(doc.includes(`| ${code} |`), `export lists ${code}`);

  // Portability contract: nothing machine-local leaks into an external chat —
  // absolute or relative control-tree/app paths included.
  assert.ok(!doc.includes('.cfg/'), 'no dot-directory control paths in the export');
  assert.ok(!doc.includes('/var/lib/'), 'no state paths in the export');
  assert.ok(!doc.includes('📊 Stats'), 'no internal Stats header in the export');

  // HTTP surface: raw markdown with a dated attachment filename.
  const res = await fetch(`http://127.0.0.1:${process.env.SHORT_PORT}/api/export`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/markdown/);
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="short-registry-\d{6}\.md"/);
  assert.match(await res.text(), /# Shorthand Codebook — portable export/);
});

test('portable sanitiser — full no-local-reference contract, retired rows included', async () => {
  const { portable, exportRegistry } = await import('../core/view.js');

  // Unit: every machine-local reference form is stripped…
  // FAKE fixtures: every path, host and address below is invented (example.com
  // and owner@example.com are RFC 2606 reserved names); the private-range IPv4
  // literals exist to exercise the non-global address classifier.
  const leaks = [
    '/srv/agent/.claude/projects/x.jsonl', '/var/lib/acme/app', '~/.codex/config.toml',
    '/etc/profile.d/x.sh', '/users/u/notes.md', '/usr/share/dict/words', 'C:\\Users\\owner\\x.md',
    'C:/Users/owner/x.md', '.cfg/t/task.md', '/media/c/cfg/cmd/x.md',
    '/.config/gh/hosts.yml', '/.ssh/id_ed25519',
    'file:///srv/agent/secret.txt', 'file:/users/owner/.ssh/id', 'FILE:///etc/x',
    'file:secret', 'FILE:relative', 'C:secret',
    'ssh:box.local', 'custom:intranet', 'mailto:owner@example.com', 'tel:+61000000000',
    // HTML character references — decimal, hex, named, and nested forms
    '&#47;root&#47;.ssh&#47;id_ed25519', '&#x2F;root&#x2F;x', 'ssh&#58;box.local',
    '&sol;root&sol;x', '&amp;#47;root&amp;#47;x',
    // semicolon-less legacy/nested entity forms
    '&amp#47;root&amp#47;.ssh', '&amp#x2F;team&amp#x2F;key', '&ampsol;root',
    // angle-bracket (Markdown autolink) framed URIs — standalone and mid-token
    '<ssh:box.local>', '<file:secret>', '<mailto:owner@example.com>',
    'prefix<ssh:box.local>', 'note<file:secret>',
    // Markdown inline-link targets
    '[open](ssh:box.local)', '[open](file:secret)', '[open](mailto:owner@example.com)',
    '[x](http://localhost:4780/y)',
    // raw HTML attribute values — unquoted, quoted, arbitrary delimiters, and
    // scheme-free bare host/address values: the whole `=value` class is denied
    'src=ssh:box.local>', 'src="ssh:box.local"', 'href=http://localhost:4780/x',
    'src=C:secret>', 'href="/srv/agent/x"', 'src=`ssh:box.local`>', 'src=(ssh:box.local)',
    'src=box.local>', 'href=localhost', 'src=127.0.0.1', 'src=127.1', 'src=devbox',
    'src=',
    '/1private/secret', '/_private/secret', '/secret.txt',
    './.cfg/t/task.md', '../.cfg/t/task.md', 'project/.cfg/t/task.md',
    '/secret.tar.gz', '/id_rsa', '/var+private/secret', '/foo%20bar/baz',
  ];
  for (const leak of leaks) {
    assert.ok(!portable(`before ${leak} after`).includes(leak), `scrubs ${leak}`);
  }
  assert.equal(portable('runs on devbox today'), 'runs on [this machine] today', 'hostname scrubbed');
  assert.equal(portable('on DEVBOX too'), 'on [this machine] too', 'hostname scrubbed case-insensitively');
  // URLs are never preserved: a public-URL allowlist proved unclosable —
  // component values can hide references in unbounded encodings — and the
  // export contract requires only the code table. Every URL redacts.
  assert.equal(portable('see https://example.com/docs/page here'), 'see [local path]');
  assert.equal(portable('see https://example.com/devbox/path here'), 'see [local path]');
  assert.equal(portable('see https://example.com/?source=/srv/agent/.ssh/id_ed25519 ok'), 'see [local path]');
  assert.equal(portable('see https://example.com/#devbox ok'), 'see [local path]');
  assert.equal(portable('see https://example.com/?f=%2Froot%2Fkey ok'), 'see [local path]');
  // Recursive percent-encoding cannot hide markers: double-encoded POSIX path
  // and double-encoded hostname both redact.
  assert.equal(portable('see https://example.com/?f=%252Fsrv%252Fkey ok'), 'see [local path]');
  assert.equal(portable('see https://example.com/#%2564%2565%2576%2562%256f%2578 ok'), 'see [local path]');
  // Embedded endpoints in public-URL components classify through the shared
  // non-global policy — private, CGNAT, link-local, TEST-NET, abbreviated
  // IPv4, and IPv6 forms all redact, percent-encoded included.
  for (const embedded of [
    'https://example.com/?endpoint=10.0.0.2:8080', 'https://example.com/?e=100.100.0.9',
    'https://example.com/#169.254.1.1', 'https://example.com/x/192.0.2.1',
    'https://example.com/?e=127.1', 'https://example.com/?e=%5B%3A%3A1%5D:4780',
    // octal / 32-bit decimal / hex IPv4 encodings, raw and percent-encoded
    'https://example.com/?endpoint=0177.0.0.1', 'https://example.com/?e=2130706433',
    'https://example.com/?e=0x7f000001', 'https://example.com/?e=%32130706433',
    'https://example.com/?endpoint=017700000001',
    // arbitrary rooted values and drive-relative refs in components, raw and
    // percent-encoded — generic fail-closed, not root-enumerated
    'https://example.com/?source=/team/secret', 'https://example.com/#/arbitrary-root/secret',
    'https://example.com/?path=C:secret', 'https://example.com/?source=%2Fteam%2Fsecret',
    // special-use and dotless host authorities inside components
    'https://example.com/?h=box.local:443', 'https://example.com/?h=svc.internal:8443',
    'https://example.com/?h=intranet:4780', 'https://example.com/#box.home.arpa:443',
    // relative path values in query/fragment, raw and percent-encoded
    'https://example.com/?source=../team/secret', 'https://example.com/?source=./private/notes',
    'https://example.com/#../private/secret', 'https://example.com/?source=%2E%2E%2Fteam%2Fsecret',
    // unported dotless internal names in values
    'https://example.com/?endpoint=intranet', 'https://example.com/#devbox',
  ]) {
    assert.equal(portable(`see ${embedded} then`), 'see [local path]', `embedded endpoint redacts: ${embedded}`);
  }
  // Hostname-derived identifiers in plain text lose the hostname either side
  // of an underscore.
  assert.equal(portable('the devbox_backup job'), 'the [this machine]_backup job');
  assert.equal(portable('job backup_devbox ran'), 'job backup_[this machine] ran');
  // …but loopback/private/link-local endpoint URLs are machine references.
  for (const localUrl of [
    'http://127.0.0.1:4780/#docs', 'http://localhost:3000/x', 'https://192.168.1.5/admin',
    'http://[::1]:8080/x', 'http://10.0.0.2/x', 'http://172.20.1.1/x', 'http://169.254.1.1/x',
    'http://box.local/x',
    // user-info tricks: the REAL hostname decides, and embedded credentials
    // never export whatever the host
    'http://user:pass@127.0.0.1:4780/private', 'http://evil.com@localhost:3000/x',
    'http://user@192.168.1.5/admin', 'https://user:pass@example.com/x',
    'http://localhost./admin', 'http://box.local./admin',
    // non-global IPv4 ranges beyond RFC1918: CGNAT shared space, benchmarking,
    // TEST-NETs, 6to4 relay, multicast
    'http://100.100.0.9/internal', 'http://198.18.0.5/x', 'http://198.51.100.7/x',
    'http://203.0.113.9/x', 'http://192.0.2.1/x', 'http://224.0.0.1/x',
    // scheme-free authority and bare-host forms
    'localhost:4780', '127.0.0.1:4780', '[::1]:4780', '10.0.0.2:8080',
    'box.local:443', 'localhost', '192.168.1.7', 'devbox:4780',
    '127.1', '127.1:4780',
    // hostname-in-URL variants: dotless hosts are local network names
    'http://devbox/x', 'http://DEVBOX:4780/x', 'http://devbox./x', 'http://intranet/x',
    // reserved/special-use suffixes are loopback/internal by definition
    'http://devbox.localhost/admin', 'http://api.localhost:4780/x',
    'http://svc.internal/x', 'http://box.home.arpa/x',
    // Markdown inline-code framing must not hide a local reference
    '`127.1:4780`', '`localhost`', '`file:secret`', '`C:secret`', '``/srv/agent/x``',
    // alternate encodings: expanded IPv6, hex/decimal/octal IPv4 loopback
    '[0:0:0:0:0:0:0:1]:4780', '0x7f000001', '0x7f000001:80', '2130706433',
    '017700000001', '017700000001:4780',
    // percent-encoded local references OUTSIDE URLs fail closed — wrapper and
    // entity framings included
    '%2Fsrv%2F.ssh%2Fid_ed25519', '%2564%2565%2576%2562%256f%2578',
    '%3Cssh%3Abox.local%3E', '%26%2347%3Broot%26%2347%3Bsecret',
  ]) {
    assert.ok(!portable(`open ${localUrl} now`).includes(localUrl), `local/credentialed endpoint scrubbed: ${localUrl}`);
  }
  // Spaced paths: the rooted token scrubs, and space-separated segments up to
  // the closing slash-bearing token are absorbed — no reconstructible fragment.
  const spaced = portable('kept at /team name/secret today');
  assert.ok(!spaced.includes('/team') && !spaced.includes('name/secret'), 'spaced path fully scrubbed');
  const multiword = portable('kept at /team one two/secret today');
  assert.ok(!multiword.includes('one') && !multiword.includes('two/secret'), 'multi-word spaced path fully scrubbed');
  const winSpaced = portable('kept at C:\\Users\\Jane Doe\\secret.txt today');
  assert.ok(!winSpaced.includes('Jane') && !winSpaced.includes('Doe') && !winSpaced.includes('secret'), 'spaced Windows path fully scrubbed');
  // Truncation: NOTHING after a detected local path is emitted — spaced tails
  // of any length, with or without extensions, cannot leak by construction.
  assert.equal(portable('kept at /team/name private-note.txt today'), 'kept at [local path]');
  assert.equal(portable('open file:///users/owner/Private Notes.txt today'), 'open [local path]');
  assert.equal(portable('kept in C:\\data\\My Report Final.docx today'), 'kept in [local path]');
  assert.equal(portable('at /team one two three four/five six'), 'at [local path]');
  assert.equal(portable('open file:///users/owner/Private Notes Confidential'), 'open [local path]');
  // A standalone filename with no preceding scrubbed path is ordinary content,
  // and ordinary decimals with public-range leading octets survive.
  assert.equal(portable('see notes.md for detail'), 'see notes.md for detail');
  assert.equal(portable('pi is 3.14 here'), 'pi is 3.14 here');
  // Plain numbers that do not normalise into non-global address space survive,
  // and bare percent signs without a valid escape are ordinary prose.
  assert.equal(portable('about 99999999 rows'), 'about 99999999 rows');
  assert.equal(portable('runs 50% faster now'), 'runs 50% faster now');
  // Deliberate over-scrub bias: everything after a local path truncates, even
  // innocent prose — emitting a path continuation is the impossible outcome.
  assert.equal(portable('at /srv/agent/x and/or later'), 'at [local path]');
  // Whitespace-separated attribute values die with the truncation that the
  // bare `=` token triggers.
  assert.equal(portable('shows <img src= devbox> here'), 'shows <img [local path]');
  assert.equal(portable('shows src= intranet now'), 'shows [local path]');
  // Markdown reference-link definitions fail closed on the `]:` marker,
  // taking their whitespace-separated destination with them.
  assert.equal(portable('see [open]: devbox now'), 'see [local path]');
  assert.equal(portable('see [open]: intranet now'), 'see [local path]');
  assert.equal(portable('see [d]: /srv/agent/x now'), 'see [local path]');
  // …while short-segment prose forms survive untouched. Longer word-lists are
  // indistinguishable from relative paths and scrub by design.
  assert.equal(portable('review and/or advise 24/7, n/a stays'), 'review and/or advise 24/7, n/a stays');
  for (const rel of ['short/src', 'team/private', 'project/readme', 'filesystem/naming/content', 'src/ui', 'tmp/db', 'bin/log']) {
    assert.ok(!portable(`in ${rel} here`).includes(rel), `relative-path-shaped ${rel} scrubbed`);
  }
  // The canonical local hostname code is registry-valid by the machine
  // vocabulary decision, but all hostname-shaped codes remain redacted from
  // portable exports. Grammar-permitted variants stay refused at write time.
  const { portableCode } = await import('../core/view.js');
  assert.ok(rule.validCode('devbox'), 'canonical local machine code is valid at write time');
  assert.equal(portableCode('devbox'), '[invalid code]', 'canonical local machine code is redacted from portable export');
  for (const hostish of ['DEVBOX', 'devbox.', 'devbox-', 'devbox x', 'x devbox', 'devbox_']) {
    assert.ok(!rule.validCode(hostish), `hostname variant reserved at write time: "${hostish}"`);
    assert.equal(portableCode(hostish), '[invalid code]', `hostname variant refused at render: "${hostish}"`);
  }
  assert.equal(portableCode('r&a'), 'r&a', 'grammar-valid codes render unchanged');
  assert.equal(portableCode('op smry'), 'op smry', 'multi-token codes render unchanged');

  // Write-time defence: the code grammar admits real codes and rejects paths.
  assert.ok(rule.validCode('op smry') && rule.validCode('r&a') && rule.validCode('no-con'), 'grammar admits real registry codes');
  for (const bad of ['bad/code', 'bad\\code', '/etc', 'UPPER']) {
    assert.throws(
      () => rule.createEntry(db, { code: bad, expansion: 'x', type: 'expansion' }, { reason: 'r', approvedBy: 'a' }),
      /invalid code/, `createEntry rejects "${bad}"`,
    );
  }

  // Fixture rows: active + retired entries carrying leaks in every field —
  // spaced POSIX and Windows paths included — plus a path-shaped code inserted
  // around the grammar (raw SQL) to prove the export-side code defence.
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status, definition)
    VALUES ('zzt1', 'maps /srv/agent/.claude and C:\\Users\\Jane Doe\\x.md on devbox plus ../.cfg/t/x.md', 'term', 'tail', 'personal', 'active', 'defined at ~/.codex/notes.md and file:///users/owner/Private Notes.txt via http://127.0.0.1:4780/#docs')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt2', 'was /var/lib/thing and /team one two/secret plus short/src of project/.cfg/info/x.md at http://evil.com@localhost:9999/x', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zz/leak', 'path-shaped code fixture', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('devbox', 'hostname-shaped code fixture', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('devbox-', 'hostname-suffix code fixture', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt3', 'kept in C:secret near http://localhost./admin', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt4', 'links https://example.com/docs/page fine', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt15', 'read https://example.com/?f=%2Froot%2Fkey now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt16', 'saw https://example.com/#devbox then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt17', 'runs devbox_backup nightly', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt18', 'get https://example.com/?f=%252Fsrv%252Fkey now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt19', 'got https://example.com/#%2564%2565%2576%2562%256f%2578 then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt20', 'poll https://example.com/?endpoint=10.0.0.2:8080 often', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt21', 'saw https://example.com/#169.254.1.1 once', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt22', 'ping https://example.com/?e=0177.0.0.1 daily', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt23', 'used https://example.com/?e=2130706433 then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status, definition)
    VALUES ('zzt24', 'encoded definition fixture', 'term', 'tail', 'personal', 'active', 'held at %2Froot%2F.ssh%2Fid once')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt25', 'name was %2564%2565%2576%2562%256f%2578 before', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO alias (entry_id, phrase)
    SELECT id, '%2Froot%2Falias' FROM entry WHERE code='zzt24'`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt26', 'from https://example.com/?source=/team/secret daily', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt27', 'held https://example.com/#/arbitrary-root/secret then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt28', 'poll https://example.com/?h=box.local:443 hourly', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt29', 'used https://example.com/?h=svc.internal:8443 then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt30', 'from https://example.com/?source=../team/secret daily', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt31', 'kept https://example.com/#../private/secret then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt32', 'use ssh:box.local now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt33', 'was mailto:owner@example.com then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt34', 'held &#47;root&#47;key once', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt35', 'was ssh&#58;box.local then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt36', 'held &amp#47;root&amp#47;.ssh once', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt37', 'was &amp#x2F;team&amp#x2F;key then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt38', 'use <ssh:box.local> now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt39', 'was <mailto:owner@example.com> then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt40', 'see [open](ssh:box.local) now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt41', 'was [open](file:secret) then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt42', 'shows <img src=ssh:box.local> here', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt43', 'had <a href="/srv/agent/x"> then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt44', 'shows <img src=\`ssh:box.local\`> here', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt45', 'had src=(ssh:box.local) then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt46', 'shows <img src=box.local> here', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt47', 'had href=localhost then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt48', 'shows <img src= devbox> here', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt49', 'had src= intranet then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status, semantics)
    VALUES ('zzt50', 'short-segment fixture', 'directive', 'tail', 'personal', 'active', 'check src/ui and bin/log now')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt51', 'was in tmp/db then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt52', 'held %3Cssh%3Abox.local%3E once', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt53', 'was %26%2347%3Broot%26%2347%3Bsecret then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt54', 'see [open]: devbox now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt55', 'had [ref]: intranet then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status, semantics)
    VALUES ('zzt56', ?, 'directive', 'tail', 'personal', 'active', ?)`).run('has|pipe and\nbreak', 'multi|cell\r\nsemantics');
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt57', ?, 'expansion', 'tail', 'personal', 'retired')`).run('was|piped\nvalue');
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt58', 'held prefix<ssh:box.local> once', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt59', 'was note<file:secret> then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt5', 'reach localhost:4780 for it', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt6', 'was on 127.0.0.1:4780 then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt7', 'ping http://devbox/x now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt8', 'ran http://DEVBOX:4780/x then', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt9', 'used http://api.localhost:4780/x once', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt10', 'try 127.1:4780 now', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt11', 'run \`localhost:9999\` today', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt12', 'held \`file:secret\` once', 'expansion', 'tail', 'personal', 'retired')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('devbox_', 'hostname-underscore code fixture', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt13', 'hit [0:0:0:0:0:0:0:1]:4780 ok', 'expansion', 'tail', 'personal', 'active')`).run();
  db.prepare(`INSERT INTO entry (code, expansion, type, tier, layer, status)
    VALUES ('zzt14', 'was 2130706433 host', 'expansion', 'tail', 'personal', 'retired')`).run();
  try {
    const doc = exportRegistry(db);
    for (const leak of ['/srv/agent/', 'C:\\', 'Jane', 'Doe', '~/.codex', '/var/lib', '/team', 'two/secret', 'short/src', '/media/', '.cfg/', 'zz/leak', 'file:', 'Private', 'Notes.txt', '127.0.0.1', 'localhost', 'evil.com', 'C:secret']) {
      assert.ok(!doc.includes(leak), `export free of ${leak}`);
    }
    // The hostname must not appear ANYWHERE, and no URL of any kind survives.
    assert.ok(!/(?<![a-z0-9])devbox(?![a-z0-9])/i.test(doc), 'export free of the hostname everywhere, underscore boundaries included');
    assert.ok(doc.includes('| zzt4 | links [local path] |'), 'URLs redact — even clean public ones (the no-URL rule)');
    assert.ok(!doc.includes('://'), 'no URL of any scheme survives anywhere in the export');
    assert.ok(doc.includes('| zzt15 | read [local path] |'), 'percent-encoded local path in public-URL query redacted (active row)');
    assert.ok(doc.includes('| zzt16 | saw [local path] |'), 'hostname in public-URL fragment redacted (retired row)');
    assert.ok(doc.includes('runs [this machine]_backup nightly'), 'hostname-derived identifier sanitised in text field');
    assert.ok(!doc.includes('devbox_backup'), 'no hostname-derived identifier survives');
    assert.ok(doc.includes('| zzt18 | get [local path] |'), 'double-encoded local path redacted (active row)');
    assert.ok(doc.includes('| zzt19 | got [local path] |'), 'double-encoded hostname redacted (retired row)');
    assert.ok(!doc.includes('%252F') && !doc.includes('%256c'), 'no double-encoded marker survives');
    assert.ok(doc.includes('| zzt20 | poll [local path] |'), 'private endpoint in public-URL query redacted (active row)');
    assert.ok(doc.includes('| zzt21 | saw [local path] |'), 'link-local endpoint in public-URL fragment redacted (retired row)');
    assert.ok(!doc.includes('10.0.0.2') && !doc.includes('169.254.1.1'), 'no embedded endpoint survives');
    assert.ok(doc.includes('| zzt22 | ping [local path] |'), 'octal loopback in public URL redacted (active row)');
    assert.ok(doc.includes('| zzt23 | used [local path] |'), 'decimal loopback in public URL redacted (retired row)');
    assert.ok(!doc.includes('0177.0.0.1') && !doc.includes('2130706433'), 'no encoded loopback survives');
    assert.ok(!doc.includes('%2Froot') && !doc.includes('%256c'), 'no percent-encoded reference survives in any field (definition + alias + retired expansion)');
    assert.ok(doc.includes('| zzt25 | name was [local path] |'), 'encoded hostname redacted in retired expansion');
    assert.ok(doc.includes('| zzt26 | from [local path] |'), 'rooted query value redacted in active row');
    assert.ok(doc.includes('| zzt27 | held [local path] |'), 'rooted fragment redacted in retired row');
    assert.ok(!doc.includes('/team/secret') && !doc.includes('arbitrary-root'), 'no rooted component value survives');
    assert.ok(doc.includes('| zzt28 | poll [local path] |'), 'special-use host in query redacted (active row)');
    assert.ok(doc.includes('| zzt29 | used [local path] |'), 'internal host in query redacted (retired row)');
    assert.ok(!doc.includes('box.local') && !doc.includes('svc.internal'), 'no special-use host survives');
    assert.ok(doc.includes('| zzt30 | from [local path] |'), 'relative query path redacted (active row)');
    assert.ok(doc.includes('| zzt31 | kept [local path] |'), 'relative fragment path redacted (retired row)');
    assert.ok(!doc.includes('team/secret') && !doc.includes('private/secret'), 'no relative component path survives');
    assert.ok(doc.includes('| zzt32 | use [local path] |'), 'opaque scheme URI redacted (active row)');
    assert.ok(doc.includes('| zzt33 | was [local path] |'), 'opaque scheme URI redacted (retired row)');
    assert.ok(!doc.includes('ssh:') && !doc.includes('mailto:'), 'no opaque URI survives');
    assert.ok(doc.includes('| zzt34 | held [local path] |'), 'HTML-entity path redacted (active row)');
    assert.ok(doc.includes('| zzt35 | was [local path] |'), 'HTML-entity URI redacted (retired row)');
    assert.ok(!doc.includes('&#'), 'no HTML character reference survives');
    assert.ok(doc.includes('| zzt36 | held [local path] |'), 'semicolon-less nested entity redacted (active row)');
    assert.ok(doc.includes('| zzt37 | was [local path] |'), 'semicolon-less nested entity redacted (retired row)');
    assert.ok(!doc.includes('&amp'), 'no legacy entity form survives');
    assert.ok(doc.includes('| r&a |'), 'the single-letter ampersand code r&a still renders');
    assert.ok(doc.includes('| zzt38 | use [local path] |'), 'autolink-framed URI redacted (active row)');
    assert.ok(doc.includes('| zzt39 | was [local path] |'), 'autolink-framed URI redacted (retired row)');
    assert.ok(!doc.includes('<ssh:') && !doc.includes('<mailto:'), 'no autolink URI survives');
    assert.ok(doc.includes('| zzt40 | see [local path] |'), 'Markdown link target redacted (active row)');
    assert.ok(doc.includes('| zzt41 | was [local path] |'), 'Markdown link target redacted (retired row)');
    assert.ok(!doc.includes(']('), 'no Markdown link syntax survives');
    assert.ok(doc.includes('| zzt42 | shows <img [local path] |'), 'HTML attribute URI redacted (active row)');
    assert.ok(doc.includes('| zzt43 | had <a [local path] |'), 'HTML attribute rooted path redacted (retired row)');
    assert.ok(!doc.includes('src=') && !doc.includes('href='), 'no attribute value survives');
    assert.ok(doc.includes('| zzt44 | shows <img [local path] |'), 'backtick-delimited attribute value redacted (active row)');
    assert.ok(doc.includes('| zzt45 | had [local path] |'), 'paren-delimited attribute value redacted (retired row)');
    assert.ok(!/(ssh|file|mailto|tel|custom):/i.test(doc), 'no URI of any probed scheme survives anywhere');
    assert.ok(doc.includes('| zzt46 | shows <img [local path] |'), 'bare-host assignment redacted (active row)');
    assert.ok(doc.includes('| zzt47 | had [local path] |'), 'bare-host assignment redacted (retired row)');
    const fixtureRows = doc.split('\n').filter((l) => l.startsWith('| zz') && !l.includes('zzt56') && !l.includes('zzt57')).join('\n');
    assert.ok(!/=\s*\S/.test(fixtureRows) && !fixtureRows.includes('='), 'no assignment syntax survives in fixture rows, whitespace-separated included');
    assert.ok(doc.includes('| zzt48 | shows <img [local path] |'), 'whitespace-separated attribute value redacted (active row)');
    assert.ok(doc.includes('| zzt49 | had [local path] |'), 'whitespace-separated attribute value redacted (retired row)');
    assert.ok(!doc.includes('devbox') && !doc.includes('intranet'), 'no whitespace-separated value survives');
    assert.ok(!doc.includes('src/ui') && !doc.includes('bin/log') && !doc.includes('tmp/db'), 'no short-segment relative path survives (semantics + retired expansion)');
    assert.ok(doc.includes('| zzt51 | was in [local path] |'), 'short-segment relative path redacted (retired row)');
    assert.ok(doc.includes('| zzt52 | held [local path] |'), 'percent-encoded wrapper URI redacted (active row)');
    assert.ok(doc.includes('| zzt53 | was [local path] |'), 'percent-encoded entity path redacted (retired row)');
    assert.ok(!doc.includes('%3C') && !doc.includes('%26'), 'no percent-encoded wrapper survives');
    assert.ok(doc.includes('| zzt54 | see [local path] |'), 'reference-link destination redacted (active row)');
    assert.ok(doc.includes('| zzt55 | had [local path] |'), 'reference-link destination redacted (retired row)');
    assert.ok(!doc.includes(']:'), 'no reference-link definition syntax survives');
    // Markdown cell integrity: pipes escape, line breaks collapse — one row
    // per entry with the intended cell values, in active and retired tables.
    assert.ok(doc.includes('| zzt56 | has\\|pipe and break | directive: multi\\|cell semantics |'), 'pipe/newline expansion + semantics serialise as one valid row');
    assert.ok(doc.includes('| zzt57 | was\\|piped value |'), 'pipe/newline retired expansion serialises as one valid row');
    const zztLines = doc.split('\n').filter((l) => l.includes('zzt56') || l.includes('zzt57'));
    assert.equal(zztLines.length, 2, 'pipe/newline fixtures occupy exactly one line each');
    assert.ok(doc.includes('| zzt58 | held [local path] |'), 'mid-token autolink URI redacted (active row)');
    assert.ok(doc.includes('| zzt59 | was [local path] |'), 'mid-token autolink URI redacted (retired row)');
    assert.ok(doc.includes('| zzt5 | reach [local path] |'), 'scheme-free authority truncated in active row');
    assert.ok(doc.includes('| zzt6 | was on [local path] |'), 'scheme-free authority truncated in retired row');
    assert.ok(doc.includes('| zzt7 | ping [local path] |'), 'hostname URL truncated in active row');
    assert.ok(doc.includes('| zzt8 | ran [local path] |'), 'hostname URL truncated in retired row');
    assert.ok(doc.includes('| zzt9 | used [local path] |'), '.localhost URL truncated in retired row');
    assert.ok(doc.includes('| zzt10 | try [local path] |'), 'abbreviated loopback truncated in active row');
    assert.ok(!doc.includes('127.1'), 'no abbreviated loopback survives');
    assert.ok(doc.includes('| zzt11 | run [local path] |'), 'backtick-framed authority truncated in active row');
    assert.ok(doc.includes('| zzt12 | held [local path] |'), 'backtick-framed file: ref truncated in retired row');
    assert.ok(doc.includes('| [invalid code] | hostname-underscore code fixture |'), 'devbox_ code refused at render');
    assert.ok(doc.includes('| zzt13 | hit [local path] |'), 'expanded IPv6 authority truncated in active row');
    assert.ok(doc.includes('| zzt14 | was [local path] |'), 'decimal loopback truncated in retired row');
    assert.ok(!doc.includes('2130706433'), 'no numeric loopback encoding survives');
    assert.ok(!/\/\/devbox/i.test(doc), 'no hostname URL survives in any form');
    assert.ok(doc.includes('| zzt2 | was [local path]'), 'retired row rendered sanitised');
    assert.ok(doc.includes('| [invalid code] | path-shaped code fixture |'), 'path-shaped code refused at render');
    assert.ok(doc.includes('| [invalid code] | [machine-local entry] |'), 'hostname-shaped code is a content-redacted portable row');
    assert.ok(!doc.includes('hostname-shaped code fixture') && !doc.includes('hostname-suffix code fixture'), 'hostname-coded entry content never reaches portable export');
  } finally {
    db.prepare(`DELETE FROM alias WHERE phrase = '%2Froot%2Falias'`).run();
    db.prepare(`DELETE FROM entry WHERE code LIKE 'zzt%' OR code IN ('zz/leak','devbox','devbox-','devbox_')`).run();
  }
});

test('registry export button — UI wiring pinned to the export contract', async () => {
  const { readFileSync } = await import('node:fs');
  const { join: pjoin, dirname: pdir } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = pdir(fileURLToPath(import.meta.url));
  const src = readFileSync(pjoin(here, '..', '..', 'ui', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /downloadExport\(exportFormat, portableChecked, notify\)/, 'toolbar wires the download handler with the selected format, audience, and the flash notifier');
  assert.match(src, /fetch\(`\/api\/export\?\$\{qs\.toString\(\)\}`\)/, 'handler fetches the export route with format and audience on the query string');
  assert.match(src, /⬇ Export/, 'Export button rendered in the toolbar');
  // The filename is the core's, read from content-disposition. A second
  // implementation in the client is how the two drift apart across a date
  // boundary, so the client must NOT recompute it.
  assert.match(src, /content-disposition/, 'download takes its filename from the response header');
  assert.ok(!/short-registry-\$\{stamp\}/.test(src), 'client no longer recomputes the export filename');
  assert.match(src, /disabled=\{markdownSelected\}/, 'the portable toggle is disabled for markdown');
  assert.match(src, /notify\(`export failed: /, 'download failures surface through the notification bar');
});

test('corpus attribution — alone-position codes count only whole-message uses', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const claudeDir = join(scratch, 'corpus-claude', 'proj');
  mkdirSync(claudeDir, { recursive: true });
  const msg = (text: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-08-20T10:00:00Z', message: { role: 'user', content: text } });
  // "i" appears inline in two messages (English) and standalone once (the code);
  // "ts" appears inline twice (sentence-position codes count inline).
  writeFileSync(join(claudeDir, 's.jsonl'), [
    msg('i want the ts checked'), msg('can i see the ts result'), msg('i'), msg('d'),
  ].join('\n'));
  process.env.SHORT_CORPUS_CLAUDE = join(scratch, 'corpus-claude');
  process.env.SHORT_CORPUS_CODEX = join(scratch, 'corpus-codex-none');
  const { runCorpus } = await import('../core/corpus.js');
  const result = await runCorpus(db);
  assert.equal(result.messages, 4);
  const corpusUsage = (code: string) =>
    (db.prepare(
      `SELECT COALESCE(SUM(count),0) AS n FROM usage u JOIN entry e ON e.id=u.entry_id
       WHERE e.code = ? AND u.source_tool = 'corpus'`
    ).get(code) as { n: number }).n;
  assert.equal(corpusUsage('i'), 1, 'premium i counts only its standalone message');
  assert.equal(corpusUsage('d'), 1, 'premium d counts its standalone message');
  assert.equal(corpusUsage('ts'), 2, 'sentence-position ts counts inline uses');
});

test('corpus privacy gate — digit/entropy tokens never persist, wrappers rejected', async () => {
  const { isPersistableTerm } = await import('../core/corpus.js');
  assert.equal(isPersistableTerm('workspace'), true, 'closed compound of dictionary words passes');
  // FAKE key-shaped token: proves key-like strings never persist.
  assert.equal(isPersistableTerm('sk-abc123xyz'), false, 'digit-bearing (key-like) rejected');
  assert.equal(isPersistableTerm('b4'), false, 'digit tokens never persist as aggregates');
  assert.equal(isPersistableTerm('aabbccddeeffgghhiijj'), false, 'long random-ish rejected');
  assert.equal(isPersistableTerm('aaaaa'), false, 'repeat noise rejected');
  // fixture: a message with a lowercase secret-like token + a wrapper message
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const dir = join(scratch, 'corpus-priv', 'proj');
  mkdirSync(dir, { recursive: true });
  const msg = (text: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-08-21T10:00:00Z', message: { role: 'user', content: text } });
  writeFileSync(join(dir, 's.jsonl'), [
    msg('use apikey9912x for the srv and the srv again'),
    msg('Caveat: The messages below were generated'),
    msg('Startup Context: auto-ingested /srv/agent/.codex/AGENTS.md'),
  ].join('\n'));
  process.env.SHORT_CORPUS_CLAUDE = join(scratch, 'corpus-priv');
  process.env.SHORT_CORPUS_CODEX = join(scratch, 'corpus-none');
  const { runCorpus } = await import('../core/corpus.js');
  const r = await runCorpus(db);
  assert.equal(r.messages, 1, 'wrapper + template messages filtered out');
  const persisted = db.prepare(`SELECT COUNT(*) AS n FROM corpus_term WHERE term LIKE '%9912%' OR term LIKE '%ingested%'`).get() as { n: number };
  assert.equal(persisted.n, 0, 'key-like and template tokens never persisted');
});

test('corpus denylist — owner-listed names and project ids, credential words, template vocab never persist', async () => {
  // Names and project identifiers are owner-specific, so they come from the
  // state directory's corpus-denylist.txt; it can also deny a word the
  // built-in intent vocabulary would otherwise approve (`deploy` here).
  const { mkdirSync, writeFileSync } = await import('node:fs');
  writeFileSync(join(scratch, 'corpus-denylist.txt'), '# names and projects\nalice\nacmecorp\nDeploy\n');
  const { isPersistableTerm } = await import('../core/corpus.js');
  for (const banned of ['alice', 'acmecorp', 'deploy', 'password', 'secret', 'credential', 'startup', 'claude']) {
    assert.equal(isPersistableTerm(banned), false, `${banned} must never persist`);
  }
  assert.equal(isPersistableTerm('request'), true, 'ordinary intent vocabulary still persists');
  // fixture ingestion: a message carrying denied terms leaves no trace of them
  const dir = join(scratch, 'corpus-deny', 'proj');
  mkdirSync(dir, { recursive: true });
  const msg = (text: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-08-22T10:00:00Z', message: { role: 'user', content: text } });
  writeFileSync(join(dir, 's.jsonl'), [
    msg('alice needs the acmecorp password reset before the deploy request'),
    msg('alice needs the acmecorp password reset before the deploy request'),
  ].join('\n'));
  process.env.SHORT_CORPUS_CLAUDE = join(scratch, 'corpus-deny');
  process.env.SHORT_CORPUS_CODEX = join(scratch, 'corpus-none');
  const { runCorpus } = await import('../core/corpus.js');
  await runCorpus(db);
  const leaked = db.prepare(
    `SELECT COUNT(*) AS n FROM corpus_term WHERE term IN ('alice','acmecorp','password','deploy')`
  ).get() as { n: number };
  assert.equal(leaked.n, 0, 'denied terms absent from persisted aggregates');
  const kept = db.prepare(`SELECT COUNT(*) AS n FROM corpus_term WHERE term = 'request'`).get() as { n: number };
  assert.ok(kept.n > 0, 'ordinary vocabulary from the same message still aggregates');
  writeFileSync(join(scratch, 'corpus-denylist.txt'), '');   // later suites see the built-in list only
});

// NTFS has no mode bits. On Windows the same property — only the owner, SYSTEM
// and Administrators reach the registry — must come from the state directory's
// ACL, not from anything done at open time. Asserting a mode there would pass
// or fail on noise.
test('DB files are owner-only after open', posixOnly, async () => {
  const { statSync, existsSync } = await import('node:fs');
  const dbPath = process.env.SHORT_DB!;
  const mode = (p: string) => statSync(p).mode & 0o777;
  assert.equal(mode(join(dbPath, '..')), 0o700, 'DB directory is 700');
  assert.equal(mode(dbPath), 0o600, 'short.db is 600');
  for (const s of ['-wal', '-shm']) {
    if (existsSync(dbPath + s)) assert.equal(mode(dbPath + s), 0o600, `sidecar ${s} is 600`);
  }
});

test('optimiser — four CONSECUTIVE calendar weeks required, year boundary adjacent', async () => {
  const { isoWeekIndex, hasConsecutiveRecentWeeks, runOptimiser } = await import('../core/optimiser.js');
  assert.equal(isoWeekIndex('2026-W02')! - isoWeekIndex('2026-W01')!, 1);
  assert.equal(isoWeekIndex('2026-W01')! - isoWeekIndex('2025-W52')!, 1, 'year boundary is adjacent');
  assert.equal(hasConsecutiveRecentWeeks(['2026-W01', '2026-W03', '2026-W05', '2026-W07'], 4), false, 'gapped weeks fail');
  assert.equal(hasConsecutiveRecentWeeks(['2025-W51', '2025-W52', '2026-W01', '2026-W02'], 4), true, 'consecutive across year passes');
  // integration: gapped synthetic term must NOT propose; consecutive one must
  const run = db.prepare(`INSERT INTO corpus_run (started_at, finished_at, message_count) VALUES ('t','t',0)`).run();
  const runId = Number(run.lastInsertRowid);
  const ins = db.prepare(`INSERT INTO corpus_term (term, week, count, run_id) VALUES (?, ?, ?, ?)`);
  for (const w of ['2026-W20', '2026-W22', '2026-W24', '2026-W26']) ins.run('gappedwordzz', w, 30, runId);
  for (const w of ['2026-W23', '2026-W24', '2026-W25', '2026-W26']) ins.run('steadywordzz', w, 30, runId);
  const result = runOptimiser(db);
  const codes = result.proposed.map((p) => p.term);
  assert.ok(!codes.includes('gappedwordzz'), 'gapped term not proposed');
  assert.ok(codes.includes('steadywordzz'), 'consecutive term proposed');
});

test('benchmark matching — token-exact m2c, strict c2m agreement', async () => {
  const { agrees, m2cMatch } = await import('../core/benchmark.js');
  assert.equal(m2cMatch('done', 'd'), false, 'substring never satisfies meaning→code');
  assert.equal(m2cMatch('`d`', 'd'), true, 'exact token (punctuation stripped) matches');
  assert.equal(m2cMatch('use ws for that', 'ws'), true);
  assert.equal(m2cMatch('wsdl', 'ws'), false);
  assert.equal(m2cMatch('op smry', 'op smry'), true, 'multi-token code matches as contiguous sequence');
  assert.equal(m2cMatch('I would use "op smry" here', 'op smry'), true);
  assert.equal(m2cMatch('noop smry', 'op smry'), false, 'no substring across token boundary');
  assert.equal(m2cMatch('op smrything', 'op smry'), false);
  assert.equal(m2cMatch('op and later smry', 'op smry'), false, 'non-contiguous tokens rejected');
  assert.equal(agrees('status bar', 'latest status of things'), false, 'half-overlap is not agreement');
  assert.equal(agrees('Output summary.', 'output summary of this chat'), true, 'contained paraphrase agrees');
  assert.equal(agrees('operation summary', 'output summary of this chat'), false, 'divergent content word is not a subset');
  assert.equal(agrees('the latest status of your things', 'latest status of things'), true);
  assert.equal(agrees('Workspace (a working area)', 'workspace'), true);
  assert.equal(agrees('WebSocket protocol', 'workspace'), false);
});

test('benchmark classing — X needs consistent competitor; flips and frame failures break A', async () => {
  const { classify, sameCompetingMeaning, pickCompetingMeaning } = await import('../core/benchmark.js');
  assert.equal(sameCompetingMeaning('WebSocket protocol', 'the WebSocket protocol'), true, 'containment is equivalence');
  assert.equal(sameCompetingMeaning('database migration', 'database migration'), true);
  assert.equal(sameCompetingMeaning('WebSocket protocol', 'latitude value'), false);
  assert.equal(sameCompetingMeaning('workspace folder', 'workspace configuration'), false, 'one shared word is not the same meaning');
  assert.equal(sameCompetingMeaning('database migration', 'database backup'), false);
  assert.equal(sameCompetingMeaning('Latitude (geographic coordinate)', 'latitude value'), false, 'strict: single shared word no longer qualifies — X harder to reach, never easier');
  const base = { c2m: false, c2mBoth: false, m2c: false, errored: false, flipped: null };
  const good = { c2m: true, c2mBoth: true, m2c: true, conflicting: false, errored: false, flipped: false };
  assert.equal(classify([{ ...base, conflicting: true, advRequired: false }]), 'X', 'standard-tier code: consistent competitor → X (no adversarial required)');
  assert.equal(classify([{ ...base, conflicting: true, advRequired: true, flipped: true }]), 'X', 'premium/scarce: confirmed flip → X');
  assert.equal(classify([{ ...base, conflicting: true, advRequired: true, flipped: null }]), 'D', 'premium/scarce: errored/absent adversarial can NEVER poison — not X');
  assert.equal(classify([{ ...base, conflicting: true, flipped: false }]), 'D', 'adversarial survival vetoes X');
  assert.equal(classify([good, good]), 'A');
  assert.equal(classify([{ ...good, flipped: true }, good]), 'B', 'adversarial flip demotes A to B');
  assert.equal(classify([{ ...good, c2mBoth: false }, good]), 'B', 'one failed context frame cannot yield A');
  assert.equal(classify([{ ...base, conflicting: false, errored: true }]), null, 'all-error → no class at all, never D or X');
  assert.equal(classify([good, { ...base, conflicting: false, errored: true }]), 'C', 'one good model + one errored model caps at C — A/B need complete cross-model evidence');
  // X detection is length-independent: a 4+ char code with a consistent strong
  // competitor is conflicting (adversarial remains required only for <=2-char)
  const { hasDominantCompetitor } = await import('../core/benchmark.js');
  assert.equal(hasDominantCompetitor('Terraform configuration file', 'terraform configuration', false, false), true, '4+ char code consistent competitor detected');
  assert.equal(classify([{ ...base, conflicting: true, advRequired: false }, { ...base, conflicting: true, advRequired: false }]), 'X', '4+ char consistent competitor → X without adversarial');
  // an X-classed code is blocked from assignment by the collision guard
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class) VALUES ('qwrt', 'quartet (dominant native meaning)', 'aggregate', 'both', 'derived class X', 'X')`).run();
  assert.throws(
    () => rule.createEntry(db, { code: 'qwrt', expansion: 'test meaning', type: 'expansion' }, { reason: 't', approvedBy: 't' }),
    /collision guard/,
    'X classification prevents assignment',
  );
  // adversarial competitor selection: never the intended meaning
  assert.equal(pickCompetingMeaning('Latitude', 'latest status of things', false, true), 'Latitude', 'disagreeing frame answer is the competitor');
  assert.equal(pickCompetingMeaning('latest status', 'latest status', true, true), null, 'both frames agreeing → competitor must be elicited, never the intended meaning');
  assert.equal(pickCompetingMeaning('probe-error: x', 'latest status', false, true), null, 'errors are not competitors');
});

test('corpus allowlist — unknown names cannot persist by construction', async () => {
  const { isPersistableTerm } = await import('../core/corpus.js');
  assert.equal(isPersistableTerm('qorvax'), false, 'unlisted invented name blocked');
  assert.equal(isPersistableTerm('meridianclientco'), false, 'unknown client-ish name blocked');
  assert.equal(isPersistableTerm('meridian'), false, 'lowercase dictionary-word company name blocked — not approved intent vocabulary');
  assert.equal(isPersistableTerm('acme'), false, 'company-name English word blocked');
  assert.equal(isPersistableTerm('amazon'), false);
  assert.equal(isPersistableTerm('request'), true, 'approved intent vocabulary persists');
  assert.equal(isPersistableTerm('workspace'), true);
  // fixture: an unlisted name typed repeatedly still never lands in corpus_term
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const dir = join(scratch, 'corpus-allow', 'proj');
  mkdirSync(dir, { recursive: true });
  const msg = (text: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-08-23T10:00:00Z', message: { role: 'user', content: text } });
  writeFileSync(join(dir, 's.jsonl'), [
    msg('ask qorvax about the request'), msg('qorvax replied to the request'),
    msg('meridian sent the request'), msg('meridian wants the request updated'),
  ].join('\n'));
  process.env.SHORT_CORPUS_CLAUDE = join(scratch, 'corpus-allow');
  process.env.SHORT_CORPUS_CODEX = join(scratch, 'corpus-none');
  const { runCorpus } = await import('../core/corpus.js');
  await runCorpus(db);
  const leaked = db.prepare(`SELECT COUNT(*) AS n FROM corpus_term WHERE term IN ('qorvax','meridian')`).get() as { n: number };
  assert.equal(leaked.n, 0, 'neither invented nor dictionary-word names persist');
  const kept = db.prepare(`SELECT COUNT(*) AS n FROM corpus_term WHERE term = 'request'`).get() as { n: number };
  assert.ok(kept.n > 0);
});

test('corpus retroactive redaction — policy change purges historical rows', async () => {
  // simulate a term persisted under an older, looser policy
  const run = db.prepare(`INSERT INTO corpus_run (started_at, finished_at, message_count) VALUES ('t','t',0)`).run();
  db.prepare(`INSERT INTO corpus_term (term, week, count, run_id) VALUES ('meridian', '2026-W30', 5, ?)`).run(Number(run.lastInsertRowid));
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM corpus_term WHERE term='meridian'`).get() as { n: number }).n, 1);
  const { runCorpus } = await import('../core/corpus.js');
  process.env.SHORT_CORPUS_CLAUDE = join(scratch, 'nonexistent-a');
  process.env.SHORT_CORPUS_CODEX = join(scratch, 'nonexistent-b');
  await runCorpus(db);   // current policy sweeps ALL retained rows
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM corpus_term WHERE term='meridian'`).get() as { n: number }).n,
    0, 'historical row disallowed by current policy is purged',
  );
});

// win32 skip, and the reason matters more than usual. The fake CLIs below are a
// `#!/bin/sh` script placed on PATH as `codex` and `claude`. On Windows none of
// that holds: there is no shebang execution, the PATH separator is `;`, and
// CreateProcess (which is what spawn uses without a shell) resolves only `.exe`,
// never a `.cmd` shim — so the probes would find the owner's REAL codex/claude on
// PATH and spend real model tokens (observed once: 107 s and class B from live
// models). Windows benchmark behaviour needs a real probe, not this test.
test('benchmark run() — failed subprocess output is never evidence', posixOnly, async () => {
  const { runBenchmark } = await import('../core/benchmark.js');
  const { resolveProbeSource } = await import('../core/probe.js');
  // Point both CLIs at a command that prints then fails: probes must reject,
  // and with no usable answer from any model the run is refused — no class
  // (not even D) and no row is stored, because nothing was measured.
  const { writeFileSync, chmodSync } = await import('node:fs');
  const fake = join(scratch, 'fake-cli');
  writeFileSync(fake, '#!/bin/sh\necho "workspace"\nexit 3\n');
  chmodSync(fake, 0o755);
  const origPath = process.env.PATH;
  const binDir = join(scratch, 'fakebin');
  const { mkdirSync, copyFileSync } = await import('node:fs');
  mkdirSync(binDir, { recursive: true });
  copyFileSync(fake, join(binDir, 'codex'));
  copyFileSync(fake, join(binDir, 'claude'));
  chmodSync(join(binDir, 'codex'), 0o755);
  chmodSync(join(binDir, 'claude'), 0o755);
  process.env.PATH = `${binDir}:${origPath}`;
  try {
    const source = await resolveProbeSource();
    assert.equal(source.kind, 'live', 'the fake CLIs on PATH make the live source available');
    const { BenchmarkError } = await import('../core/probe.js');
    const rowsBefore = (db.prepare('SELECT COUNT(*) AS n FROM benchmark').get() as { n: number }).n;
    await assert.rejects(
      runBenchmark(db, source, { codes: ['ws'] }),
      (e: unknown) => e instanceof BenchmarkError && e.kind === 'no_usable_answer'
        && /^no usable answer: every model's probes failed for ws \(first error: probe-error: Error: exit 3/.test(e.message),
      'failing CLIs (non-zero exit) are refused — their stdout is not evidence and no class is invented',
    );
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM benchmark').get() as { n: number }).n, rowsBefore,
      'nothing was stored: no probe row, no aggregate, no class');
  } finally {
    process.env.PATH = origPath;
  }
});

test('candidate ratification — atomic, benchmark-evidence-gated, X blocked', async () => {
  const { decideCandidate } = await import('../core/api.js');
  const insCand = db.prepare(`INSERT INTO candidate (meaning, candidate_code, status) VALUES (?, ?, 'proposed')`);
  const candStatus = (id: number) => (db.prepare(`SELECT status FROM candidate WHERE id = ?`).get(id) as { status: string }).status;
  // 1. no benchmark evidence → ratification refused; evidence for the SAME code
  //    under a DIFFERENT meaning does not qualify either
  const noEvidence = Number(insCand.run('sideways glance', 'sdgl').lastInsertRowid);
  assert.throws(() => decideCandidate(db, noEvidence, 'ratified', 'test'), /requires benchmark evidence/);
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class) VALUES ('sdgl','some other meaning','aggregate','both','derived class B','B')`).run();
  assert.throws(() => decideCandidate(db, noEvidence, 'ratified', 'test'), /requires benchmark evidence/, 'different-meaning evidence rejected');
  assert.equal(candStatus(noEvidence), 'proposed');
  // 2. class X evidence for the exact pair → blocked
  const xCand = Number(insCand.run('quartz timer', 'qzt').lastInsertRowid);
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class) VALUES ('qzt','quartz timer','aggregate','both','derived class X','X')`).run();
  assert.throws(() => decideCandidate(db, xCand, 'ratified', 'test'), /class X/);
  assert.equal(candStatus(xCand), 'proposed');
  // 3. collision during ratification rolls back the status change atomically
  const collide = Number(insCand.run('workspace two', 'ws').lastInsertRowid);
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class) VALUES ('ws','workspace two','aggregate','both','derived class B','B')`).run();
  assert.throws(() => decideCandidate(db, collide, 'ratified', 'test'), /collision guard/);
  assert.equal(candStatus(collide), 'proposed', 'failed ratification leaves candidate proposed');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM entry WHERE expansion='workspace two'`).get() && (db.prepare(`SELECT COUNT(*) AS n FROM entry WHERE expansion='workspace two'`).get() as { n: number }).n, 0, 'no entry created');
  // 4. non-X evidence ratifies and creates the entry
  const good = Number(insCand.run('gleaming widget', 'glwdg').lastInsertRowid);
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class) VALUES ('glwdg','gleaming widget','aggregate','both','derived class D','D')`).run();
  const entry = decideCandidate(db, good, 'ratified', 'test');
  assert.equal(entry?.code, 'glwdg');
  assert.equal(candStatus(good), 'ratified');
  // 5. a superseded X no longer blocks: a newer non-X aggregate is authoritative
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class, tested_at) VALUES ('zzx','old poison','aggregate','both','derived class X','X','2026-08-27')`).run();
  db.prepare(`INSERT INTO benchmark (code, candidate_meaning, model, direction, result, class, tested_at) VALUES ('zzx','fresh meaning','aggregate','both','derived class D','D','2026-08-28')`).run();
  assert.equal(rule.latestClass(db, 'zzx'), 'D', 'latest aggregate is deterministic and authoritative');
  assert.ok(!rule.collisionGuard(db, 'zzx').some((c) => c.class === 'X'), 'corrected re-benchmark unblocks the code');
});

test('corpus attribution — multi-token code counts as phrase, components not double-counted', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const dir = join(scratch, 'corpus-phrase', 'proj');
  mkdirSync(dir, { recursive: true });
  const msg = (text: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-08-24T10:00:00Z', message: { role: 'user', content: text } });
  writeFileSync(join(dir, 's.jsonl'), [
    msg('op smry when finished'), msg('op smry again please'),
    msg('noop smry is different'), msg('an op smrything variant'),
  ].join('\n'));
  process.env.SHORT_CORPUS_CLAUDE = join(scratch, 'corpus-phrase');
  process.env.SHORT_CORPUS_CODEX = join(scratch, 'corpus-none');
  const { runCorpus } = await import('../core/corpus.js');
  await runCorpus(db);
  const corpusUsage = (code: string) =>
    (db.prepare(
      `SELECT COALESCE(SUM(count),0) AS n FROM usage u JOIN entry e ON e.id=u.entry_id
       WHERE e.code = ? AND u.source_tool = 'corpus'`
    ).get(code) as { n: number }).n;
  assert.equal(corpusUsage('op smry'), 2, 'phrase counted per message; noop smry / op smrything excluded by boundaries');
  // 'op' appears as a standalone token only in the 'op smrything' message (a
  // genuine op use); the two 'op smry' messages must NOT double-count it.
  assert.equal(corpusUsage('op'), 1, 'component token counted only where it is not part of the phrase');
});

test('forced reseed snapshots the DB before wiping', async () => {
  const { runSeed: reseed } = await import('../core/seed.js');
  const result = reseed(true);
  assert.ok(result.backup, 'backup path returned');
  const { Db } = await import('../core/sqlite.js');
  const bak = new Db(result.backup!, { readOnly: true });
  const n = (bak.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n;
  bak.close();
  assert.ok(n > 0, 'backup contains the pre-reseed registry');
});

test('database backup — verified snapshot, retention, failures, lock, and live-path refusal', async () => {
  const { cpSync, mkdirSync, readdirSync, statSync, writeFileSync } = await import('node:fs');
  const { Db } = await import('../core/sqlite.js');
  const backup = await import('../core/backup.js');

  // The public owner route refuses the test database: only the canonical live
  // path is permitted outside an explicit isolated caller such as this test.
  assert.throws(() => backup.backupLiveDatabase(db), /not canonical/);

  const target = join(scratch, 'backup-proof', 'backup.db');
  const made = backup.createDatabaseBackup(db, { dbPath: target });
  // Separator-agnostic: the snapshot lands in a `bk` directory beside the
  // database on both seats, and only the separator differs.
  assert.match(made.path, /[/\\]bk[/\\]short-\d{6}-\d{6}\.db$/);
  if (!posixOnly.skip) assert.equal(statSync(made.path).mode & 0o777, 0o600);
  const restored = join(scratch, 'restored.db');
  cpSync(made.path, restored);
  const copy = new Db(restored, { readOnly: true });
  const sourceEntries = (db.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n;
  const restoredEntries = (copy.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n;
  assert.equal(restoredEntries, sourceEntries, 'the snapshot restores the full entry set');
  assert.ok(copy.prepare(`SELECT 1 FROM entry WHERE code='bk'`).get(), 'a known code survives restoration');
  copy.close();

  const retentionTarget = join(scratch, 'backup-retention', 'backup.db');
  const retentionDir = backup.backupDirectoryFor(retentionTarget);
  mkdirSync(retentionDir, { recursive: true });
  for (let i = 1; i <= 20; i++) {
    writeFileSync(join(retentionDir, `short-240101-${String(i).padStart(6, '0')}.db`), 'old');
  }
  const retained = backup.createDatabaseBackup(db, { dbPath: retentionTarget });
  const kept = readdirSync(retentionDir).filter((n) => /^short-\d{6}-\d{6}\.db$/.test(n)).sort();
  assert.equal(retained.removed, 7, '21 snapshots reduce to the newest 14');
  assert.equal(kept.length, 14);
  assert.ok(!kept.includes('short-240101-000001.db'));
  assert.ok(kept.includes(retained.path.split(/[/\\]/).at(-1)!));

  const failedTarget = join(scratch, 'backup-failure', 'backup.db');
  const failedDir = backup.backupDirectoryFor(failedTarget);
  assert.throws(
    () => backup.createDatabaseBackup(db, {
      dbPath: failedTarget,
      hook: { afterSnapshot: (path) => writeFileSync(path, 'not a SQLite database') },
    }),
    /short backup failed/,
  );
  assert.equal(readdirSync(failedDir).filter((n) => n.endsWith('.db')).length, 0, 'failed snapshot was removed');

  const lockTarget = join(scratch, 'backup-lock', 'backup.db');
  assert.throws(
    () => backup.withBackupLock(lockTarget, () => backup.createDatabaseBackup(db, { dbPath: lockTarget })),
    /already running/,
  );
});

test('lifecycle confirmation is byte-exact — padded/cased values are rejected and change nothing', async () => {
  const auth = { reason: 'confirmation exactness regression', approvedBy: 'test' };
  const statusOf = (code: string) =>
    (db.prepare(`SELECT status FROM entry WHERE code = ?`).get(code) as { status: string }).status;
  const versionOf = (code: string) =>
    (db.prepare(`SELECT version FROM entry WHERE code = ?`).get(code) as { version: number }).version;
  const logRows = () => (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;

  const before = { status: statusOf('ws'), version: versionOf('ws'), log: logRows() };

  // Every value that is not the stored code byte-for-byte must be refused.
  // Whitespace padding is the case a trimming guard would have let through.
  for (const confirm of [' ws', 'ws ', ' ws ', '\tws', 'ws\n', 'WS', 'Ws', 'w s']) {
    assert.throws(
      () => lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'ws', confirm }),
      (err: unknown) => (err as { kind: string }).kind === 'confirmation_mismatch',
      `confirm ${JSON.stringify(confirm)} must be rejected as a mismatch`,
    );
  }
  // Blank and whitespace-only report as missing rather than mismatched.
  for (const confirm of ['', '   ', '\t']) {
    assert.throws(
      () => lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'ws', confirm }),
      (err: unknown) => (err as { kind: string }).kind === 'confirmation_required',
    );
  }

  // State invariance: nothing was written by any rejected attempt.
  assert.equal(statusOf('ws'), before.status, 'status unchanged after rejected confirmations');
  assert.equal(versionOf('ws'), before.version, 'version unchanged after rejected confirmations');
  assert.equal(logRows(), before.log, 'no change_log row written by a rejected confirmation');

  // The exact code still works, over the HTTP transport clients actually use.
  const res = await fetch(`${process.env.SHORT_URL}/api/entry/ws/lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retire', reason: 'exactness regression', approved_by: 'test', confirm: 'ws' }),
  });
  assert.equal(res.status, 200);
  assert.equal(statusOf('ws'), 'retired');
  // Restore so later tests see the seeded state.
  lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'ws', confirm: 'ws' });
  assert.equal(statusOf('ws'), 'active');
});

test('lifecycle transitions — reserved/candidate cannot be laundered active; class-X restore refused', async () => {
  const auth = { reason: 'transition validity regression', approvedBy: 'test' };
  const row = (code: string) =>
    db.prepare(`SELECT status, version FROM entry WHERE code = ?`).get(code) as { status: string; version: number };
  const logRows = () => (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;

  // `y` is seeded reserved ("yes / why — ambiguous, do not assign"). The reserved
  // row IS the block, so retire+restore must not be able to activate it.
  const reserved = row('y');
  assert.equal(reserved.status, 'reserved', 'fixture: y is reserved');
  const logBefore = logRows();
  assert.throws(
    () => lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'y', confirm: 'y' }),
    (e: unknown) => (e as { kind: string }).kind === 'invalid_transition',
    'retiring a reserved entry must be refused',
  );
  assert.deepEqual(row('y'), reserved, 'reserved entry unchanged after refused retire');
  assert.equal(logRows(), logBefore, 'no audit row written by a refused transition');

  // Every non-active status is refused, not just reserved.
  db.prepare(`UPDATE entry SET status='candidate' WHERE code='qqcand'`).run();   // no-op if absent
  const madeCandidate = rule.createEntry(
    db, { code: 'qzt', expansion: 'transition fixture', type: 'expansion', status: 'candidate' }, auth,
  );
  assert.equal(madeCandidate.status, 'candidate');
  assert.throws(
    () => lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'qzt', confirm: 'qzt' }),
    (e: unknown) => (e as { kind: string }).kind === 'invalid_transition',
    'retiring a candidate entry must be refused',
  );
  assert.equal(row('qzt').status, 'candidate');

  // Restore must refuse a code whose CURRENT benchmark class is X. The seed
  // retires exactly the poisoned natives, so this is a live shape, not a fixture.
  for (const poisoned of ['n', 'cos', 'utc']) {
    const before = row(poisoned);
    assert.equal(before.status, 'retired', `fixture: ${poisoned} is retired`);
    assert.equal(rule.latestClass(db, poisoned), 'X', `fixture: ${poisoned} is class X`);
    assert.throws(
      () => lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: poisoned, confirm: poisoned }),
      (e: unknown) => (e as { kind: string }).kind === 'invalid_transition',
      `restoring class-X ${poisoned} must be refused`,
    );
    assert.deepEqual(row(poisoned), before, `${poisoned} unchanged after refused restore`);
  }

  // The refusals are enforced by the core, so every transport inherits them.
  const post = (code: string, body: Record<string, unknown>) =>
    fetch(`${process.env.SHORT_URL}/api/entry/${code}/lifecycle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'transport regression', approved_by: 'test', ...body }),
    });
  const httpRetire = await post('y', { action: 'retire', confirm: 'y' });
  assert.equal(httpRetire.status, 409, 'HTTP surfaces an invalid transition as 409, not 400');
  assert.equal((await httpRetire.json() as { kind: string }).kind, 'invalid_transition');
  const httpRestore = await post('utc', { action: 'restore', confirm: 'utc' });
  assert.equal(httpRestore.status, 409);
  assert.deepEqual(row('y').status, 'reserved');
  assert.deepEqual(row('utc').status, 'retired');

  // Cleanup: remove the candidate fixture through the audited lifecycle path.
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'qzt', confirm: 'qzt' });
});

test('no raw writer — an existing entry cannot be mutated outside the lifecycle guards', async () => {
  const auth = { reason: 'containment regression', approvedBy: 'test' };
  const statusOf = (code: string) =>
    (db.prepare(`SELECT status FROM entry WHERE code = ?`).get(code) as { status: string }).status;

  // 1. No core module exports anything that can change an existing entry.
  //    Creation (`createEntry`) is a different contract with its own guards;
  //    what must not exist is a way to EDIT or RE-STATUS a row without going
  //    through applyLifecycle's confirmation, transition and version checks.
  const ruleMod = await import('../core/rule.js') as Record<string, unknown>;
  const apiMod = await import('../core/api.js') as Record<string, unknown>;
  const lifeMod = await import('../core/lifecycle.js') as Record<string, unknown>;
  for (const banned of ['updateEntry', 'patchEntry', 'setStatus', 'writeContent']) {
    assert.equal(ruleMod[banned], undefined, `rule.js must not export ${banned}`);
    assert.equal(apiMod[banned], undefined, `api.js must not export ${banned}`);
    assert.equal(lifeMod[banned], undefined, `lifecycle.js must not export ${banned} — the writers stay private`);
  }

  // 2. Structurally: lifecycle.js owns runtime entry mutation. db.js has one
  //    migration-only backfill for the stable sync_id introduced after the
  //    original schema; it may assign that column and nothing else. Checked
  //    against the COMPILED output, because types vanish at runtime.
  const { readdirSync } = await import('node:fs');
  const coreDir = new URL('../core/', import.meta.url);
  const writers: string[] = [];
  for (const file of readdirSync(coreDir).filter((f) => f.endsWith('.js'))) {
    const src = readFileSync(new URL(file, coreDir), 'utf8');
    if (/UPDATE entry SET/i.test(src)) writers.push(file);
  }
  assert.deepEqual(writers, ['db.js', 'lifecycle.js'],
    `only db.js migration and lifecycle.js may write to an existing entry; found writers in: ${writers.join(', ')}`);
  const dbSrc = readFileSync(new URL('../core/db.js', import.meta.url), 'utf8');
  const dbWrites = dbSrc.match(/UPDATE entry SET[^'"`]+/gi) ?? [];
  assert.deepEqual(dbWrites, ['UPDATE entry SET sync_id = ? WHERE id = ?'],
    'db.js may only backfill the stable sync identity during migration');
  const lifeSrc = readFileSync(new URL('../core/lifecycle.js', import.meta.url), 'utf8');
  for (const fn of ['writeContent', 'setStatus']) {
    assert.match(lifeSrc, new RegExp(`function ${fn}`), `lifecycle owns a ${fn} writer`);
    assert.ok(!new RegExp(`export[^\\n]*\\b${fn}\\b`).test(lifeSrc), `${fn} must stay module-private`);
  }

  // 3. Behaviourally: an in-process caller with full module access still cannot
  //    edit without its observed version. This is the property the structural
  //    checks exist to protect, asserted directly.
  const before = db.prepare(`SELECT expansion, version FROM entry WHERE code='y'`).get() as { expansion: string; version: number };
  assert.equal(statusOf('y'), 'reserved', 'fixture: y is reserved');
  for (const bad of [{}, { confirm: '' }, { confirm: 'Y' }, { confirm: ' y' }]) {
    assert.throws(
      () => lifecycle.applyLifecycle(db, {
        ...auth, action: 'edit', code: 'y', confirm: '',
        patch: { expansion: 'bypassed' }, ...bad,
      } as never),
      (e: unknown) => (e as { kind: string }).kind === 'version_required',
      `edit with no version must be refused despite confirmation ${JSON.stringify(bad)}`,
    );
  }
  assert.deepEqual(
    db.prepare(`SELECT expansion, version FROM entry WHERE code='y'`).get(),
    before,
    'no versionless edit changed anything',
  );

  // 4. Status still moves, and content still edits, through the guarded path.
  lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'pert', confirm: 'pert' });
  assert.equal(statusOf('pert'), 'retired');
  lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'pert', confirm: 'pert' });
  assert.equal(statusOf('pert'), 'active');
});

test('availability rule matches core enforcement — no offered action can be rejected, no rejected action is offered', async () => {
  const { availableActions, unavailableKind } = await import('../core/lifecycle-availability.js');
  const premiumActive = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`,
  ).get() as { n: number }).n;

  // The rule itself, over every state the registry can hold.
  assert.deepEqual(availableActions({ status: 'active', class: 'A' }), ['edit', 'retire', 'delete']);
  assert.deepEqual(availableActions({ status: 'retired', class: 'B' }), ['edit', 'restore', 'delete']);
  assert.deepEqual(availableActions({ status: 'retired', class: 'X' }), ['edit', 'delete'],
    'a class-X retired entry is offered NO Restore control — restoring it can only fail');
  assert.deepEqual(availableActions({ status: 'retired', class: 'A', meaningBlocked: true }), ['edit', 'delete'],
    'a meaning-blocked retired entry is offered NO Restore control — restoring it can only fail');
  assert.deepEqual(availableActions({ status: 'retired', class: 'A', meaningValid: false }), ['edit', 'delete'],
    'an invalid-meaning retired entry is offered NO Restore control — restoring it can only fail');
  assert.deepEqual(availableActions({ status: 'reserved', class: null }), ['edit', 'delete']);
  assert.deepEqual(availableActions({ status: 'candidate', class: null }), ['edit', 'delete']);
  assert.equal(unavailableKind({ status: 'retired', class: 'X' }), 'class-x');
  assert.equal(unavailableKind({ status: 'retired', class: 'A', meaningBlocked: true }), 'meaning-collision');
  assert.equal(unavailableKind({ status: 'retired', class: 'A', meaningValid: false }), 'invalid-meaning');
  assert.equal(unavailableKind({ status: 'reserved', class: null }), 'blocked-status');
  assert.equal(unavailableKind({ status: 'active', class: 'A' }), null);

  // The UI renders from this exact module, so the buttons cannot drift from it.
  // (How clients OBTAIN this answer is covered by the entry-detail transport
  // test; this test is about the rule agreeing with the core's enforcement.)

  // The load-bearing property: for the real registry rows, anything the UI
  // withholds is genuinely rejected by the core, and anything it offers is
  // genuinely accepted. This is what stops a dead-end control reappearing.
  const auth = { reason: 'availability/enforcement agreement', approvedBy: 'test' };
  const probe = ['y', 'utc', 'n', 'cos', 'pert', 'ws'];
  for (const code of probe) {
    const row = db.prepare(`SELECT status FROM entry WHERE code = ?`).get(code) as { status: string } | undefined;
    if (!row) continue;
    const full = db.prepare(
      `SELECT tier, standalone_only FROM entry WHERE code = ?`,
    ).get(code) as { tier: string; standalone_only: number };
    const state = {
      status: row.status, class: rule.latestClass(db, code),
      tier: full.tier, standaloneOnly: full.standalone_only,
    };
    const capacity = { premiumStandaloneActive: premiumActive() };
    const offered = new Set(availableActions(state, capacity));
    for (const action of ['retire', 'restore'] as const) {
      if (offered.has(action)) continue;
      // Not offered → the core must refuse it. (Proves the UI hides only
      // actions that would fail, never ones that would have worked.)
      assert.throws(
        () => lifecycle.applyLifecycle(db, { ...auth, action, code, confirm: code }),
        (e: unknown) => (e as { kind: string }).kind === 'invalid_transition'
          || (e as { kind: string }).kind === 'premium_cap',
        `${code} (${state.status}, class ${state.class}) withholds ${action}, so the core must reject it`,
      );
      assert.equal(
        (db.prepare(`SELECT status FROM entry WHERE code = ?`).get(code) as { status: string }).status,
        row.status,
        `${code} unchanged after the withheld ${action} was attempted anyway`,
      );
    }
  }
});

test('premium-cap restore — withheld in the UI rule and refused by the core when slots are full', async () => {
  const { availableActions, unavailableKind, PREMIUM_CAP } = await import('../core/lifecycle-availability.js');
  const auth = { reason: 'premium cap availability regression', approvedBy: 'test' };
  const premiumActive = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`,
  ).get() as { n: number }).n;
  const stateOf = (code: string) => {
    const r = db.prepare(
      `SELECT status, tier, standalone_only FROM entry WHERE code = ?`,
    ).get(code) as { status: string; tier: string; standalone_only: number };
    return { status: r.status, class: rule.latestClass(db, code), tier: r.tier, standaloneOnly: r.standalone_only };
  };

  // Clear any leftover fixtures, then take the registry to exactly the cap.
  for (const c of ['z', 'j']) {
    db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(c);
    db.prepare(`DELETE FROM entry WHERE code = ?`).run(c);
    db.prepare(`DELETE FROM benchmark WHERE code = ?`).run(c);
  }
  rule.createEntry(db, { code: 'z', expansion: 'cap fixture z', type: 'expansion', standaloneOnly: true }, auth);
  assert.equal(premiumActive(), PREMIUM_CAP, `fixture: premium tier is full at ${PREMIUM_CAP}`);

  // Retire it, freeing a slot — restore is offered, because it would succeed.
  lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'z', confirm: 'z' });
  assert.equal(premiumActive(), PREMIUM_CAP - 1);
  assert.ok(availableActions(stateOf('z'), { premiumStandaloneActive: premiumActive() }).includes('restore'),
    'restore IS offered while a premium slot is free');
  assert.equal(unavailableKind(stateOf('z'), { premiumStandaloneActive: premiumActive() }), null);

  // Now fill the freed slot with a different code, so restoring `z` cannot succeed.
  rule.createEntry(db, { code: 'j', expansion: 'cap fixture j', type: 'expansion', standaloneOnly: true }, auth);
  assert.equal(premiumActive(), PREMIUM_CAP, 'cap is full again, with z still retired');

  const capacity = { premiumStandaloneActive: premiumActive() };
  const offered = availableActions(stateOf('z'), capacity);
  assert.ok(!offered.includes('restore'),
    'restore must NOT be offered when the premium cap is full — the core would deterministically refuse it');
  assert.deepEqual(offered, ['edit', 'delete'], 'only edit and delete remain actionable');
  assert.equal(unavailableKind(stateOf('z'), capacity), 'premium-cap', 'the panel gets specific guidance, not silence');

  // Attempting it anyway is refused, and changes nothing.
  const before = stateOf('z');
  assert.throws(
    () => lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'z', confirm: 'z' }),
    (e: unknown) => (e as { kind: string }).kind === 'premium_cap',
  );
  assert.deepEqual(stateOf('z'), before, 'z unchanged after the refused restore');
  assert.equal(premiumActive(), PREMIUM_CAP, 'no slot was consumed by the refused restore');

  // Over HTTP the refusal is a 409 carrying the machine-readable kind.
  const res = await fetch(`${process.env.SHORT_URL}/api/entry/z/lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', reason: 'cap regression', approved_by: 'test', confirm: 'z' }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json() as { kind: string }).kind, 'premium_cap');

  // Freeing a slot makes the action available and successful again — the rule
  // tracks live capacity rather than latching.
  lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'j', confirm: 'j' });
  assert.ok(availableActions(stateOf('z'), { premiumStandaloneActive: premiumActive() }).includes('restore'));
  lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'z', confirm: 'z' });
  assert.equal(stateOf('z').status, 'active');

  // Cleanup through the audited path so later tests see the seeded shape.
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'z', confirm: 'z' });
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'j', confirm: 'j' });
});

test('entry detail carries authoritative availability — no client-side capacity race', async () => {
  const { availableActions, PREMIUM_CAP } = await import('../core/lifecycle-availability.js');
  const auth = { reason: 'availability transport regression', approvedBy: 'test' };
  const premiumActive = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`,
  ).get() as { n: number }).n;
  const detail = async (code: string) =>
    await (await fetch(`${process.env.SHORT_URL}/api/entry/${code}`)).json() as {
      status: string;
      lifecycle: { available: string[]; unavailable: string | null; premiumStandaloneActive: number; premiumCap: number };
    };

  // A single GET carries everything the panel needs. Nothing else has to load
  // first, so there is no window in which the wrong controls can be rendered.
  const active = await detail('pert');
  assert.deepEqual(active.lifecycle.available, ['edit', 'retire', 'delete']);
  assert.equal(active.lifecycle.unavailable, null);
  assert.equal(active.lifecycle.premiumCap, PREMIUM_CAP);

  const reserved = await detail('y');
  assert.deepEqual(reserved.lifecycle.available, ['edit', 'delete']);
  assert.equal(reserved.lifecycle.unavailable, 'blocked-status');

  const poisoned = await detail('utc');
  assert.deepEqual(poisoned.lifecycle.available, ['edit', 'delete']);
  assert.equal(poisoned.lifecycle.unavailable, 'class-x');

  // The premium-cap case, which is the one a client could not have got right
  // on its own: retire a standalone premium code, refill the slot elsewhere,
  // and the SAME response that describes the entry also withholds Restore.
  for (const c of ['z', 'j']) {
    db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(c);
    db.prepare(`DELETE FROM entry WHERE code = ?`).run(c);
    db.prepare(`DELETE FROM benchmark WHERE code = ?`).run(c);
  }
  rule.createEntry(db, { code: 'z', expansion: 'cap transport fixture', type: 'expansion', standaloneOnly: true }, auth);
  lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'z', confirm: 'z' });
  const freeSlot = await detail('z');
  assert.ok(freeSlot.lifecycle.available.includes('restore'), 'restore offered while a slot is free');

  rule.createEntry(db, { code: 'j', expansion: 'cap transport filler', type: 'expansion', standaloneOnly: true }, auth);
  const capped = await detail('z');
  assert.deepEqual(capped.lifecycle.available, ['edit', 'delete'],
    'the entry response itself withholds Restore when the cap is full');
  assert.equal(capped.lifecycle.unavailable, 'premium-cap');
  assert.equal(capped.lifecycle.premiumStandaloneActive, PREMIUM_CAP,
    'the response reports the capacity it decided from, excluding this retired entry');

  // The core's answer agrees with the shared rule for the same inputs.
  assert.deepEqual(
    capped.lifecycle.available,
    availableActions(
      { status: 'retired', class: null, tier: 'premium', standaloneOnly: 1 },
      { premiumStandaloneActive: PREMIUM_CAP },
    ),
  );

  // Guard the invariants that keep the racy data path from returning. What the
  // panel RENDERS is proven for real in ui/test/lifecycle-panel.test.ts, which
  // drives a browser; asserting rendering via source text here would only be a
  // brittle proxy for it.
  const appSrc = readFileSync(new URL('../../ui/src/App.tsx', import.meta.url), 'utf8');
  assert.ok(!/availableActions\(/.test(appSrc), 'the UI does not recompute availability');
  assert.ok(!/premiumStandaloneActive=\{/.test(appSrc), 'no capacity is threaded through props');
  assert.ok(!/stat\?\.premiumUsed/.test(appSrc), 'availability never depends on the async stat request');

  // Cleanup through the audited path.
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'z', confirm: 'z' });
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'j', confirm: 'j' });
});

test('cross-surface staleness — a rejection returns current availability so a stale control corrects itself', async () => {
  const { PREMIUM_CAP } = await import('../core/lifecycle-availability.js');
  const auth = { reason: 'cross-surface staleness regression', approvedBy: 'test' };
  const detail = async (code: string) =>
    await (await fetch(`${process.env.SHORT_URL}/api/entry/${code}`)).json() as {
      status: string; version: number; expansion: string;
      lifecycle: { available: string[]; unavailable: string | null };
    };
  const premiumActive = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM entry WHERE tier='premium' AND status='active' AND standalone_only=1`,
  ).get() as { n: number }).n;

  for (const c of ['z', 'j']) {
    db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(c);
    db.prepare(`DELETE FROM entry WHERE code = ?`).run(c);
    db.prepare(`DELETE FROM benchmark WHERE code = ?`).run(c);
  }
  rule.createEntry(db, { code: 'z', expansion: 'staleness fixture', type: 'expansion', standaloneOnly: true }, auth);
  lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code: 'z', confirm: 'z' });

  // 1. A client reads the entry and is correctly offered Restore.
  const asRead = await detail('z');
  assert.ok(asRead.lifecycle.available.includes('restore'), 'restore is genuinely available at read time');

  // 2. ANOTHER supported surface takes the last premium slot in the meantime.
  //    (Same path `short add` / the MCP add tool use — a real HTTP write.)
  const filled = await fetch(`${process.env.SHORT_URL}/api/entry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'j', expansion: 'staleness filler', type: 'expansion',
      standaloneOnly: true, reason: 'fills the last slot', approved_by: 'other-surface',
    }),
  });
  assert.equal(filled.status, 201);
  assert.equal(premiumActive(), PREMIUM_CAP, 'the cap is now full');

  // 3. The first client submits the Restore it was legitimately offered.
  const res = await fetch(`${process.env.SHORT_URL}/api/entry/z/lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', reason: 'stale submit', approved_by: 'test', confirm: 'z' }),
  });
  assert.equal(res.status, 409);
  const body = await res.json() as {
    kind: string; lifecycle: { available: string[]; unavailable: string | null } | null;
  };
  assert.equal(body.kind, 'premium_cap');

  // 4. The rejection itself carries CURRENT availability, so the client can
  //    correct a stale control without a second round trip.
  assert.ok(body.lifecycle, 'the rejection returns the entry\'s current availability');
  assert.deepEqual(body.lifecycle!.available, ['edit', 'delete'],
    'restore is no longer offered, so the stale button can be dropped immediately');
  assert.equal(body.lifecycle!.unavailable, 'premium-cap', 'and the client can explain why');

  // 5. Data state is untouched by the refused attempt.
  const after = await detail('z');
  assert.equal(after.status, 'retired');
  assert.equal(after.version, asRead.version, 'no version bump from a refused restore');
  assert.equal(after.expansion, asRead.expansion);
  assert.equal(premiumActive(), PREMIUM_CAP, 'no slot consumed');

  // 6. A rejection for an entry that another surface DELETED reports null,
  //    which the client reads as "this entry is gone" rather than stale state.
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'j', confirm: 'j' });
  const goneRes = await fetch(`${process.env.SHORT_URL}/api/entry/j/lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retire', reason: 'gone', approved_by: 'test', confirm: 'j' }),
  });
  assert.equal(goneRes.status, 404);
  assert.equal((await goneRes.json() as { lifecycle: unknown }).lifecycle, null);

  // 7. The client must not discard the correction the rejection carries. That
  //    it is APPLIED to the rendered panel — synchronously, and even when the
  //    follow-up re-fetch hangs or fails — is proven against a real browser in
  //    ui/test/lifecycle-panel.test.ts.
  const appSrc = readFileSync(new URL('../../ui/src/App.tsx', import.meta.url), 'utf8');
  assert.match(appSrc, /err\.body = j/, 'the client preserves the error body rather than only its message');

  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code: 'z', confirm: 'z' });
});

test('stale edit — a concurrent change is never silently overwritten', async () => {
  const auth = { reason: 'stale edit regression', approvedBy: 'test' };
  const code = 'pert';
  const row = () => db.prepare(
    `SELECT expansion, definition, semantics, version FROM entry WHERE code = ?`,
  ).get(code) as { expansion: string; definition: string | null; semantics: string | null; version: number };
  const auditRows = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM change_log WHERE entry_id = (SELECT id FROM entry WHERE code = ?)`,
  ).get(code) as { n: number }).n;
  const edit = (body: Record<string, unknown>) => fetch(`${process.env.SHORT_URL}/api/entry/${code}/lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'edit', reason: 'stale edit regression', approved_by: 'test', confirm: code, ...body }),
  });

  // A client reads the entry — this is the version its form is built from.
  const asLoaded = row();

  // ANOTHER surface edits it first.
  lifecycle.applyLifecycle(db, {
    ...auth, action: 'edit', code, confirm: code,
    expectedVersion: asLoaded.version,
    patch: { expansion: 'written by the other surface' },
  });
  const afterOther = row();
  assert.equal(afterOther.version, asLoaded.version + 1);
  assert.equal(afterOther.expansion, 'written by the other surface');
  const auditAfterOther = auditRows();

  // The first client now submits its stale edit. It must be REFUSED, not merged
  // and not applied — the whole point is that it would revert the other change.
  const stale = await edit({ patch: { expansion: 'written by the stale form' }, expected_version: asLoaded.version });
  assert.equal(stale.status, 409);
  const staleBody = await stale.json() as { kind: string; error: string };
  assert.equal(staleBody.kind, 'stale_version');
  assert.match(staleBody.error, /changed since you loaded it/);
  assert.match(staleBody.error, new RegExp(`version ${asLoaded.version}`));

  // Nothing moved: content, version, and the audit trail are all untouched.
  assert.deepEqual(row(), afterOther, 'a refused stale edit changes no content and no version');
  assert.equal(auditRows(), auditAfterOther, 'and writes no audit row');

  // Omitting the version is refused too — otherwise it would be the bypass.
  const noVersion = await edit({ patch: { expansion: 'no version supplied' } });
  assert.equal(noVersion.status, 400);
  assert.equal((await noVersion.json() as { kind: string }).kind, 'version_required');
  assert.deepEqual(row(), afterOther, 'a versionless edit changes nothing');

  // A non-integer version is not a loophole either.
  for (const bad of ['3', 3.5, null, true]) {
    const res = await edit({ patch: { expansion: 'bad version' }, expected_version: bad });
    assert.equal(res.status, 400, `expected_version ${JSON.stringify(bad)} must be refused`);
    assert.deepEqual(row(), afterOther);
  }

  // Reloading and reapplying works — the guard blocks stale writes, not editing.
  const fresh = row();
  const ok = await edit({ patch: { expansion: 'reapplied after reload' }, expected_version: fresh.version });
  assert.equal(ok.status, 200);
  assert.equal(row().expansion, 'reapplied after reload');
  assert.equal(row().version, fresh.version + 1);

  // The same edit replayed is now itself stale — versions are not reusable.
  const replay = await edit({ patch: { expansion: 'replayed' }, expected_version: fresh.version });
  assert.equal(replay.status, 409);
  assert.equal(row().expansion, 'reapplied after reload');

  // Restore the seeded wording for later tests.
  lifecycle.applyLifecycle(db, {
    ...auth, action: 'edit', code, confirm: code, expectedVersion: row().version,
    patch: { expansion: 'pertinent' },
  });

  // (Real CLI and MCP stale workflows are exercised in the next test, by
  // running those binaries — searching their source proves nothing about it.)
  const appSrc = readFileSync(new URL('../../ui/src/App.tsx', import.meta.url), 'utf8');
  assert.match(appSrc, /body\.expected_version = entry\.version/, 'the UI sends the version its form was built from');
  assert.match(appSrc, /kind === 'stale_version'/, 'the UI reacts to a stale-edit rejection specifically');
});

type McpReply = {
  result?: { content?: { text: string }[]; isError?: boolean };
  error?: { message: string };
};
/** Reply text regardless of whether the SDK reported a JSON-RPC error or an
 * isError tool result. */
const mcpReplyText = (r: McpReply): string =>
  r.error?.message ?? r.result?.content?.map((c) => c.text).join(' ') ?? JSON.stringify(r);
const mcpRefused = (r: McpReply): boolean => Boolean(r.error) || Boolean(r.result?.isError);

test('CLI and MCP stale-edit workflows — the captured version is required, and a stale one is refused', async () => {
  const { spawn } = await import('node:child_process');
  const { dirname: pdir, join: pjoin } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = pdir(fileURLToPath(import.meta.url));
  const auth = { reason: 'surface stale-edit regression', approvedBy: 'test' };
  const code = 'atm';

  const row = () => db.prepare(
    `SELECT expansion, version FROM entry WHERE code = ?`,
  ).get(code) as { expansion: string; version: number };
  const auditRows = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM change_log WHERE entry_id = (SELECT id FROM entry WHERE code = ?)`,
  ).get(code) as { n: number }).n;

  const runCli = (args: string[]) => new Promise<{ code: number; out: string }>((res) => {
    const child = spawn(process.execPath, [pjoin(here, '..', 'cli', 'main.js'), ...args], { env: process.env });
    let buf = '';
    child.stdout.on('data', (c: Buffer) => { buf += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { buf += c.toString(); });
    child.on('close', (c) => res({ code: c ?? -1, out: buf }));
  });

  // ── the workflow the reviewer described ────────────────────────────────────
  // 1. The owner reads the entry. This is the content their new wording is
  //    written against.
  const asRead = row();

  // 2. Another surface changes the same field.
  lifecycle.applyLifecycle(db, {
    ...auth, action: 'edit', code, confirm: code, expectedVersion: asRead.version,
    patch: { expansion: 'changed by another surface' },
  });
  const afterOther = row();
  const auditAfterOther = auditRows();
  assert.equal(afterOther.version, asRead.version + 1);

  // 3a. CLI with NO version must refuse outright — no fresh-version fallback,
  //     so it cannot launder the stale write.
  const noVersion = await runCli([
    'edit', code, 'written from the stale read', '--reason', 'stale cli', '--confirm', code,
  ]);
  assert.notEqual(noVersion.code, 0, 'the CLI must fail rather than silently refetch a version');
  assert.match(noVersion.out, /requires --expect-version/);
  assert.match(noVersion.out, new RegExp(`version ${afterOther.version}`), 'and it names the current version');
  assert.deepEqual(row(), afterOther, 'the versionless CLI edit changed nothing');
  assert.equal(auditRows(), auditAfterOther, 'and wrote no audit row');

  // 3b. CLI with the STALE version is refused by the core.
  const staleCli = await runCli([
    'edit', code, 'written from the stale read', '--reason', 'stale cli',
    '--confirm', code, '--expect-version', String(asRead.version),
  ]);
  assert.notEqual(staleCli.code, 0);
  assert.match(staleCli.out, /changed since you loaded it/);
  assert.deepEqual(row(), afterOther, 'the stale CLI edit changed nothing');
  assert.equal(auditRows(), auditAfterOther);

  // 3c. CLI with the CURRENT version succeeds — the guard blocks staleness only.
  const okCli = await runCli([
    'edit', code, 'reapplied from the current read', '--expect-version', String(afterOther.version),
  ]);
  assert.equal(okCli.code, 0, okCli.out);
  assert.equal(row().expansion, 'reapplied from the current read');
  assert.equal((db.prepare(`SELECT reason FROM change_log WHERE entry_id=(SELECT id FROM entry WHERE code=?) ORDER BY id DESC LIMIT 1`).get(code) as { reason: string }).reason, '', 'CLI omission is recorded as an empty note');
  const afterCli = row();

  // ── the same workflow over the real MCP transport ──────────────────────────
  const mcp = spawn(process.execPath, [pjoin(here, '..', 'mcp', 'main.js')], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    const pending = new Map<number, (v: McpReply) => void>();
    let buf = '';
    mcp.stdout.on('data', (c: Buffer) => {
      buf += c.toString();
      const lines = buf.split('\n'); buf = lines.pop() ?? '';
      for (const l of lines) {
        try { const o = JSON.parse(l); if (pending.has(o.id)) { pending.get(o.id)!(o); pending.delete(o.id); } } catch { /* partial */ }
      }
    });
    // A never-resolving reply would hang the whole runner, so every call is
    // bounded and fails as a test failure rather than a stuck process.
    const call = (id: number, args: Record<string, unknown>) =>
      new Promise<McpReply>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`MCP call ${id} timed out`)), 15000);
        pending.set(id, (v) => { clearTimeout(timer); res(v); });
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'edit_entry', arguments: args } }) + '\n');
      });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await new Promise((r) => setTimeout(r, 500));

    // An agent reads, another surface writes, the agent then submits its edit.
    const agentRead = row();
    lifecycle.applyLifecycle(db, {
      ...auth, action: 'edit', code, confirm: code, expectedVersion: agentRead.version,
      patch: { expansion: 'another surface, during the agent turn' },
    });
    const afterOther2 = row();
    const auditAfterOther2 = auditRows();

    // Omitting the version is refused before the handler runs. The SDK may
    // report that as a JSON-RPC error or as an isError result depending on
    // version, so accept either shape and assert on what matters: the call
    // was refused, it named the field, and the registry did not move.
    const mcpNoVersion = await call(1, { code, expansion: 'agent stale write', reason: 'stale mcp', confirm: code });
    assert.match(mcpReplyText(mcpNoVersion), /expected_version/,
      'MCP edit_entry must refuse a call with no expected_version, naming the field');
    assert.ok(mcpRefused(mcpNoVersion), 'and must mark it as a failure, not a success');
    assert.deepEqual(row(), afterOther2, 'the versionless MCP edit changed nothing');
    assert.equal(auditRows(), auditAfterOther2, 'and wrote no audit row');

    // Supplying the version the agent actually read is refused as stale.
    const mcpStale = await call(2, {
      code, expansion: 'agent stale write', reason: 'stale mcp', confirm: code, expected_version: agentRead.version,
    });
    assert.match(mcpReplyText(mcpStale), /changed since you loaded it/);
    assert.deepEqual(row(), afterOther2, 'the stale MCP edit changed nothing');
    assert.equal(auditRows(), auditAfterOther2);

    const mcpOk = await call(3, {
      code, expansion: 'fresh MCP edit without note or confirmation', expected_version: afterOther2.version,
    });
    assert.ok(!mcpRefused(mcpOk), mcpReplyText(mcpOk));
    assert.equal(row().expansion, 'fresh MCP edit without note or confirmation');
    assert.equal((db.prepare(`SELECT reason FROM change_log WHERE entry_id=(SELECT id FROM entry WHERE code=?) ORDER BY id DESC LIMIT 1`).get(code) as { reason: string }).reason, '', 'MCP omission is recorded as an empty note');
  } finally {
    // Always reap the child: a survivor keeps the test runner's event loop
    // alive and turns one failed assertion into a hung suite.
    mcp.kill();
  }

  // Leave the entry at a known value for any later test.
  lifecycle.applyLifecycle(db, {
    ...auth, action: 'edit', code, confirm: code, expectedVersion: row().version,
    patch: { expansion: 'at the moment' },
  });
  assert.ok(afterCli.version > asRead.version);
});

test('published instructions stay runnable — every documented edit example carries its version', async () => {
  // Owner-facing text is part of the contract. When a guard is added,
  // the examples that predate it silently become commands that fail. This test
  // extracts what we actually publish and checks the property that matters:
  // an edit example must quote a version, and restore guidance must disclose
  // the two conditions under which the core refuses it.
  const { spawnSync } = await import('node:child_process');
  const { dirname: pdir, join: pjoin } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = pdir(fileURLToPath(import.meta.url));

  const cliHelp = spawnSync(process.execPath, [pjoin(here, '..', 'cli', 'main.js'), '--help'], { encoding: 'utf8' }).stdout;
  const docs = readFileSync(new URL('../../ui/src/Doc.tsx', import.meta.url), 'utf8');
  const frontDoor = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const surfaces: [string, string][] = [['CLI --help', cliHelp], ['browser Docs', docs], ['README', frontDoor]];

  // 1. No published `short edit` invocation may omit --expect-version. Lines are
  //    the unit: an example spanning lines is still wrong if its own line lacks it.
  for (const [name, text] of surfaces) {
    const examples = text.split('\n').filter((l) => /(^|[`'"\s])short edit\s+\S/.test(l));
    assert.ok(examples.length > 0, `${name} should show at least one edit example`);
    for (const line of examples) {
      assert.match(
        line, /--expect-version/,
        `${name} publishes an edit example with no --expect-version, which now fails: ${line.trim()}`,
      );
    }
  }

  // 2. Each surface must show the read-then-edit workflow, not just the flag.
  assert.match(cliHelp, /--expect-version[\s\S]*REQUIRED/, 'CLI help states the version is required');
  assert.match(cliHelp, /short entry <code>/, 'CLI help points at how to see the current version');
  assert.match(docs, /short entry prv/, 'Docs show reading the entry before editing');
  assert.match(docs, /version/i, 'Docs explain the version');
  assert.match(frontDoor, /short entry <code>[\s\S]*must quote its version/, 'the front door shows the read-first step');

  // 3. Restore guidance must disclose BOTH refusal conditions IN THE PLACE THAT
  //    describes restore. A surface-wide search would be satisfied by the words
  //    appearing in some unrelated paragraph or a neighbouring tool's
  //    description, which protects nothing — so each check is scoped to the
  //    restore passage itself, extracted as a window after its own marker.
  const mcpSrc = readFileSync(new URL('../mcp/main.js', import.meta.url), 'utf8');
  const windowAfter = (text: string, marker: string, chars: number): string => {
    const at = text.indexOf(marker);
    assert.notEqual(at, -1, `expected to find ${JSON.stringify(marker)} in the surface`);
    return text.slice(at, at + chars).toLowerCase();
  };
  const restorePassages: [string, string][] = [
    ['MCP restore_entry description', windowAfter(mcpSrc, "'restore_entry'", 700)],
    ['CLI --help restore entry', windowAfter(cliHelp, 'short restore <code>', 400)],
    ['front door restore row', windowAfter(frontDoor, '| **restore** |', 700)],
    ['browser Docs restore paragraph', windowAfter(docs, 'Restore is not always possible', 500)],
  ];
  // "class X", "class-X", and "class is X" are all valid phrasings; the point
  // is that the passage names the class, not that it uses one exact form.
  const CLASS_X = /\bclass\b[^.]{0,12}\bx\b/;
  for (const [name, passage] of restorePassages) {
    assert.match(passage, CLASS_X, `${name} must disclose the class-X restore refusal`);
    assert.match(passage, /premium|15/, `${name} must disclose the premium-cap restore refusal`);
  }
  // Guard against the failure this scoping exists to prevent: the words must be
  // in the restore passage, not merely somewhere on the same surface. (Before
  // scoping, the MCP check passed on `list_conflicts`, which also says class-X.)
  assert.ok(
    CLASS_X.test(windowAfter(mcpSrc, "'list_conflicts'", 400)),
    'fixture: list_conflicts also mentions class-X, which is why the restore check must be scoped',
  );

  // 4. Reason retention is described accurately, under the optional-note
  //    contract: the passage that introduces --reason must say it is
  //    optional, and — since a hard delete leaves no entry to attach a note to —
  //    must point a delete note at the deletion record. Scoped to exactly that
  //    passage, ending where --confirm is introduced, so a later paragraph that
  //    mentions deletion cannot satisfy it.
  const reasonStart = docs.indexOf('A reason is optional');
  assert.notEqual(reasonStart, -1, 'Docs introduce the optional --reason note');
  const confirmStart = docs.indexOf('require <code>--confirm</code>', reasonStart);
  assert.notEqual(confirmStart, -1, 'Docs go on to describe --confirm');
  const reasonSentence = docs.slice(reasonStart, confirmStart).toLowerCase();
  assert.match(reasonSentence, /blank is valid|optional/, 'the --reason description says the note may be omitted');
  assert.match(reasonSentence, /delet/,
    'the --reason description must say what happens to a delete reason, since the entry is removed');
  assert.match(reasonSentence, /deletion record|deletion event/,
    'and must point it at the deletion record rather than the removed entry');

  // 5. The refusal wording the core actually produces is the wording the docs
  //    describe — checked against the live errors, not a copy of them.
  const auth = { reason: 'published instruction check', approvedBy: 'test' };
  const messageOf = (fn: () => unknown): string => {
    try { fn(); } catch (e) { return (e as Error).message; }
    throw new Error('expected a refusal, got none');
  };
  assert.match(
    messageOf(() => lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code: 'utc', confirm: 'utc' })),
    /class is X/, 'the core refusal names class X, as the docs say it will',
  );
  assert.match(
    messageOf(() => lifecycle.applyLifecycle(db, {
      ...auth, action: 'edit', code: 'pert', confirm: 'pert', patch: { expansion: 'documented workflow check' },
    })),
    /expected_version/, 'the core refusal names the field the docs tell you to pass',
  );

  // 6. The prompt picker is a resolution surface. Pin the transport filter in
  //    the built CLI, and pin the explanation on every owner-facing surface so
  //    an inactive row cannot quietly return as a selectable dead end.
  const cliSrc = readFileSync(new URL('../cli/main.js', import.meta.url), 'utf8');
  assert.match(cliSrc, /core\.registry\(['"]active['"]\)/,
    'the interactive picker must request only active registry rows');
  assert.doesNotMatch(cliSrc, /const rows = await core\.registry\(\)/,
    'the interactive picker must not fall back to the all-status registry');
  assert.match(cliHelp, /active code/, 'CLI help identifies the picker as active-only');
  assert.match(frontDoor, /active-only fzf picker/, 'the front door identifies the picker as active-only');
  assert.match(docs, /picker shows active codes only/, 'browser Docs identify the picker as active-only');

  // 7. Meaning integrity is a published behavioural contract, including the
  //    word-order boundary and the explicit-family escape hatch.
  for (const [name, text] of surfaces) {
    assert.match(text, /word order|another order/,
      `${name} must disclose that reordered copies of one meaning are refused`);
    assert.match(text, /explicit(?:, non-null)? family|same family|share one family/,
      `${name} must disclose the deliberate-family exception`);
  }
});

test('hard delete — atomic, complete, content-free, and the code is genuinely released', async () => {
  const auth = { reason: 'atomic delete regression', approvedBy: 'test' };
  const code = 'zzdel';
  for (const c of [code]) {
    db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(c);
    db.prepare(`DELETE FROM entry WHERE code = ?`).run(c);
  }
  const made = rule.createEntry(db, {
    code, expansion: 'delete fixture', type: 'expansion',
  }, auth);
  // Give it every kind of dependent row a real entry can accumulate.
  db.prepare(`INSERT INTO alias (entry_id, phrase) VALUES (?, 'zzdel-alias')`).run(made.id);
  db.prepare(`INSERT INTO usage (entry_id, count, source_tool) VALUES (?, 7, 'test')`).run(made.id);
  lifecycle.applyLifecycle(db, {
    ...auth, action: 'edit', code, confirm: code, expectedVersion: made.version,
    patch: { expansion: 'delete fixture, edited' },
  });
  const count = (sql: string, ...p: SQLInputValue[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  assert.ok(count(`SELECT COUNT(*) AS n FROM change_log WHERE entry_id = ?`, made.id) >= 2,
    'fixture has history to destroy');

  const result = lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code, confirm: code }) as {
    action: string; removed: { alias: number; usage: number; change_log: number }; freed: boolean; conflicts: unknown[];
  };

  // Everything entry-scoped is gone, including the FTS shadow row.
  assert.equal(count(`SELECT COUNT(*) AS n FROM entry WHERE code = ?`, code), 0, 'entry removed');
  assert.equal(count(`SELECT COUNT(*) AS n FROM alias WHERE entry_id = ?`, made.id), 0, 'aliases removed');
  assert.equal(count(`SELECT COUNT(*) AS n FROM usage WHERE entry_id = ?`, made.id), 0, 'usage removed');
  assert.equal(count(`SELECT COUNT(*) AS n FROM change_log WHERE entry_id = ?`, made.id), 0, 'history removed');
  assert.equal(count(`SELECT COUNT(*) AS n FROM entry_fts WHERE entry_fts MATCH ?`, '"zzdel"'), 0, 'FTS row removed');
  assert.ok(result.removed.alias >= 1 && result.removed.usage >= 1 && result.removed.change_log >= 2,
    'the result reports what it destroyed');

  // The deletion event is the ONLY trace, and it is content-free by contract.
  const events = db.prepare(`SELECT * FROM deletion_event WHERE code = ?`).all(code) as Record<string, unknown>[];
  assert.equal(events.length, 1, 'exactly one deletion event');
  assert.deepEqual(Object.keys(events[0]).sort(), ['actor', 'at', 'code', 'id', 'origin', 'reason', 'shape_hash', 'sync_id'],
    'the deletion event has only accountability, stable identity and a content-free digest — no deleted content');
  const serialised = JSON.stringify(events[0]);
  for (const leaked of ['delete fixture', 'zzdel-alias']) {
    assert.ok(!serialised.includes(leaked), `the deletion event must not retain ${leaked}`);
  }
  assert.equal(events[0].actor, 'test');
  assert.equal(events[0].reason, 'atomic delete regression');
  assert.match(String(events[0].shape_hash), /^[0-9a-f]{64}$/);

  // The code is released, and the deletion event itself does not block it.
  assert.equal(result.freed, true);
  assert.deepEqual(rule.collisionGuard(db, code), [], 'nothing blocks the freed code');
  const remade = rule.createEntry(db, { code, expansion: 'reassigned after deletion', type: 'expansion' }, auth);
  assert.equal(remade.expansion, 'reassigned after deletion', 'the code can genuinely be reassigned');
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code, confirm: code });

  // A code an INDEPENDENT rule still blocks does not come free. `utc` is a
  // class-X retired native: deleting it must leave the benchmark verdict
  // standing, because benchmark rows are code-keyed, not entry-scoped.
  const utcBefore = count(`SELECT COUNT(*) AS n FROM benchmark WHERE code = 'utc'`);
  assert.ok(utcBefore > 0, 'fixture: utc has benchmark rows');
  const utcResult = lifecycle.applyLifecycle(db, {
    ...auth, action: 'delete', code: 'utc', confirm: 'utc',
  }) as { freed: boolean; conflicts: { source: string }[] };
  assert.equal(utcResult.freed, false, 'a class-X code is not freed merely by deleting its entry');
  assert.match(utcResult.conflicts.map((c) => c.source).join(' '), /benchmark class X/);
  assert.equal(count(`SELECT COUNT(*) AS n FROM benchmark WHERE code = 'utc'`), utcBefore,
    'benchmark evidence survives the delete — that is what keeps the code blocked');
  assert.throws(
    () => rule.createEntry(db, { code: 'utc', expansion: 'should not be assignable', type: 'expansion' }, auth),
    /collision guard/, 'and the collision guard still refuses to mint it',
  );
});

test('lifecycle rejection matrix — every refusal is typed, and none of them writes', async () => {
  const code = 'pert';
  const base = { reason: 'rejection matrix', approvedBy: 'test' };
  const snapshot = () => JSON.stringify({
    entry: db.prepare(`SELECT * FROM entry WHERE code = ?`).get(code),
    log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    events: (db.prepare(`SELECT COUNT(*) AS n FROM deletion_event`).get() as { n: number }).n,
  });
  const before = snapshot();
  const v = (db.prepare(`SELECT version FROM entry WHERE code = ?`).get(code) as { version: number }).version;

  const cases: [string, Record<string, unknown>][] = [
    ['unknown_action',         { action: 'nuke', code, confirm: code }],
    ['not_found',              { action: 'retire', code: 'nosuchcode', confirm: 'nosuchcode' }],
    ['approver_required',      { action: 'retire', code, confirm: code, approvedBy: '' }],
    ['reason_too_long',        { action: 'retire', code, confirm: code, reason: 'x'.repeat(501) }],
    ['confirmation_required',  { action: 'retire', code, confirm: '' }],
    ['confirmation_mismatch',  { action: 'retire', code, confirm: code.toUpperCase() }],
    ['no_change',              { action: 'edit', code, confirm: code, expectedVersion: v, patch: {} }],
    ['no_change',              { action: 'edit', code, confirm: code, expectedVersion: v, patch: { expansion: '  ' } }],
    ['version_required',       { action: 'edit', code, confirm: code, patch: { expansion: 'changed' } }],
    ['stale_version',          { action: 'edit', code, confirm: code, expectedVersion: v - 1, patch: { expansion: 'changed' } }],
    ['invalid_transition',     { action: 'restore', code, confirm: code }],
    ['typology',               { action: 'edit', code: 'us', confirm: 'us', patch: { definition: '' },
                                 expectedVersion: (db.prepare(`SELECT version FROM entry WHERE code='us'`).get() as { version: number }).version }],
  ];

  for (const [kind, input] of cases) {
    let thrown: { kind?: string; status?: number } | undefined;
    try { lifecycle.applyLifecycle(db, { ...base, ...input } as never); } catch (e) { thrown = e as never; }
    assert.ok(thrown, `${kind}: expected a refusal for ${JSON.stringify(input)}`);
    assert.equal(thrown!.kind, kind, `wrong kind for ${JSON.stringify(input)}`);
    assert.ok([400, 404, 409].includes(thrown!.status ?? 0), `${kind} must carry a usable HTTP status`);
  }

  assert.equal(snapshot(), before, 'not one refusal in the matrix wrote anything');
});

test('lookup, generated views and portable export track active, retired, restored and deleted states', async () => {
  const { generateView, exportRegistry } = await import('../core/view.js');
  const auth = { reason: 'state propagation regression', approvedBy: 'test' };
  const code = 'zzstate';
  db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(code);
  db.prepare(`DELETE FROM entry WHERE code = ?`).run(code);
  rule.createEntry(db, { code, expansion: 'state propagation fixture', type: 'expansion' }, auth);

  const views = () => {
    generateView(db);
    const read = (f: string) => readFileSync(join(process.env.SHORT_VIEW_DIR!, f), 'utf8');
    return { short: read('short.md'), conflict: read('conflict.md'), stat: read('stat.md') };
  };
  const resolves = () => api.resolve(db, code).found;
  const blocked = () => rule.collisionGuard(db, code).length > 0;

  // ── active ────────────────────────────────────────────────────────────────
  assert.equal(resolves(), true, 'an active code resolves');
  let v = views();
  assert.match(v.short, new RegExp(`\\| ${code} \\|`), 'active codes appear in short.md');
  assert.ok(!v.conflict.includes(code), 'and not in the conflict catalogue');
  assert.match(exportRegistry(db), new RegExp(`\\| ${code} \\|`), 'and in the portable export');

  // ── retired ───────────────────────────────────────────────────────────────
  lifecycle.applyLifecycle(db, { ...auth, action: 'retire', code, confirm: code });
  assert.equal(resolves(), false, 'a retired code stops resolving');
  assert.equal(blocked(), true, 'but still blocks reassignment');
  assert.equal(rule.resolveText(db, `${code} in a sentence`).text, `${code} in a sentence`,
    'and stays ordinary text inside a message');
  v = views();
  assert.match(v.short, /## Retired codes/, 'short.md gains a retired section');
  assert.match(v.conflict, new RegExp(`\\| ${code} \\|`), 'and the conflict catalogue lists it');
  const retiredExport = exportRegistry(db);
  assert.match(retiredExport, /## Retired codes — no longer shorthand/,
    'the portable export tells an external assistant the code is no longer shorthand');
  assert.match(retiredExport, new RegExp(`\\| ${code} \\|`));

  // ── restored ──────────────────────────────────────────────────────────────
  lifecycle.applyLifecycle(db, { ...auth, action: 'restore', code, confirm: code });
  assert.equal(resolves(), true, 'a restored code resolves again');
  v = views();
  assert.ok(!v.conflict.includes(code), 'and leaves the conflict catalogue');

  // ── deleted ───────────────────────────────────────────────────────────────
  const statBefore = api.stat(db).deletionEvent;
  lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code, confirm: code });
  assert.equal(resolves(), false, 'a deleted code does not resolve');
  assert.equal(blocked(), false, 'and no longer blocks the namespace');
  v = views();
  assert.ok(!v.short.includes(code), 'a deleted code leaves short.md entirely');
  assert.ok(!v.conflict.includes(code), 'and the conflict catalogue');
  assert.ok(!exportRegistry(db).includes(code), 'and the portable export — no trace of deleted content');
  assert.match(v.stat, /Codes permanently deleted \| \d+/, 'stat.md carries the deletion count');
  assert.equal(api.stat(db).deletionEvent, statBefore + 1, 'and the count moved');

  // The export must never leak a deleted entry's wording either.
  assert.ok(!exportRegistry(db).includes('state propagation fixture'),
    'deleted content is absent from the portable codebook');
});

test('CLI drives every lifecycle action end to end, with output that names the action and code', async () => {
  const { spawn } = await import('node:child_process');
  const { dirname: pdir, join: pjoin } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const cliBin = pjoin(pdir(fileURLToPath(import.meta.url)), '..', 'cli', 'main.js');
  const run = (args: string[]) => new Promise<{ code: number; out: string }>((res) => {
    const child = spawn(process.execPath, [cliBin, ...args], { env: process.env });
    let buf = '';
    child.stdout.on('data', (c: Buffer) => { buf += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { buf += c.toString(); });
    child.on('close', (c) => res({ code: c ?? -1, out: buf }));
  });

  const code = 'zzcli';
  db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(code);
  db.prepare(`DELETE FROM entry WHERE code = ?`).run(code);

  const added = await run(['add', code, 'cli lifecycle fixture', '--reason', 'cli regression']);
  assert.equal(added.code, 0, added.out);

  const version = () => (db.prepare(`SELECT version FROM entry WHERE code = ?`).get(code) as { version: number }).version;
  const status = () => (db.prepare(`SELECT status FROM entry WHERE code = ?`).get(code) as { status: string } | undefined)?.status;

  const edited = await run(['edit', code, 'cli lifecycle fixture, edited', '--expect-version', String(version())]);
  assert.equal(edited.code, 0, edited.out);
  assert.match(edited.out, new RegExp(`edited ${code}`), 'output names the action and the code');
  assert.match(edited.out, /cli lifecycle fixture, edited/, 'and shows the new value');

  // A bare --reason followed by another flag: the flag is not its value, so the
  // note stays empty and --confirm is still read as the confirmation.
  const retired = await run(['retire', code, '--reason', '--confirm', code]);
  assert.equal(retired.code, 0, retired.out);
  assert.match(retired.out, new RegExp(`retired ${code}`));
  assert.match(retired.out, /no longer resolves/, 'and states the consequence');
  assert.equal(status(), 'retired');
  const retireNote = db.prepare(`SELECT reason FROM change_log WHERE entry_id = (SELECT id FROM entry WHERE code = ?) ORDER BY id DESC LIMIT 1`)
    .get(code) as { reason: string };
  assert.equal(retireNote.reason, '', 'the bare --reason recorded no note — never the text "--confirm"');

  const resolved = await run(['-r', `${code} appears here`]);
  assert.match(resolved.out, new RegExp(`^${code} appears here`, 'm'), 'a retired code does not expand');

  const restored = await run(['restore', code, '--confirm', code]);
  assert.equal(restored.code, 0, restored.out);
  assert.match(restored.out, new RegExp(`restored ${code}`));
  assert.equal(status(), 'active');

  const deleted = await run(['delete', code, '--reason', 'finished with the fixture', '--confirm', code]);
  assert.equal(deleted.code, 0, deleted.out);
  assert.match(deleted.out, new RegExp(`deleted ${code}`));
  assert.match(deleted.out, /permanently removed/, 'and states permanence');
  assert.match(deleted.out, /is now free to reassign/, 'and reports the resulting availability');
  assert.equal(status(), undefined, 'the entry is gone');

  const log = await run(['deletion']);
  assert.equal(log.code, 0, log.out);
  assert.match(log.out, new RegExp(code), 'the deletion log lists the code');
  assert.match(log.out, /finished with the fixture/, 'with the reason given');
  assert.ok(!log.out.includes('cli lifecycle fixture, edited'), 'and none of the deleted content');
  const [latest] = api.deletionLog(db, 1);
  assert.equal(latest.code, code);
  assert.equal(latest.origin, SEAT, 'the log row carries the seat that deleted, as its type declares');

  const gone = await run(['entry', code]);
  assert.match(gone.out, /not_found/, 'and the entry cannot be read back');
});

test('the built CLI and MCP entry points stay executable', async () => {
  // /usr/local/bin/short and /usr/local/bin/sho symlink straight at
  // dist/cli/main.js, and the MCP server is spawned as a binary by each AI
  // tool's config. tsc emits mode 0644, so a rebuild that does not restore the
  // executable bit silently breaks the installed commands with
  // "permission denied" — which a clean `rm -rf dist && build` once did. The
  // build script chmods them; this pins that.
  const { statSync } = await import('node:fs');
  for (const rel of ['../cli/main.js', '../mcp/main.js']) {
    const path = new URL(rel, import.meta.url);
    const mode = statSync(path).mode;
    // NTFS carries no executable bit, and Windows resolves commands by
    // extension: there the same property is delivered by bin\short.cmd and
    // bin\sho.cmd (pinned in paths.test.ts) and by the MCP registrations, which
    // spawn `node <path>` rather than the file itself. The shebang is asserted
    // on every platform — it is what the POSIX symlinks depend on, and losing it would
    // be a real regression wherever the build ran.
    if (process.platform !== 'win32') {
      assert.ok(mode & 0o111, `${rel} must be executable after a build (mode ${(mode & 0o777).toString(8)})`);
    }
    assert.match(readFileSync(path, 'utf8').split('\n')[0], /^#!/, `${rel} keeps its shebang`);
  }
});

test('hard delete rolls back completely when a downstream write fails', async () => {
  // The success path proves the delete removes everything. This proves the
  // other half of "atomic": if anything fails partway, NOTHING is removed.
  // Failure is injected deterministically with a trigger that aborts the
  // deletion_event insert — the last write in the transaction, so by the time
  // it fires the entry, aliases, usage and history have already been deleted
  // inside the transaction. If the rollback were not real, this test would
  // find a half-destroyed entry.
  const auth = { reason: 'rollback regression', approvedBy: 'test' };
  const code = 'zzroll';
  db.prepare(`DELETE FROM change_log WHERE entry_id IN (SELECT id FROM entry WHERE code = ?)`).run(code);
  db.prepare(`DELETE FROM entry WHERE code = ?`).run(code);
  const made = rule.createEntry(db, { code, expansion: 'rollback fixture', type: 'expansion' }, auth);
  db.prepare(`INSERT INTO alias (entry_id, phrase) VALUES (?, 'zzroll-alias')`).run(made.id);
  db.prepare(`INSERT INTO usage (entry_id, count, source_tool) VALUES (?, 3, 'test')`).run(made.id);
  lifecycle.applyLifecycle(db, {
    ...auth, action: 'edit', code, confirm: code, expectedVersion: made.version,
    patch: { expansion: 'rollback fixture, edited' },
  });

  const snapshot = () => ({
    entry: db.prepare(`SELECT * FROM entry WHERE code = ?`).get(code),
    alias: db.prepare(`SELECT phrase FROM alias WHERE entry_id = ?`).all(made.id),
    usage: db.prepare(`SELECT count, source_tool FROM usage WHERE entry_id = ?`).all(made.id),
    history: (db.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entry_id = ?`).get(made.id) as { n: number }).n,
    fts: (db.prepare(`SELECT COUNT(*) AS n FROM entry_fts WHERE entry_fts MATCH ?`).get('"zzroll"') as { n: number }).n,
    events: (db.prepare(`SELECT COUNT(*) AS n FROM deletion_event`).get() as { n: number }).n,
  });
  const before = snapshot();
  assert.ok(before.entry, 'fixture exists');
  assert.equal(before.alias.length, 1);
  assert.equal(before.usage.length, 1);
  assert.ok(before.history >= 2);
  assert.equal(before.fts, 1, 'fixture is indexed');

  // Scratch-DB only: this trigger exists for the duration of the assertion.
  db.exec(`CREATE TRIGGER zz_fail_deletion BEFORE INSERT ON deletion_event
           BEGIN SELECT RAISE(ABORT, 'injected downstream failure'); END;`);
  try {
    assert.throws(
      () => lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code, confirm: code }),
      /injected downstream failure/,
      'the injected failure must propagate rather than being swallowed',
    );
    assert.deepEqual(snapshot(), before,
      'a failed delete leaves the entry, its aliases, its usage, its history, its FTS row and the deletion log exactly as they were');
  } finally {
    db.exec(`DROP TRIGGER zz_fail_deletion`);
  }

  // With the injected failure removed the same delete succeeds, proving the
  // rollback left the row in a workable state rather than a wedged one.
  const result = lifecycle.applyLifecycle(db, { ...auth, action: 'delete', code, confirm: code }) as { freed: boolean };
  assert.equal(result.freed, true);
  const after = snapshot();
  assert.equal(after.entry, undefined, 'the entry is gone once the injected failure is removed');
  assert.equal(after.alias.length, 0);
  assert.equal(after.usage.length, 0);
  assert.equal(after.history, 0);
  assert.equal(after.fts, 0);
  assert.equal(after.events, before.events + 1, 'and exactly one deletion event was written');
});

test('direct lifecycle writes retain the confirmation, version and audit guards', async () => {
  const code = 'pert';
  const original = db.prepare(`SELECT * FROM entry WHERE code = ?`).get(code) as EntryRow;
  const state = () => JSON.stringify({
    entry: db.prepare(`SELECT * FROM entry WHERE code = ?`).get(code),
    log: (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n,
    events: (db.prepare(`SELECT COUNT(*) AS n FROM deletion_event`).get() as { n: number }).n,
  });
  const post = (body: Record<string, unknown>) =>
    fetch(`${process.env.SHORT_URL}/api/entry/${code}/lifecycle`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  const base = { reason: 'direct local edit regression', approved_by: 'test', confirm: code };
  const patch = { expansion: 'locally editable regression fixture' };
  const before = state();
  for (const [body, expectedKind] of [
    [{ ...base, action: 'edit', patch, expected_version: original.version, approved_by: '' }, 'approver_required'],
    [{ ...base, action: 'delete', confirm: ` ${code} ` }, 'confirmation_mismatch'],
    [{ ...base, action: 'edit', patch }, 'version_required'],
  ] as [Record<string, unknown>, string][]) {
    const res = await post(body);
    assert.equal(res.status, 400, `${expectedKind} is refused`);
    assert.equal((await res.json() as { kind: string }).kind, expectedKind);
    assert.equal(state(), before, `${expectedKind} changed nothing`);
  }

  const edited = await post({ approved_by: base.approved_by, action: 'edit', patch, expected_version: original.version });
  assert.equal(edited.status, 200, 'a direct edit with actor and version succeeds');
  const row = () => db.prepare(`SELECT * FROM entry WHERE code = ?`).get(code) as EntryRow;
  assert.equal(row().expansion, patch.expansion);
  assert.equal(row().version, original.version + 1);
  const audit = db.prepare(`SELECT reason, approved_by FROM change_log WHERE entry_id = ? ORDER BY id DESC LIMIT 1`)
    .get(original.id) as { reason: string; approved_by: string };
  assert.deepEqual({ ...audit }, { reason: '', approved_by: base.approved_by });

  const afterEdit = state();
  const stale = await post({ ...base, action: 'edit', patch: { expansion: 'stale overwrite' }, expected_version: original.version });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { kind: string }).kind, 'stale_version');
  assert.equal(state(), afterEdit, 'a stale overwrite is refused and changes nothing');

  const retired = await post({ approved_by: base.approved_by, confirm: code, action: 'retire' });
  assert.equal(retired.status, 200);
  assert.equal(row().status, 'retired');
  assert.equal((await post({ approved_by: base.approved_by, confirm: code, action: 'restore' })).status, 200);
  assert.equal(row().status, 'active');
  assert.equal((await post({
    ...base, action: 'edit', expected_version: row().version,
    patch: { expansion: original.expansion },
  })).status, 200);
});

test('punctuated-code edit saves with no note or confirmation and ignores legacy confirmation', async () => {
  const code = 'r&a';
  const row = () => db.prepare(`SELECT * FROM entry WHERE code=?`).get(code) as EntryRow;
  const original = row();
  const post = (body: Record<string, unknown>) => fetch(`${process.env.SHORT_URL}/api/entry/${encodeURIComponent(code)}/lifecycle`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const base = { action: 'edit', approved_by: 'test', patch: { expansion: 'review and offer advice' } };
  const first = await post({ ...base, expected_version: original.version });
  assert.equal(first.status, 200, 'a plain Save needs no typed code or reason');
  assert.equal(row().expansion, base.patch.expansion);
  assert.equal(row().version, original.version + 1);
  const audit = () => db.prepare(`SELECT reason, approved_by FROM change_log WHERE entry_id=? ORDER BY id DESC LIMIT 1`)
    .get(original.id) as { reason: string; approved_by: string };
  assert.deepEqual({ ...audit() }, { reason: '', approved_by: 'test' });

  const current = row();
  const second = await post({ ...base, confirm: 'rna', reason: '', expected_version: current.version,
    patch: { expansion: 'review and advise on the subject' } });
  assert.equal(second.status, 200, 'an old tab sending rna cannot block editing r&a');
  assert.equal(row().expansion, 'review and advise on the subject');
  assert.equal(audit().reason, '');

  const beforeStale = row();
  const stale = await post({ ...base, expected_version: original.version });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { kind: string }).kind, 'stale_version');
  assert.deepEqual(row(), beforeStale, 'the relaxed form still protects a newer edit');
  assert.equal((await post({ action: 'edit', approved_by: 'test', expected_version: row().version,
    patch: { expansion: original.expansion } })).status, 200);
});

test('the documented status behaviour matches what the registry actually does', async () => {
  // The Docs status section teaches four claims using the real c/cc/cont
  // entries. Documentation that describes behaviour can drift from it silently,
  // so each claim is checked against the live registry rather than against the
  // prose that states it.
  const docs = readFileSync(new URL('../../ui/src/Doc.tsx', import.meta.url), 'utf8');
  const section = (() => {
    const at = docs.indexOf('id="status"');
    assert.notEqual(at, -1, 'the Docs have a status section');
    const end = docs.indexOf('id="browser"', at);
    return docs.slice(at, end);
  })();

  // It must name all four states and the three worked-example codes.
  for (const word of ['active', 'reserved', 'retired', 'deleted']) {
    assert.match(section.toLowerCase(), new RegExp(`\\b${word}\\b`), `the status section explains "${word}"`);
  }
  for (const code of ['c', 'cc', 'cont']) {
    assert.match(section, new RegExp(`<td>${code}</td>`), `the worked example includes ${code}`);
  }

  // Claim 1: an active code expands.
  assert.equal(api.resolve(db, 'cc').found, true, 'cc is active and resolves');

  // Claim 2: a single-character code expands ONLY as a whole message.
  const c = db.prepare(`SELECT status, standalone_only FROM entry WHERE code='c'`).get() as
    { status: string; standalone_only: number };
  assert.equal(c.status, 'active');
  assert.equal(c.standalone_only, 1, 'c is standalone-only, as the example says');
  assert.equal(rule.resolveText(db, 'c').text, 'continue', 'c expands alone');
  assert.equal(rule.resolveText(db, 'c when you get a chance').text, 'c when you get a chance',
    'and stays an ordinary letter inside a sentence');
  assert.match(rule.resolveText(db, 'cc when you get a chance').text, /^continue when you get a chance/,
    'while cc expands anywhere — the distinction the example draws');

  // Claim 3: a reserved entry never expands, yet still blocks its letters.
  const cont = db.prepare(`SELECT status FROM entry WHERE code='cont'`).get() as { status: string };
  assert.equal(cont.status, 'reserved', 'cont is reserved, as documented');
  assert.equal(api.resolve(db, 'cont').found, false, 'a reserved code does not expand');
  assert.ok(rule.collisionGuard(db, 'cont').length > 0, 'but it does block the letters');
  assert.throws(
    () => rule.createEntry(db, { code: 'cont', expansion: 'something else', type: 'expansion' },
      { reason: 'docs claim check', approvedBy: 'test' }),
    /collision guard/, 'so nobody can assign it a different meaning — the reason the row exists',
  );

  // Claim 4: deleting a reserved entry RELEASES the letters. This is the
  // consequence the section warns about, so it is asserted rather than assumed.
  const { availableActions } = await import('../core/lifecycle-availability.js');
  assert.deepEqual(
    availableActions({ status: 'reserved', class: null }), ['edit', 'delete'],
    'a reserved entry offers no retire/restore, so delete is the only way to release it',
  );
  lifecycle.applyLifecycle(db, {
    action: 'delete', code: 'cont', confirm: 'cont',
    reason: 'docs claim check — releasing a reserved code', approvedBy: 'test',
  });
  assert.deepEqual(rule.collisionGuard(db, 'cont'), [],
    'the letters are now free — exactly what the Docs warn deleting a reserved code does');

  // Put the block back, so the scratch registry ends as the seed left it.
  rule.createEntry(db, {
    code: 'cont', expansion: 'continue (models\u2019 preferred long-safe form)',
    type: 'expansion', status: 'reserved', layer: 'native',
  }, { reason: 'docs claim check cleanup', approvedBy: 'test' });
  assert.equal(
    (db.prepare(`SELECT status FROM entry WHERE code='cont'`).get() as { status: string }).status,
    'reserved',
  );
});

test('write routes accept a plain loopback request', async () => {
  const base = `http://127.0.0.1:${process.env.SHORT_PORT}`;
  const usageOf = () => (db.prepare(`SELECT COALESCE(SUM(count),0) AS n FROM usage WHERE source_tool='local-write-regression'`)
    .get() as { n: number }).n;
  const before = usageOf();
  const plain = await fetch(`${base}/api/usage`, {
    method: 'POST', body: JSON.stringify({ code: 'd', source_tool: 'local-write-regression' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(plain.status, 200);
  assert.equal(usageOf(), before + 1, 'the request recorded usage');
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200, 'GET routes remain available on loopback');
});

test('an unknown entry type or candidate decision is refused by name before SQLite sees it', async () => {
  const base = `http://127.0.0.1:${process.env.SHORT_PORT}`;
  const post = (path: string, body: Record<string, unknown>) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const entries = () => (db.prepare(`SELECT COUNT(*) AS n FROM entry`).get() as { n: number }).n;
  const before = entries();

  const typed = await post('/api/entry', { code: 'zztype', expansion: 'typed fixture', type: 'bogus', approved_by: 'test' });
  assert.equal(typed.status, 400);
  const typedBody = await typed.json() as { error: string; kind: string; valid: string[] };
  assert.equal(typedBody.kind, 'invalid_type');
  assert.deepEqual(typedBody.valid, ['expansion', 'term', 'directive']);
  assert.ok(!/constraint/i.test(typedBody.error), 'the message is the route\'s, not SQLite\'s constraint text');
  assert.equal(entries(), before, 'nothing was written');

  const decided = await post('/api/candidate/999999/decide', { decision: 'maybe', decided_by: 'test' });
  assert.equal(decided.status, 400);
  const decidedBody = await decided.json() as { error: string; kind: string; valid: string[] };
  assert.equal(decidedBody.kind, 'invalid_decision');
  assert.deepEqual(decidedBody.valid, ['ratified', 'rejected']);
  assert.ok(!/constraint/i.test(decidedBody.error));
});

test('a body that is not a JSON object, or is oversized, is refused with a named kind', async () => {
  const base = `http://127.0.0.1:${process.env.SHORT_PORT}`;
  const send = (body: string) => fetch(`${base}/api/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  for (const body of ['not json', '[1,2]', '"text"']) {
    const r = await send(body);
    assert.equal(r.status, 400, `${body} is refused`);
    const parsed = await r.json() as { kind: string; error: string };
    assert.equal(parsed.kind, 'invalid_json');
    assert.match(parsed.error, /not valid JSON|must be a JSON object/, 'the error is the route\'s own sentence');
  }
  const big = await send(JSON.stringify({ text: 'x'.repeat((1 << 20) + 16) }));
  assert.equal(big.status, 413);
  assert.equal((await big.json() as { kind: string }).kind, 'body_too_large');
  const ok = await send(JSON.stringify({ text: 'bc' }));
  assert.equal(ok.status, 200, 'the service still answers after refusing');
});
