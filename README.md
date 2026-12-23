# short

A shorthand registry for AI chat. You type short codes to your AI assistants — `bc` for "because", `r&a` for "review and advise", `ws` for "workspace" — and `short` keeps those codes, their meanings and the rules for assigning them in one local SQLite registry that every assistant can read through MCP, while you manage it from a CLI or a browser page.

It was built to run the author's own Linux workstation, where it is the single source of meaning for the shorthand used with Claude Code, Codex and other AI tools.

Source: `https://github.com/chrpeq/short`. A companion page, `https://rpeq.com.au/ai-system/short`, carries the downloadable archive of this release and the write-up behind it.

## The problem it solves

Personal shorthand drifts. A code gets reused for a second meaning, two codes end up meaning the same thing, a one-letter code that should only stand alone starts being read mid-sentence, and a copied list of codes in one assistant's instructions falls out of date with the list in another. Models also read abbreviations their own way: `eff` is not reliably "efficient" to a model, however obvious it is to you.

`short` makes the registry the one authority and puts the guards where they cannot be skipped:

- **One lookup for every assistant.** AI tools resolve codes live over MCP (`resolve`, `get_entry`, `search_meaning`, …); nothing is pasted into instruction files to go stale.
- **Assignment guards.** A new code must clear every namespace (existing entries at any status, aliases, codes a benchmark found ambiguous, reply-addressing tokens like `#3`), may not duplicate the words of an unrelated active code (case, punctuation and word order are normalised; deliberate variants must share one family), and a one-character code only ever resolves as a whole message.
- **An audited lifecycle.** Every change records who made it; edits must quote the version they replace; retire, restore and delete need the code repeated; a hard delete leaves a content-free record.
- **A model-probe benchmark.** Each code is classed A–X by how two model CLIs (`codex exec`, `claude -p`) read it with no glossary, so you can see which codes a model will misread before relying on them.

## How it compares

Text expanders (espanso, editor snippets) expand on the typing side: the chat receives full words and the abbreviation never reaches the model. `short` keeps the code short in the chat and lets the assistant resolve it, which also works for codes that are instructions ("directives") rather than words. MCP "memory" servers store free-form notes for a model; `short` stores a narrow, typed vocabulary with assignment rules, history and a benchmark. If all you want is fewer keystrokes in one editor, a text expander is simpler.

## How it works

```text
CLIENTS   browser UI (http://127.0.0.1:4780) · CLI `short` · MCP server `short-mcp`
    ↓     thin — no rule lives in a client
CORE      node dist/core/server.js — HTTP on 127.0.0.1:4780 only
          business rules, lifecycle, export, corpus, benchmark, optimiser, sync
    ↓
SQLITE    <state dir>/short.db — the only authoritative store (WAL)
```

| Path | What it holds |
|---|---|
| `src/core/` | The service: schema, rules (`rule.ts`), lifecycle transitions (`lifecycle.ts`), the API, exports and their sanitiser, corpus, benchmark and probe sources, optimiser, peer sync, and `paths.ts` — the only module allowed to name a state location |
| `src/cli/main.ts` | The `short` CLI (with an fzf picker when run interactively) |
| `src/mcp/main.ts` | The MCP stdio server, a thin proxy to the core |
| `src/eval/benchmark-replay.ts` | The benchmark evaluation over recorded model answers |
| `eval/fixtures/` | Recorded and synthetic benchmark answers |
| `ui/` | React + Vite browser UI, served by the core at `/` |
| `deploy/short.service` | A systemd unit |

Key decisions and their trade-offs:

- **Loopback only, no accounts.** The service binds `127.0.0.1` and has no sign-in: on a single-user machine the network boundary is the access boundary. It is not meant to be exposed to a network.
- **Rules in the core, clients thin.** CLI, MCP and UI all call the same HTTP API, so no surface can bypass a guard. There is exactly one mutation path for an existing entry (`POST /api/entry/<code>/lifecycle`).
- **Built-in SQLite.** The registry uses Node's own `node:sqlite` (Node 24+), so installing needs no native build step.
- **Over-scrub rather than leak.** The portable export truncates a field at the first token that looks like a local reference (path, host, URL, address); losing a field tail is the designed failure, never emitting a path.
- **The registry is authoritative; files are snapshots.** Generated views and exports state their generation time inside the file and are never read back by a lookup.

### Entry lifecycle

Four owner actions over an existing entry, identical in the CLI, the browser UI and MCP (`edit_entry`, `retire_entry`, `restore_entry`, `delete_entry`):

| Action | Effect | Reversible |
|---|---|---|
| **edit** | Changes the expansion, definition or semantics. Refused if nothing differs or if the version you quote is no longer current (`stale_version`). Every surface requires the version — none fills it in for you. | n/a |
| **retire** | `→ retired`. Stops resolving, keeps the history, and still blocks the letters from being reassigned. | yes, via restore |
| **restore** | `retired → active`. Refused when the code's current benchmark class is X, when all 15 premium (one-character) slots are taken, or when an unrelated active code already owns its words. | yes, via retire |
| **delete** | Removes the entry, its aliases, usage and history in one transaction, keeping only a content-free deletion record. | no |

### The benchmark

`short benchmark <code…>` probes each code with two context frames (the bare code, and the code inside a short command sentence) and in the other direction (the meaning, asking for an abbreviation). Codes of one or two characters also get an adversarial probe against an independently identified competing reading. Classes:

| Class | Meaning |
|---|---|
| A | Every model reads the code as meant in both frames and would itself propose it |
| B | Every model reads it as meant in at least one frame |
| C | At least one model does |
| D | No model does |
| X | Poisoned: a dominant, consistent competing reading that survives the adversarial check. A class-X code cannot be assigned or restored |

A model whose CLI fails is recorded as a probe error and never counts as evidence; classes A and B need answers from every model.

Answers come from a **probe source**: the live CLIs on `PATH`, or a recorded fixture (`--fixtures <file>` or `SHORT_BENCH_FIXTURES`). With neither, the command refuses with "no probe source" and a non-zero exit, and records nothing. If a source exists but no model gives a usable answer for a code, the run refuses with "no usable answer" in the same way: a class is only ever stored when some model actually answered. The fixture format is `short-benchmark-fixture/1`; `eval/fixtures/benchmark-replay.json` holds two runs recorded verbatim from `codex exec` (codex-cli 0.148.0) and `claude -p` (Claude Code 2.1.236) on 2026-09-07 — `eff` (class D) and `effcy` (class B) — and four synthetic cases, each labelled as such, written to exercise the A, C, X and missing-model paths. The recorded answers are verbatim except one expletive in the `eff` case, masked for publication (`F***`); masking does not change its class.

### Peer sync (optional)

Two installs that share a disk but never run at the same time — the two operating systems of a dual-boot machine — can be paired. `short sync` copies the peer's database to a temporary directory, replays the changes the peer made that this install has not seen through the ordinary guards, and turns any disagreement into a decision in `short candidate` rather than choosing a winner. Every change carries the seat it was made on, so nothing is replayed back where it came from. A single install needs none of this.

## Install and run

Requirements: Node.js 24 or later (`engines.node >=24`; this release was tested on Node 24.18.0 and 26.10.0, earlier builds on 24.22.3 and 26.13.1), pnpm 12 (the version pinned in `package.json`, provided by `corepack`), Linux, macOS or Windows. `fzf` is optional (interactive picker); `codex` and `claude` CLIs are optional (live benchmark).

Older Node versions are not supported. On Node 20 the TypeScript build succeeds, but the service, the CLI and the MCP server exit 1 at import time with `Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite`, and `pnpm test` exits 1 because 7 of the 8 suites fail to load for the same reason (only the configuration-path suite runs) — recorded on 2026-11-14 with Node 20.19.6. Node 22 has `node:sqlite` but still marks it experimental and prints a warning on every start, so it is not supported either.

```sh
# get the code: clone https://github.com/chrpeq/short, or unpack the archive
# from the companion page, then in that directory:
corepack enable            # provides the pnpm version pinned in package.json
pnpm install
pnpm build                 # compiles to dist/
pnpm seed                  # creates the registry from the sample seed
pnpm serve                 # core service on http://127.0.0.1:4780
```

In another shell:

```sh
node dist/cli/main.js bc                 # because
node dist/cli/main.js -r 'r&a ws b4 lunch'
ln -s "$PWD/dist/cli/main.js" ~/.local/bin/short   # optional: put `short` on PATH
```

The browser UI is a separate package:

```sh
cd ui && pnpm install && pnpm build      # the core then serves it at http://127.0.0.1:4780/
```

Register the MCP server with your AI tools, for example:

```sh
claude mcp add short -- node /path/to/short/dist/mcp/main.js
```

or in Codex's `~/.codex/config.toml`:

```toml
[mcp_servers.short]
command = "node"
args = ["/path/to/short/dist/mcp/main.js"]
```

To run the core as a service, copy `deploy/short.service` to `/etc/systemd/system/`, adjust the install path and `User=`, then `systemctl enable --now short`.

The sample seed (`src/core/seed-data.ts`) is a starter vocabulary of general chat shorthand; edit it before `pnpm seed`, or start from it and add your own codes with `short add`.

## Configuration

Everything has a default; nothing needs configuring for a single install.

The **state directory** holds the registry, generated views, exports, snapshots and the optional files below. Default: `$XDG_STATE_HOME/short` or `~/.local/state/short` (POSIX), `%LOCALAPPDATA%\short` (Windows). The systemd unit sets `/var/lib/short`.

| Environment variable | Default | Purpose |
|---|---|---|
| `SHORT_STATE_DIR` | see above | The state directory |
| `SHORT_CONFIG` | `<state dir>/config.json` | The configuration file |
| `SHORT_DB` | `<state dir>/short.db` | The registry database |
| `SHORT_PORT` | `4780` | Core service port (always loopback) |
| `SHORT_URL` | `http://127.0.0.1:4780` | Where the CLI and MCP server reach the core |
| `SHORT_VIEW_DIR` | `<state dir>/view` | Generated markdown views |
| `SHORT_EXPORT_DIR` | `<state dir>/export` | Managed export directory (bounded authority, see below) |
| `SHORT_SEAT` | config `seat` | This install's seat id |
| `SHORT_LOCAL_HOSTNAMES` | config `localHostnames` | Comma-separated hostnames of this machine |
| `SHORT_BENCH_FIXTURES` | none | A benchmark fixture to replay instead of live CLIs |
| `SHORT_BENCH_CWD` | OS temp directory | Working directory for live probes |
| `SHORT_CORPUS_CLAUDE` | `~/.claude/projects` | Claude Code transcripts read by `short corpus` |
| `SHORT_CORPUS_CODEX` | `~/.codex/sessions` | Codex sessions read by `short corpus` |
| `SHORT_DICT` | `/usr/share/dict/words` (POSIX) | Word list that keeps derivation guesses off English words |

`config.json` (see `examples/config.example.json`); unknown keys are refused:

| Key | Default | Purpose |
|---|---|---|
| `seat` | `"local"` | This install's seat id, recorded on every change |
| `peer` | `null` | `{ "seat": "<id>", "stateDir": "<dir>" }` — the peer `short sync` pulls from |
| `localHostnames` | `[]` | Hostnames of this machine: a code spelled exactly like one is allowed, any other code containing one is refused, and portable exports scrub them all |

Two optional word lists in the state directory steer the corpus scan, one term per line with `#` comments: `corpus-denylist.txt` (names, client and project identifiers that must never be stored as aggregates) and `corpus-allowlist.txt` (extra approved vocabulary).

## Using it

```text
short [query]                 active-only fzf picker; a query pre-fills the search
short -r <text…>              expand every known code in a message
short search <meaning>        find codes by meaning
short entry <code>            the full record — read first: an edit must quote its version
short conflict <code>         is this code free to assign?
short add <code> <expansion…> [--type expansion|term|directive] [--definition …] [--semantics …] [--reason …]
short propose <code> <meaning…>
short edit <code> <expansion…> --expect-version <n> [--reason …]
short retire|restore|delete <code> --confirm <code> [--reason …]
short candidate | short decide <id> ratified|rejected
short benchmark [code…] [--limit <n>] [--fixtures <file>]
short corpus | short optimise | short view | short stat | short bkup
short sync [--peer <state-dir>]
short export [--format md|csv|html|json] [--portable] [--stdout]
```

Output from the sample seed (recorded against a fresh install):

```text
$ short pmo
plan mode only — no terminal commands  [directive: Plan mode only — no terminal commands, no execution of any kind.]

$ short -r 'iw #2 bc the def wording is unclear'
improve wording #2 because the default wording is unclear

$ short add ws website
collision guard: ws is not free — workspace [registry entry (status=active, layer=native)]

$ short edit pert pertinent and relevant --expect-version 9
pert changed since you loaded it (you had version 9, it is now 1) — reload it and reapply your change, so you do not overwrite what changed

$ short benchmark eff
no probe source: no recorded fixture was named (--fixtures or SHORT_BENCH_FIXTURES) and neither `codex` nor `claude` is on PATH — nothing was benchmarked and no class was recorded

$ short benchmark eff effcy --fixtures eval/fixtures/benchmark-replay.json
{ "source": "replay: benchmark-replay.json", "tested": [ { "code": "eff", "class": "D" }, { "code": "effcy", "class": "B" } ], … }
```

`short edit` refuses a version that is no longer current, so the read-then-edit workflow is:

```sh
short entry pert                                   # shows "version": 1
short edit pert pertinent and relevant --expect-version 1
```

A reason is optional everywhere; the actor is always recorded.

### Exports

`short export` writes into `<state dir>/export/` and prints the path, under a stable undated name — `short-registry.md`, `short-registry.csv`, `short-registry-portable.json` and so on — so re-exporting overwrites in place. `--stdout` streams the artifact instead and writes no file (`short export --format json --stdout | jq .`). A file downloaded from the browser UI carries a date instead: `short-registry-<yymmdd>.csv`.

| Format | Purpose | Audience by default |
|---|---|---|
| `md` | The portable codebook to paste into an external AI chat | always portable |
| `csv` | Spreadsheet work: 22 columns, RFC 4180, formula-guarded | local-full |
| `html` | A self-contained review page with search, filters and sort; opens offline | local-full |
| `json` | The exact machine-readable form: nothing altered | local-full |

`--portable` runs csv, html and json through the same default-deny sanitiser the markdown export uses, so the file can leave the machine. `SHORT_EXPORT_DIR` overrides the directory with bounded authority: `short` creates it if missing (mode 0700), never changes the mode of one that exists (it must be 0700 and owned by you), only writes the seven `short-registry.*` names inside it, and never follows a symlink.

### Backup and restore

`short bkup` writes one verified snapshot (`integrity_check` must report `ok`) to `<state dir>/bk/` and keeps the newest 14. To restore: stop the service, keep a copy of the failed `short.db`, `-wal` and `-shm`, copy the chosen snapshot over `short.db`, remove the stale `-wal`/`-shm`, start the service and check `short stat`.

## Tests and evaluation

```sh
pnpm test        # builds, then runs every suite serially on scratch databases
pnpm eval        # replays the recorded benchmark fixture and compares classes
cd ui && pnpm exec playwright install chromium && pnpm test   # browser suites
```

Test safety is enforced in code, not convention: every suite sets its `SHORT_*` locations before importing any core module, the runner strips inherited `SHORT_*` variables so a configured `SHORT_STATE_DIR` cannot redirect a suite, destructive fixtures accept only a scratch root the same process created, and suites run one at a time. Suites remove their scratch directories when they finish; set `SHORT_KEEP_TEST_SCRATCH=1` to keep them and print their paths.

Recorded result for this release, run on 2026-12-24 from a fresh copy of the package on Linux:

| Command | Runtime | Result |
|---|---|---|
| `pnpm test` | Node 24.18.0 | 160 tests: 156 pass, 0 fail, 4 skipped (Windows-only properties) |
| `node script/build.js && node script/test.js` | Node 26.10.0 | 160 tests: 156 pass, 0 fail, 4 skipped, 0 experimental warnings |
| `pnpm eval` | Node 24.18.0 | 6/6 cases class as recorded (2 recorded, 4 synthetic): `eff` D, `effcy` B, `ss` A, `cc` C, `pr` X, `ws` C |
| `cd ui && pnpm test` | Node 24.18.0, Chromium headless shell 158 | 23 tests: 23 pass |

With `SHORT_STATE_DIR` and `SHORT_DB` set in the calling shell, both `node script/test.js` and a direct `node --test --test-concurrency=1 dist/test/*.test.js` gave the same result and wrote nothing to the outer directory, and no `short-*` scratch directory was left in the temporary directory.

The AI evaluation (`pnpm eval`) exits 0 when every fixture case classes as recorded, 1 when any class differs and 2 when the fixture is unusable. On 2026-11-13, a fixture with changed answers moved the classes as predicted (`effcy` B to A, `eff` D to C, `pr` X to D, `ws` C to A) and the evaluation on the changed file exited 1; a refused run (no probe source, or every probe failed) left the benchmark table unchanged (68 rows before and after).

Linux service checks recorded on 2026-11-13 against the previous build of this package: `systemd-analyze verify deploy/short.service` exited 0; the core ran as a transient systemd unit (`Restart=on-failure`, `NoNewPrivileges`, `ProtectSystem=full`) and served `short bc` after seeding 97 entries; `kill -9` of the main process was followed by a restart (`NRestarts=1`, unit active); `short bkup` produced a verified snapshot, and restoring it after an added entry returned the registry to the snapshot's 97 entries.

## Known limitations

- The live benchmark needs the `codex` and `claude` CLIs signed in to their own accounts, and each probe costs model tokens (roughly one to two minutes per code). A run in which some code gets no usable answer from any model (a CLI installed but signed out, say) is refused as a whole, so the probes that did succeed in that run are not kept either.
- Benchmark agreement is lexical: a model's answer must contain the meaning's words. A correct paraphrase in different words is scored as a miss.
- Peer usage aggregates are exchanged only when both registries hold the same shared-seed baseline, which `pnpm seed` records; two installs that were not seeded from the same data exchange entry changes but not usage totals.
- The corpus scan understands Claude Code and Codex transcript formats only.
- Portable mode deliberately over-scrubs: timestamps lose their time component (`2026-09-01 05:01:32` becomes `2026-09-01 [local path]`), because any token with two colons is treated as an address.
- Windows support is implemented (state directory, launchers in `bin/`, a separate export writer) and its specific tests are skipped on other platforms, but this release was tested on Linux only.
- Node 22 and earlier are not supported (see "Install and run"); there is no fallback to a packaged SQLite driver.
- The browser UI builds into one bundle of about 514 kB, which Vite reports with a size warning; it is served from loopback and has not been split.
- The benchmark probes exactly two model CLIs, `codex` and `claude`; other models can only be evaluated through a recorded fixture.

## Status

Maintained as the author uses it. Issues are read; no release cadence is promised.

## Authorship and AI role

Specified, designed and directed by Craig Harris, who set the design decisions (the code grammar, the tiers, the lifecycle, the export audiences) and signed them off before the build. It was implemented largely by AI coding agents — Claude (Fable 5, Opus 5, Opus 5.5, Fable 5.1) and OpenAI Codex (GPT-5, GPT-6) — working phase by phase under blocking review gates run by a second model, with his corrections recorded against the code. Several of the test-safety guards exist because of a recorded incident in which an early test overwrote a working registry. This public package was extracted and generalised from the working installation by Claude Opus 5.5; this README was completed by Claude Fable 5.1.

## Licence

MIT — see [LICENSE](LICENSE).

Nothing is vendored: dependencies are fetched by the lockfiles. The direct dependencies are MIT licensed (`@modelcontextprotocol/sdk`, `zod`, `react`, `react-dom`, `tsx`, `csv-parse`, `vite`, `@vitejs/plugin-react`, `@types/*`) or Apache-2.0 (`typescript`, `playwright`), so no third-party notice file is required for this repository.
