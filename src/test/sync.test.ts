// Peer sync — replay, idempotence, ping-pong exclusion, conflict-to-candidate,
// aggregate merge, peer resolution.
//
// Both registries here are scratch databases this process created. The peer is a
// real second SQLite file in a temp directory — not a mock — because what is
// being tested is precisely the file-to-file path: copy, open, read the other
// seat's change_log, replay through the ordinary guards.
//
// The config file written below names this seat `linux` and pairs it with a
// peer seat `windows` whose state directory is the scratch peer directory.
// SHORT_SEAT pins the seat as well, so nothing depends on the host.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const scratch = mkdtempSync(join(tmpdir(), 'short-sync-test-'));
writeFileSync(join(scratch, 'config.json'), JSON.stringify({
  seat: 'linux', peer: { seat: 'windows', stateDir: join(scratch, 'peer') },
}));
process.env.SHORT_SEAT = 'linux';
process.env.SHORT_DB = join(scratch, 'local.db');
process.env.SHORT_STATE_DIR = scratch;   // config and default locations stay in scratch
process.env.SHORT_LOCAL_HOSTNAMES = 'devbox';
process.env.SHORT_VIEW_DIR = join(scratch, 'view');
process.env.SHORT_PORT = '47996';
process.env.SHORT_URL = 'http://127.0.0.1:47996';

const { openDb, closeDb } = await import('../core/db.js');
const rule = await import('../core/rule.js');
const lifecycle = await import('../core/lifecycle.js');
const api = await import('../core/api.js');
const { resolvePeer, syncFromPeer } = await import('../core/sync.js');
const { syncShape, syncShapeDigest } = await import('../core/sync-model.js');

const { Db } = await import('../core/sqlite.js');
const { mkdirSync, readFileSync } = await import('node:fs');
const { dirname } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const SCHEMA = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'core', 'schema.sql'), 'utf8');

let db: ReturnType<typeof openDb>;
/** The peer ('windows') registry: its own file, built with the same schema. */
let peerDir: string;
let peer: InstanceType<typeof Db>;

const AUTH = { reason: 'sync suite fixture', approvedBy: 'test' };

/** Write a change on the PEER, attributed to the peer's seat. */
function peerAdd(code: string, expansion: string, syncId = randomUUID()): void {
  const r = peer.prepare(
    `INSERT INTO entry (sync_id, code, expansion, type, tier, layer, status) VALUES (?, ?, ?, 'expansion', 'tail', 'personal', 'active')`,
  ).run(syncId, code, expansion);
  peer.prepare(
    `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin) VALUES (?, NULL, ?, 'peer add', 'owner', 'windows')`,
  ).run(r.lastInsertRowid, `${code} = ${expansion} (expansion, active)`);
}

function peerEdit(code: string, to: string): void {
  const row = peer.prepare('SELECT * FROM entry WHERE code = ?').get(code) as { id: number; expansion: string; definition: string | null; semantics: string | null; status: string };
  const before = JSON.stringify({ expansion: row.expansion, definition: row.definition, semantics: row.semantics, status: row.status });
  peer.prepare('UPDATE entry SET expansion = ?, version = version + 1 WHERE id = ?').run(to, row.id);
  const after = JSON.stringify({ expansion: to, definition: row.definition, semantics: row.semantics, status: row.status });
  peer.prepare(
    `INSERT INTO change_log (entry_id, old, new, reason, approved_by, origin) VALUES (?, ?, ?, 'peer edit', 'owner', 'windows')`,
  ).run(row.id, before, after);
}

function peerDelete(code: string): void {
  const row = peer.prepare('SELECT * FROM entry WHERE code = ?').get(code) as {
    id: number; sync_id: string; expansion: string; definition: string | null; semantics: string | null; status: string;
  };
  const hash = syncShapeDigest(syncShape(row));
  peer.transaction(() => {
    peer.prepare('DELETE FROM change_log WHERE entry_id=?').run(row.id);
    peer.prepare('DELETE FROM usage WHERE entry_id=?').run(row.id);
    peer.prepare('DELETE FROM entry WHERE id=?').run(row.id);
    peer.prepare(
      `INSERT INTO deletion_event (code, sync_id, shape_hash, actor, reason, origin)
       VALUES (?, ?, ?, 'owner', 'peer delete', 'windows')`,
    ).run(code, row.sync_id, hash);
  })();
}

before(() => {
  db = openDb();
  peerDir = join(scratch, 'peer');
  mkdirSync(peerDir, { recursive: true });
  peer = new Db(join(peerDir, 'short.db'));
  peer.exec('PRAGMA journal_mode = WAL');
  peer.exec(SCHEMA);
});

after(() => {
  peer.close();
  closeDb();
  rmSync(scratch, { recursive: true, force: true });
});

test('a peer creation replays here, and a second run replays nothing', () => {
  peerAdd('zzs1', 'sync fixture one');

  const first = syncFromPeer(db, { peerDir });
  assert.equal(first.reachable, true, 'the peer registry was found');
  assert.equal(first.replayed, 1, 'one change replayed');
  assert.equal(first.conflicts, 0);
  const here = api.getEntry(db, 'zzs1') as { expansion: string } | null;
  assert.ok(here, 'the entry exists on this seat now');
  assert.equal(here.expansion, 'sync fixture one');

  const second = syncFromPeer(db, { peerDir });
  assert.equal(second.examined, 0, 'the watermark advanced — nothing is re-examined');
  assert.equal(second.replayed, 0, 'a second run replays nothing');
});

test('a replayed change keeps the peer\'s origin, so it can never bounce back', () => {
  const row = db.prepare(
    `SELECT cl.origin AS origin FROM change_log cl JOIN entry e ON e.id = cl.entry_id WHERE e.code = 'zzs1' ORDER BY cl.id DESC LIMIT 1`,
  ).get() as { origin: string };
  assert.equal(row.origin, 'windows', 'the change is attributed to the seat that made it');

  // And the local seat's own changes are attributed to the local seat: the peer
  // selects on origin, so these are the only rows it will ever take from us.
  rule.createEntry(db, { code: 'zzs2', expansion: 'local only', type: 'expansion' }, AUTH);
  const mine = db.prepare(
    `SELECT cl.origin AS origin FROM change_log cl JOIN entry e ON e.id = cl.entry_id WHERE e.code = 'zzs2' ORDER BY cl.id DESC LIMIT 1`,
  ).get() as { origin: string };
  assert.equal(mine.origin, 'linux');
});

test('a peer edit replays when this seat is where the peer left it', () => {
  peerEdit('zzs1', 'sync fixture one, edited');
  const r = syncFromPeer(db, { peerDir });
  assert.equal(r.replayed, 1);
  assert.equal(r.conflicts, 0);
  assert.equal((api.getEntry(db, 'zzs1') as { expansion: string }).expansion, 'sync fixture one, edited');
});

test('the same code changed on BOTH seats becomes a candidate, never a silent winner', () => {
  // Diverge deliberately: the peer edits from its state, we edit from ours.
  const local = db.prepare('SELECT * FROM entry WHERE code = ?').get('zzs1') as { version: number };
  lifecycle.applyLifecycle(db, {
    action: 'edit', code: 'zzs1', confirm: 'zzs1', reason: 'local divergence', approvedBy: 'test',
    patch: { expansion: 'changed here' }, expectedVersion: local.version,
  });
  peerEdit('zzs1', 'changed there');

  const r = syncFromPeer(db, { peerDir });
  assert.equal(r.conflicts, 1, 'the divergence is a conflict');
  assert.equal(r.replayed, 0, 'and nothing was applied over the local value');
  assert.equal((api.getEntry(db, 'zzs1') as { expansion: string }).expansion, 'changed here',
    'the local value stands until the owner decides');
  const cand = db.prepare("SELECT meaning FROM candidate WHERE candidate_code = 'zzs1' AND status = 'proposed'").get() as { meaning: string } | undefined;
  assert.ok(cand, 'a candidate row carries the decision to the owner');
  assert.match(cand.meaning, /sync conflict \(windows\)/);
});

test('a code added on both seats with the SAME meaning is not a conflict', () => {
  const sharedId = randomUUID();
  rule.createEntry(db, { code: 'zzs3', expansion: 'agreed meaning', type: 'expansion', syncId: sharedId }, AUTH);
  peerAdd('zzs3', 'agreed meaning', sharedId);
  const r = syncFromPeer(db, { peerDir });
  assert.equal(r.conflicts, 0, 'identical additions agree');
  assert.ok(r.alreadyPresent >= 1, 'and are counted as already present');
});

test('independent same-code creations conflict even when their wording matches', () => {
  rule.createEntry(db, { code: 'zzsid', expansion: 'same words', type: 'expansion' }, AUTH);
  peerAdd('zzsid', 'same words');
  const r = syncFromPeer(db, { peerDir });
  assert.equal(r.conflicts, 1);
  const c = db.prepare("SELECT kind, payload FROM candidate WHERE candidate_code='zzsid' AND status='proposed'").get() as { kind: string; payload: string };
  assert.equal(c.kind, 'sync_conflict');
  assert.equal(JSON.parse(c.payload).operation, 'create');
});

test('aggregates merge by code and re-merge idempotently', () => {
  const entry = peer.prepare("SELECT id FROM entry WHERE code = 'zzs1'").get() as { id: number };
  peer.prepare(`INSERT INTO usage (entry_id, count, last_used, source_tool) VALUES (?, 40, date('now'), 'cli')`).run(entry.id);
  db.prepare("INSERT OR IGNORE INTO sync_meta (key,value) VALUES ('shared_seed','zero-fixture')").run();

  const before = api.stat(db).usageTotal;
  const first = syncFromPeer(db, { peerDir });
  assert.ok(first.usageRows >= 1, 'the peer\'s usage rows were taken');
  const after = api.stat(db).usageTotal;
  assert.equal(after, before + 40, 'the peer\'s count is added to the total');

  // The peer's ABSOLUTE totals are stored per seat and replaced, so running again
  // cannot double-count — which summing deltas into `usage` would have done.
  syncFromPeer(db, { peerDir });
  assert.equal(api.stat(db).usageTotal, after, 'a second merge changes nothing');

  const row = api.listRegistry(db).find((r) => r.code === 'zzs1');
  assert.equal(row?.usage_count, 40, 'the registry row shows both seats\' usage');
});

test('a creation row whose meaning was later edited on the peer is not a conflict', () => {
  // The shape a seeded registry produces: the peer created a code, then edited
  // it, and both seats now hold the edited value. Compared against the CREATION
  // text alone this looks like a disagreement; compared against the peer's
  // current row it is agreement. (Two live entries hit this on the first real
  // sync after seeding, which is why it has a test.)
  peerAdd('zzs4', 'original meaning');
  syncFromPeer(db, { peerDir });                       // both seats now hold the original
  peerEdit('zzs4', 'revised meaning');
  syncFromPeer(db, { peerDir });                       // …and both now hold the revision
  assert.equal((api.getEntry(db, 'zzs4') as { expansion: string }).expansion, 'revised meaning');

  // Replay the whole log from scratch: the creation row is seen again, and must
  // still not be read as a conflict against the value it was later edited to.
  db.prepare("UPDATE peer SET last_change_log_id = 0 WHERE seat = 'windows'").run();
  syncFromPeer(db, { peerDir });
  const conflicts = db.prepare("SELECT COUNT(*) n FROM candidate WHERE candidate_code = 'zzs4'").get() as { n: number };
  // Scoped to this code on purpose: the full replay also re-examines the
  // deliberate divergence an earlier test created on zzs1, which SHOULD still
  // be a conflict. Asserting zero conflicts overall would assert that away.
  assert.equal(conflicts.n, 0, 'no candidate was raised against the entry\'s own later value');
});

test('an unreachable peer reports, it does not throw', () => {
  const r = syncFromPeer(db, { peerDir: join(scratch, 'nowhere') });
  assert.equal(r.reachable, false);
  assert.equal(r.replayed, 0);
  assert.match(r.note ?? '', /no peer registry/);
});

test('stat and the generated view carry the seat and the peer watermark', async () => {
  const s = api.stat(db) as { seat: string; peer: { seat: string; last_change_log_id: number }[] };
  assert.equal(s.seat, 'linux');
  assert.equal(s.peer[0]?.seat, 'windows');
  assert.ok(s.peer[0].last_change_log_id > 0, 'the watermark is recorded');

  const { generateView } = await import('../core/view.js');
  generateView(db);
  const view = readFileSync(join(process.env.SHORT_VIEW_DIR!, 'stat.md'), 'utf8');
  assert.match(view, /Recorded uses on this seat \(linux\)/);
  assert.match(view, /Peer `windows` last synced/);
});

test('a peer delete never removes a locally changed entry', () => {
  peerAdd('zzdel1', 'delete base');
  syncFromPeer(db, { peerDir });
  const local = db.prepare("SELECT version FROM entry WHERE code='zzdel1'").get() as { version: number };
  lifecycle.applyLifecycle(db, {
    action: 'edit', code: 'zzdel1', confirm: 'zzdel1', reason: 'local changed before peer delete', approvedBy: 'test',
    patch: { expansion: 'delete locally changed' }, expectedVersion: local.version,
  });
  peerDelete('zzdel1');
  const r = syncFromPeer(db, { peerDir });
  assert.equal(r.deletionsReplayed, 0);
  assert.equal(r.conflicts, 1);
  assert.equal((api.getEntry(db, 'zzdel1') as { expansion: string }).expansion, 'delete locally changed');
  const c = db.prepare("SELECT kind, payload FROM candidate WHERE candidate_code='zzdel1' AND status='proposed'").get() as { kind: string; payload: string };
  assert.equal(c.kind, 'sync_conflict');
  assert.equal(JSON.parse(c.payload).operation, 'delete');
});

test('a deleted code recreated locally is preserved as a conflict', () => {
  peerAdd('zzdel2', 'delete original');
  syncFromPeer(db, { peerDir });
  peerDelete('zzdel2');
  const local = db.prepare("SELECT * FROM entry WHERE code='zzdel2'").get() as { id: number };
  db.prepare('DELETE FROM change_log WHERE entry_id=?').run(local.id);
  db.prepare("DELETE FROM entry WHERE code='zzdel2'").run();
  rule.createEntry(db, { code: 'zzdel2', expansion: 'recreated here', type: 'expansion' }, AUTH);
  const r = syncFromPeer(db, { peerDir });
  assert.equal(r.deletionsReplayed, 0);
  assert.equal(r.conflicts, 1);
  assert.equal((api.getEntry(db, 'zzdel2') as { expansion: string }).expansion, 'recreated here');
});

test('replication ids are never reused after the highest row is removed', () => {
  peerAdd('zzseq1', 'sequence one');
  const first = peer.prepare("SELECT MAX(id) id FROM change_log").get() as { id: number };
  const entry = peer.prepare("SELECT id FROM entry WHERE code='zzseq1'").get() as { id: number };
  peer.prepare('DELETE FROM change_log WHERE id=?').run(first.id);
  peer.prepare('DELETE FROM entry WHERE id=?').run(entry.id);
  peerAdd('zzseq2', 'sequence two');
  const second = peer.prepare("SELECT MAX(id) id FROM change_log").get() as { id: number };
  assert.ok(second.id > first.id, `${second.id} must be greater than deleted ${first.id}`);
});

test('keep local is an audited registry decision with peer-before/local-after shapes', () => {
  peerAdd('zzkeep', 'keep base');
  syncFromPeer(db, { peerDir });
  const local = db.prepare("SELECT version FROM entry WHERE code='zzkeep'").get() as { version: number };
  lifecycle.applyLifecycle(db, {
    action: 'edit', code: 'zzkeep', confirm: 'zzkeep', reason: 'local keep value', approvedBy: 'test',
    patch: { expansion: 'keep local value' }, expectedVersion: local.version,
  });
  peerEdit('zzkeep', 'peer proposed value');
  syncFromPeer(db, { peerDir });
  const c = db.prepare("SELECT id FROM candidate WHERE candidate_code='zzkeep' AND status='proposed' ORDER BY id DESC LIMIT 1").get() as { id: number };
  api.decideCandidate(db, c.id, 'rejected', 'owner-test');
  const audit = db.prepare("SELECT old, new, approved_by, origin FROM change_log WHERE entry_id=(SELECT id FROM entry WHERE code='zzkeep') ORDER BY id DESC LIMIT 1").get() as { old: string; new: string; approved_by: string; origin: string };
  assert.equal(JSON.parse(audit.old).expansion, 'peer proposed value');
  assert.equal(JSON.parse(audit.new).expansion, 'keep local value');
  assert.equal(audit.approved_by, 'owner-test');
  assert.equal(audit.origin, 'linux');
});

test('accept peer applies a conflicting value without the create-collision dead end', () => {
  peerAdd('zzaccept', 'accept peer value');
  rule.createEntry(db, { code: 'zzaccept', expansion: 'local conflicting value', type: 'expansion' }, AUTH);
  syncFromPeer(db, { peerDir });
  const c = db.prepare("SELECT id FROM candidate WHERE candidate_code='zzaccept' AND status='proposed' ORDER BY id DESC LIMIT 1").get() as { id: number };
  api.decideCandidate(db, c.id, 'ratified', 'owner-test');
  const row = db.prepare("SELECT expansion FROM entry WHERE code='zzaccept'").get() as { expansion: string };
  assert.equal(row.expansion, 'accept peer value');
  const audit = db.prepare("SELECT approved_by, origin FROM change_log WHERE entry_id=(SELECT id FROM entry WHERE code='zzaccept') ORDER BY id DESC LIMIT 1").get() as { approved_by: string; origin: string };
  assert.equal(audit.approved_by, 'owner-test');
  assert.equal(audit.origin, 'windows');
});

test('one shared seed baseline is counted once, then both seats add deltas idempotently', () => {
  peerAdd('zzbase', 'baseline aggregate');
  syncFromPeer(db, { peerDir });
  const localId = (db.prepare("SELECT id FROM entry WHERE code='zzbase'").get() as { id: number }).id;
  const peerId = (peer.prepare("SELECT id FROM entry WHERE code='zzbase'").get() as { id: number }).id;
  db.prepare("INSERT INTO usage (entry_id,count,last_used,source_tool) VALUES (?,40,date('now'),'fixture')").run(localId);
  peer.prepare("INSERT INTO usage (entry_id,count,last_used,source_tool) VALUES (?,40,date('now'),'fixture')").run(peerId);
  db.prepare("INSERT INTO sync_usage_baseline (code,count) VALUES ('zzbase',40)").run();
  const localRun = Number(db.prepare("INSERT INTO corpus_run (started_at,finished_at,message_count,source_note) VALUES (datetime('now'),datetime('now'),1,'fixture')").run().lastInsertRowid);
  const peerRun = Number(peer.prepare("INSERT INTO corpus_run (started_at,finished_at,message_count,source_note) VALUES (datetime('now'),datetime('now'),1,'fixture')").run().lastInsertRowid);
  db.prepare("INSERT INTO corpus_term (term,week,count,run_id) VALUES ('baselineword','2026-W39',12,?)").run(localRun);
  peer.prepare("INSERT INTO corpus_term (term,week,count,run_id) VALUES ('baselineword','2026-W39',12,?)").run(peerRun);
  db.prepare("INSERT INTO sync_corpus_baseline (term,week,count) VALUES ('baselineword','2026-W39',12)").run();
  db.prepare("INSERT OR REPLACE INTO sync_meta (key,value) VALUES ('shared_seed','fixture')").run();
  syncFromPeer(db, { peerDir });
  assert.equal(api.listRegistry(db).find((x) => x.code === 'zzbase')?.usage_count, 40);
  assert.equal(api.stat(db).corpusTotal, 12);
  db.prepare("UPDATE usage SET count=count+3 WHERE entry_id=? AND source_tool='fixture'").run(localId);
  peer.prepare("UPDATE usage SET count=count+5 WHERE entry_id=? AND source_tool='fixture'").run(peerId);
  db.prepare("UPDATE corpus_term SET count=count+2 WHERE term='baselineword' AND week='2026-W39'").run();
  peer.prepare("UPDATE corpus_term SET count=count+4 WHERE term='baselineword' AND week='2026-W39'").run();
  syncFromPeer(db, { peerDir });
  assert.equal(api.listRegistry(db).find((x) => x.code === 'zzbase')?.usage_count, 48);
  assert.equal(api.stat(db).corpusTotal, 18);
  syncFromPeer(db, { peerDir });
  assert.equal(api.listRegistry(db).find((x) => x.code === 'zzbase')?.usage_count, 48);
  assert.equal(api.stat(db).corpusTotal, 18);
});

test('peer resolution: configured peer, a named directory with its own config, and no peer at all', () => {
  assert.deepEqual(resolvePeer(), { seat: 'windows', dir: peerDir }, 'the configured peer is the default');
  // A directory other than the configured one is identified by its own config.json.
  const other = join(scratch, 'other-peer');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'config.json'), JSON.stringify({ seat: 'laptop' }));
  assert.deepEqual(resolvePeer({ peerDir: other }), { seat: 'laptop', dir: other });
  // A peer that claims this seat's own id is refused before anything is read.
  writeFileSync(join(other, 'config.json'), JSON.stringify({ seat: 'linux' }));
  const self = syncFromPeer(db, { peerDir: other });
  assert.equal(self.reachable, false);
  assert.match(self.note ?? '', /this seat's own/);
  // A directory with no registry is reported, not treated as an empty registry.
  writeFileSync(join(other, 'config.json'), JSON.stringify({ seat: 'laptop' }));
  const empty = syncFromPeer(db, { peerDir: other });
  assert.equal(empty.reachable, false);
  assert.match(empty.note ?? '', /no peer registry/);
  // An unpaired install: no peer in the config. Sync reports it and changes nothing.
  const saved = process.env.SHORT_CONFIG;
  process.env.SHORT_CONFIG = join(scratch, 'no-such-config.json');
  try {
    const before = db.prepare('SELECT COUNT(*) AS n FROM change_log').get() as { n: number };
    const alone = syncFromPeer(db);
    assert.equal(alone.peer, null);
    assert.equal(alone.reachable, false);
    assert.match(alone.note ?? '', /no peer configured/);
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM change_log').get(), before, 'nothing was written');
  } finally {
    if (saved === undefined) delete process.env.SHORT_CONFIG; else process.env.SHORT_CONFIG = saved;
  }
});
