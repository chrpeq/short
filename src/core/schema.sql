-- short.db schema. Runs on every open, so every statement is idempotent;
-- column additions that SQLite cannot express that way live in db.ts.
-- Table names are singular.
-- The core service is the only writer; clients go through the six-op API.
-- Connection pragmas (WAL, foreign keys) are set by db.ts when it opens.

CREATE TABLE IF NOT EXISTS entry (
  id          INTEGER PRIMARY KEY,
  sync_id     TEXT UNIQUE,
  code        TEXT NOT NULL UNIQUE,
  expansion   TEXT NOT NULL,
  definition  TEXT,              -- mandatory when type='term' (enforced in rule.ts)
  semantics   TEXT,              -- mandatory when type='directive' (enforced in rule.ts)
  type        TEXT NOT NULL CHECK (type IN ('expansion','term','directive')),
  tier        TEXT NOT NULL CHECK (tier IN ('premium','scarce','standard','tail')),
  layer       TEXT NOT NULL CHECK (layer IN ('native','core','personal','domain')),
  family_id   INTEGER REFERENCES family(id),
  scope       TEXT NOT NULL DEFAULT 'global',
  status      TEXT NOT NULL CHECK (status IN ('active','candidate','reserved','retired')),
  -- premium alone-position rule: 1 = resolves only as a standalone message/reply token
  standalone_only INTEGER NOT NULL DEFAULT 0,
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS alias (
  id        INTEGER PRIMARY KEY,
  entry_id  INTEGER NOT NULL REFERENCES entry(id) ON DELETE CASCADE,
  phrase    TEXT NOT NULL UNIQUE,   -- an alternative code or phrasing mapping to the entry
  weight    REAL NOT NULL DEFAULT 1.0,
  source    TEXT NOT NULL DEFAULT 'registry'
);

CREATE TABLE IF NOT EXISTS family (
  id           INTEGER PRIMARY KEY,
  root_code    TEXT NOT NULL UNIQUE,
  grammar_note TEXT
);

CREATE TABLE IF NOT EXISTS usage (
  id          INTEGER PRIMARY KEY,
  entry_id    INTEGER NOT NULL REFERENCES entry(id) ON DELETE CASCADE,
  count       INTEGER NOT NULL DEFAULT 0,
  last_used   TEXT,
  source_tool TEXT NOT NULL,
  UNIQUE (entry_id, source_tool)
);

CREATE TABLE IF NOT EXISTS benchmark (
  id                INTEGER PRIMARY KEY,
  code              TEXT NOT NULL,
  candidate_meaning TEXT NOT NULL,
  model             TEXT NOT NULL,
  model_version     TEXT,
  direction         TEXT NOT NULL CHECK (direction IN ('code_to_meaning','meaning_to_code','both')),
  result            TEXT,
  flip_adversarial  INTEGER,
  class             TEXT CHECK (class IN ('A','B','C','D','X')),
  tested_at         TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS benchmark_code_idx ON benchmark(code);

CREATE TABLE IF NOT EXISTS candidate (
  id               INTEGER PRIMARY KEY,
  meaning          TEXT NOT NULL,
  candidate_code   TEXT NOT NULL,
  utility_score    REAL,
  component_scores TEXT,           -- JSON: {F, S_keys, S_recall, R_interp, B_family, C_collision}
  status           TEXT NOT NULL DEFAULT 'proposed'
                   CHECK (status IN ('proposed','ratified','rejected')),
  decided_by       TEXT,
  decided_at       TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  kind             TEXT NOT NULL DEFAULT 'proposal'
                   CHECK (kind IN ('proposal','sync_conflict')),
  payload          TEXT,
  UNIQUE (candidate_code, meaning)
);

CREATE TABLE IF NOT EXISTS change_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    INTEGER REFERENCES entry(id),
  old         TEXT,
  new         TEXT,
  reason      TEXT NOT NULL,
  approved_by TEXT NOT NULL,       -- no-silent-remapping: every change names its approver
  at          TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  origin      TEXT NOT NULL DEFAULT 'unknown'
);

-- Corpus support.
-- corpus_run records each rolling-ingestion pass; corpus_term holds the
-- aggregate frequency table the optimiser reads. Aggregates only — no message
-- text is stored.
CREATE TABLE IF NOT EXISTS corpus_run (
  id            INTEGER PRIMARY KEY,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  message_count INTEGER,
  source_note   TEXT
);

CREATE TABLE IF NOT EXISTS corpus_term (
  id         INTEGER PRIMARY KEY,
  term       TEXT NOT NULL,
  week       TEXT NOT NULL,          -- ISO week key (yyyy-Www) for the F >= 3/wk x 4wk rule
  count      INTEGER NOT NULL,
  run_id     INTEGER NOT NULL REFERENCES corpus_run(id) ON DELETE CASCADE,
  UNIQUE (term, week, run_id)
);
CREATE INDEX IF NOT EXISTS corpus_term_term_idx ON corpus_term(term, week);

-- FTS over expansions/definitions for search_meaning's second stage.
CREATE VIRTUAL TABLE IF NOT EXISTS entry_fts USING fts5(
  code, expansion, definition, semantics,
  content='entry', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS entry_fts_ai AFTER INSERT ON entry BEGIN
  INSERT INTO entry_fts(rowid, code, expansion, definition, semantics)
  VALUES (new.id, new.code, new.expansion, new.definition, new.semantics);
END;
CREATE TRIGGER IF NOT EXISTS entry_fts_ad AFTER DELETE ON entry BEGIN
  INSERT INTO entry_fts(entry_fts, rowid, code, expansion, definition, semantics)
  VALUES ('delete', old.id, old.code, old.expansion, old.definition, old.semantics);
END;
CREATE TRIGGER IF NOT EXISTS entry_fts_au AFTER UPDATE ON entry BEGIN
  INSERT INTO entry_fts(entry_fts, rowid, code, expansion, definition, semantics)
  VALUES ('delete', old.id, old.code, old.expansion, old.definition, old.semantics);
  INSERT INTO entry_fts(rowid, code, expansion, definition, semantics)
  VALUES (new.id, new.code, new.expansion, new.definition, new.semantics);
END;

-- Hard-delete accountability. Deliberately MINIMAL and content-free: code,
-- actor, reason, timestamp only.
-- The deleted expansion, definition, semantics, aliases, usage, and prior
-- change history are NOT retained here; a hard delete is a real registry
-- deletion, not a soft archive. Never consulted by the collision guard: a
-- deletion event must not itself keep a freed code blocked.
CREATE TABLE IF NOT EXISTS deletion_event (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  code   TEXT NOT NULL,
  sync_id TEXT,
  shape_hash TEXT,
  actor  TEXT NOT NULL,           -- approved_by: who authorised the deletion
  reason TEXT NOT NULL,           -- mandatory, same no-silent-remapping contract
  at     TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  origin TEXT NOT NULL DEFAULT 'unknown'
);
CREATE INDEX IF NOT EXISTS deletion_event_code_idx ON deletion_event(code);

-- ── Peer replication ─────────────────────────────────────────────────────────
-- Two paired seats each run their own instance over their own copy of
-- this schema; neither is master. change_log is the replication stream, and
-- change_log.origin (added by the guarded migration in db.ts, because SQLite has
-- no ADD COLUMN IF NOT EXISTS) names the seat that made each change so a row is
-- never replayed back at the seat it came from.

CREATE TABLE IF NOT EXISTS peer (
  seat                   TEXT PRIMARY KEY,       -- the OTHER seat's id
  last_change_log_id     INTEGER NOT NULL DEFAULT 0,
  last_deletion_event_id INTEGER NOT NULL DEFAULT 0,
  last_benchmark_id      INTEGER NOT NULL DEFAULT 0,
  synced_at              TEXT,
  note                   TEXT
);

-- Aggregates arrive as the peer's CURRENT totals, not as deltas, and are stored
-- in their own tables keyed by seat. Replacing a seat's rows on every sync makes
-- a re-run idempotent by construction — summing the peer's absolute counts into
-- `usage` would double-count on the second run, and widening usage's UNIQUE
-- constraint would mean rebuilding a live table under foreign keys for no gain.
-- Readers (listRegistry, stat, the views) add these to the local numbers.
CREATE TABLE IF NOT EXISTS peer_usage (
  seat        TEXT NOT NULL,
  code        TEXT NOT NULL,       -- by CODE: entry ids are per-seat and mean nothing across a peer
  source_tool TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  last_used   TEXT,
  PRIMARY KEY (seat, code, source_tool)
);

CREATE TABLE IF NOT EXISTS peer_corpus_term (
  seat  TEXT NOT NULL,
  term  TEXT NOT NULL,
  week  TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (seat, term, week)
);
CREATE INDEX IF NOT EXISTS peer_corpus_term_idx ON peer_corpus_term(term, week);

-- Exact common-seed ownership. Readers calculate owner totals as local + peer -
-- baseline, so the seed history present in both databases is counted once.
CREATE TABLE IF NOT EXISTS sync_usage_baseline (
  code  TEXT PRIMARY KEY,
  count INTEGER NOT NULL CHECK (count >= 0)
);

CREATE TABLE IF NOT EXISTS sync_corpus_baseline (
  term  TEXT NOT NULL,
  week  TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (term, week)
);

CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
