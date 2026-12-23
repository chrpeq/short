#!/usr/bin/env node
// short — CLI twin of the MCP surface, over the localhost core.
//   short [query]           interactively find an active code with fzf
//   short -r <text…>        resolve a whole message (alone-position rule applies)
//   short add <code> <expansion…> [--type t] [--definition d] [--semantics s] [--reason r]
//   short propose <code> <meaning…>   file a proposal for an owner decision
//   short search <text…>    ranked meaning search
//   short entry <code>      full entry detail
//   short family <root>     compositional family
//   short conflict <code>   assignment-time collision check
//   short edit <code> [expansion…] [--definition d] [--semantics s] [--reason r] --expect-version n
//   short retire|restore|delete <code> [--reason r] --confirm <code>
//   short deletion          the hard-delete accountability log
//   short export [--format md|csv|html|json] [--portable] [--stdout]
//                           write the registry to <state dir>/export/
//   short benchmark [code…] [--limit n] [--fixtures <file>]
//   short stat | view | corpus | optimise | candidate | decide | sync | bkup

import { core, recordResolvedUsage } from '../client/core-client.js';
import { INVALID_FORMAT_MESSAGE, parseExportFormat, type ExportAudience, type ExportFormat } from '../core/export.js';
import { EXPORT_DIR_DEFAULT, ExportWriteError, writeManagedExport } from '../core/export-write.js';
import { isWindows, paths } from '../core/paths.js';
import { PREMIUM_CAP } from '../core/lifecycle-availability.js';
import { spawnSync } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';

const argv = process.argv.slice(2);

// fzf renders its interactive surface on stderr, while the selected code is
// returned on stdout. Requiring stdout itself to be a terminal turns a normal
// prompt invocation into the help screen whenever its result is captured.
// Keep the picker available whenever its input and display streams are live.
const canPickInteractively = (): boolean => Boolean(process.stdin.isTTY && process.stderr.isTTY);

// Help text states THIS platform's real paths and service commands. A help
// screen that names another OS's layout is worse than none: the reader follows it.
const SERVICE_STOP = isWindows ? 'stop the short core process' : 'stop the service (systemctl stop short)';
const SERVICE_START = isWindows ? 'start it again' : 'systemctl start short';
const OPEN_EXPORT = isWindows
  ? 'Invoke-Item (short export --format html)'
  : 'xdg-open "$(short export --format html)"';

function out(v: unknown): void {
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 1));
}

const help = `short — shared shorthand codebook

LOOK UP
  short                         interactively find an active code (type to filter)
  short <query>                 open the active-code picker with that search already typed
  short -r <text>               expand every known code in a message
  short search <meaning>        find codes by meaning
  short entry <code>            show the complete registry record
  short family <root>           show related compositional codes
  short conflict <code>         check whether a code is safe to assign

MANAGE
  short add <code> <expansion> [--reason <note>]
                                add an audited entry; refused when an unrelated
                                active code already owns the same words, even
                                with case, punctuation, or word order changed.
                                Deliberate variants must share one family
                                (--family <root>).
                                Possible misspellings and near codes or
                                meanings are listed after it is saved, as
                                advice only.
  short propose <code> <meaning>
                                file a proposal to decide later; refused if the
                                code is not free or the meaning is the code
  short edit <code> <new expansion> [--reason <why>] --expect-version <n>
                                change an entry's wording
                                (also --definition <d>, --semantics <s>)
                                --expect-version is REQUIRED: the version you
                                are changing. The edit is refused if the entry
                                moved on, so you never silently overwrite
                                someone else's change. Run short entry <code>
                                first to see the current version.
  short retire <code> [--reason <why>] --confirm <code>
                                stop a code resolving — history is kept and the
                                code stays blocked from reassignment
  short restore <code> [--reason <why>] --confirm <code>
                                bring a retired code back into use. Refused if
                                the code was benchmarked class X (ambiguous), or
                                if all ${PREMIUM_CAP} single-character slots are taken, or
                                if another unrelated active code owns its words
  short delete <code> [--reason <why>] --confirm <code>
                                PERMANENTLY remove the entry, its aliases, its
                                usage and its history; only a code/who/why/when
                                record is kept, and the code may become free
  short deletion                show the deletion log
  short candidate               view proposals awaiting a decision, each
                                labelled: owner proposal, scored proposal
                                (optimiser), raw guess or sync conflict
  short decide <id> ratified|rejected
                                decide a proposal. For a sync conflict,
                                ratified means accept peer and rejected means
                                keep local; both paths write an audit event

Reasons are optional everywhere; the actor is always recorded. Editing needs no code confirmation; retire,
restore and delete need --confirm <code> repeating the code exactly. Deletion
cannot be undone from the registry — check with \`short entry <code>\` first.

ADVANCED
  short bkup                    create one verified SQLite recovery snapshot
                                in ${paths.backupDir} and print its path.
                                Keeps the newest 14 snapshots. This is manual:
                                exports do not update, and no daily job runs.
                                Restore is manual: ${SERVICE_STOP}, preserve
                                the failed DB, replace short.db from a chosen
                                snapshot, remove its -wal/-shm files,
                                ${SERVICE_START}, then run short stat to verify.
  short sync [--peer <dir>]     pull the configured peer seat's changes into this
                                registry (a peer is optional; see the config
                                file). Neither seat is master: every change
                                carries the seat it was made on, so nothing is
                                replayed back where it came from and a second
                                run replays 0. A code changed on both seats
                                never auto-resolves — it becomes a candidate for
                                you to decide.
  short benchmark [code…] [--limit <n>] [--fixtures <file>]
                                class codes A–X by how the codex and claude CLIs
                                read them (live runs cost model tokens). With
                                --fixtures (or SHORT_BENCH_FIXTURES) answers are
                                replayed from a recorded fixture instead. With
                                neither a fixture nor a CLI on PATH it refuses:
                                "no probe source", and records nothing; a run
                                in which no model answers a code is refused the
                                same way ("no usable answer")
  short stat | view | corpus | optimise

REFERENCE
  short export [--format <fmt>] [--portable]
                                export the registry. Formats:
                                  md    (default) the portable codebook for
                                        pasting into an external AI chat —
                                        always sanitised, active + retired only
                                  csv   spreadsheet work: sort, filter, pivot.
                                        All four statuses, 22 columns, safe to
                                        open by double-click (formula-guarded)
                                  html  self-contained review page — search,
                                        filter, sort, print. Opens offline
                                  json  the exact machine-readable form:
                                        nothing mutated, aliases as full objects
                                --portable sanitises csv/html/json for sharing
                                outside this machine (md already is, so the flag
                                is accepted there as a no-op)

                                WHERE IT GOES. The file is written to
                                ${EXPORT_DIR_DEFAULT} and its path is printed,
                                so you can use it directly:
                                  ${OPEN_EXPORT}
                                The name is stable and undated —
                                short-registry.csv, short-registry-portable.csv
                                and so on — so re-exporting overwrites in place
                                and the directory never accumulates. (A file you
                                DOWNLOAD from the browser is dated instead:
                                short-registry-<yymmdd>.csv. Downloads leave the
                                machine and want the date in the name; the
                                managed copy is always the current one.)

                                --stdout streams it instead and writes no file,
                                for piping or an explicit destination:
                                  short export --format json --stdout | jq .
                                  short export --stdout > ~/codebook.md

                                SHORT_EXPORT_DIR overrides the directory. It is
                                a supported setting, not a test switch, and its
                                authority is bounded: short creates it if it is
                                missing, never changes the mode of one that
                                exists (it must be 0700 and yours, or the export
                                is refused), and only ever writes those handful
                                of short-registry.* names inside it.
  short --docs                  print the browser documentation link
  short --help                  show this menu

Tip: actions use words after \`short\`; shorthand remains a separate code registry.`;
const docsUrl = 'http://127.0.0.1:4780/#docs';

type RegistryRow = {
  code: string; expansion: string; type: string; status: string; class: string | null;
  definition: string | null; semantics: string | null; alias_list: string | null;
};
type ResolveResult = {
  found: boolean; code: string; expansion?: string; type?: string;
  definition?: string | null; semantics?: string | null;
};

const flat = (value: string | null | undefined) => (value ?? '').replace(/[\t\r\n]+/g, ' ');

async function printResolved(code: string, sourceTool: string): Promise<void> {
  const r = await core.resolve(code) as ResolveResult;
  if (!r.found) return out(`not found: ${code}`);
  let line = r.expansion ?? '';
  if (r.type === 'directive' && r.semantics) line += `  [directive: ${r.semantics}]`;
  if (r.type === 'term' && r.definition) line += `  [term: ${r.definition}]`;
  out(line);
  await core.recordUsage(r.code, sourceTool);
}

async function pickCode(initialQuery = ''): Promise<void> {
  // This is a resolution surface, not registry management. An inactive row can
  // never resolve in printResolved(), so showing one here creates a selectable
  // dead end. Retired/reserved/candidate rows remain available through the
  // browser Registry, `short entry`, `short conflict`, views, and exports.
  const rows = await core.registry('active') as RegistryRow[];
  const choices = rows.map((row) => [
    flat(row.code),
    flat(row.expansion),
    [flat(row.type), flat(row.status) !== 'active' ? flat(row.status) : '', flat(row.class)].filter(Boolean).join(' · '),
    [flat(row.alias_list), flat(row.definition), flat(row.semantics)].filter(Boolean).join(' · '),
  ].join('\t')).join('\n');
  const result = spawnSync('fzf', [
    '--delimiter=\t', '--with-nth=1,2,3', '--height=80%', '--layout=reverse', '--border=rounded', '--query', initialQuery,
    '--prompt=short › ', '--header=Search code, meaning, alias, or definition · Enter opens · Esc cancels · Commands: short --help · Docs: short --docs',
  ], { input: choices, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  // The picker is the only hard external dependency, so the error names the
  // install route for THIS seat rather than leaving the reader to find it.
  if (result.error) {
    throw new Error(
      isWindows
        ? 'interactive short needs fzf available on PATH — install it with: winget install junegunn.fzf'
        : 'interactive short needs fzf available on PATH',
    );
  }
  if (result.status === 130 || !result.stdout.trim()) return;
  if (result.status !== 0) throw new Error(`fzf exited with status ${result.status}`);
  await printResolved(result.stdout.trim().split('\t', 1)[0], 'cli-picker');
}

/** Strict, single-pass parsing for `short export` only.
 *
 * Rejects — before anything is opened or written — a repeated flag, an unknown
 * flag, an unexpected positional, and a value beginning with `--`. `--out` is
 * named explicitly so its removal is a clear message rather than "unknown
 * flag": it was withdrawn because a safe commit into a caller-chosen, possibly
 * world-writable parent is not expressible in Node, which has no inode-bound
 * rename. `--stdout` with a redirection covers the same ground, and the file a
 * shell creates is unambiguously the caller's.
 *
 * The shared helpers are deliberately left alone; this is a stricter reader for
 * one subcommand, not a change to the CLI's global parsing. */
export function parseExportArgs(args: string[]): {
  format: ExportFormat; portable: boolean; stdout: boolean;
} {
  const die = (msg: string): never => { throw new Error(msg); };
  let format: ExportFormat | undefined;
  let portable = false;
  let stdout = false;
  const seen = new Set<string>();
  const once = (name: string) => {
    if (seen.has(name)) die(`repeated option --${name}`);
    seen.add(name);
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--out') {
      die('--out was removed: writing to an arbitrary path cannot be made safe here. '
        + 'Use --stdout with a redirection, e.g. short export --format html --stdout > file.html');
    }
    if (a === '--format') {
      once('format');
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) die(INVALID_FORMAT_MESSAGE);
      const f = parseExportFormat(v);
      if (f === null) return die(INVALID_FORMAT_MESSAGE);
      format = f;
      continue;
    }
    if (a === '--portable') { once('portable'); portable = true; continue; }
    if (a === '--stdout') { once('stdout'); stdout = true; continue; }
    if (a.startsWith('--')) die(`unknown option ${a} for short export`);
    die(`unexpected argument "${a}" for short export`);
  }
  return { format: format ?? 'md', portable, stdout };
}

/** Whether the token after a flag is its value: a token that is itself a flag
 * never is, so `--reason --confirm x` reads as a bare --reason followed by
 * --confirm x, not as the reason "--confirm". */
const isFlagValue = (v: string | undefined): v is string => v !== undefined && !v.startsWith('--');

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return isFlagValue(v) ? v : undefined;
}
const positional = (): string[] => {
  const p: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      if (isFlagValue(argv[i + 1])) i++;   // skip the flag's value, never another flag
      continue;
    }
    p.push(argv[i]);
  }
  return p;
};

type DeletionEvent = { code: string; actor: string; reason: string; at: string; origin: string };
type LifecycleResult = {
  action: string; code: string; status: string;
  entry?: { expansion: string; definition: string | null; semantics: string | null };
  removed?: { alias: number; usage: number; change_log: number };
  freed?: boolean; conflicts?: { meaning: string; source: string }[];
};

const usage = (action: string, args: string) =>
  `usage: short ${action} ${args} [--reason <why>]`
  + (action === 'edit' ? ' --expect-version <n>'
    : ` --confirm ${args.startsWith('<') ? '<code>' : args.split(' ')[0]}`);

/** Optional note is kept honestly; confirmation belongs only to status changes
 * and deletion. The core checks the supplied confirmation against the entry. */
const mutation = (action: string, code: string) => {
  const reason = flag('reason') ?? '';
  const confirm = flag('confirm');
  if (action !== 'edit' && confirm === undefined) {
    throw new Error(
      `short ${action} is missing --confirm ${code}.\n`
      + `  ${usage(action, `${code}`)}\n`
      + `  --confirm repeats the code exactly. --reason is optional.`,
    );
  }
  return { reason, confirm, approved_by: `owner (short ${action})` };
};

/** Success output always names the action AND the code, and states what the
 * action actually did to the registry. */
function describe(raw: unknown): string {
  const r = raw as LifecycleResult;
  switch (r.action) {
    case 'edit':
      return [
        `edited ${r.code}`,
        `  expansion: ${r.entry?.expansion}`,
        r.entry?.definition ? `  definition: ${r.entry.definition}` : '',
        r.entry?.semantics ? `  semantics: ${r.entry.semantics}` : '',
      ].filter(Boolean).join('\n');
    case 'retire':
      return `retired ${r.code} — it no longer resolves; its history is kept and the code stays blocked from reassignment`;
    case 'restore':
      return `restored ${r.code} — active again, resolving as before`;
    case 'delete': {
      const rm = r.removed ?? { alias: 0, usage: 0, change_log: 0 };
      const head = `deleted ${r.code} — permanently removed (${rm.alias} alias, ${rm.usage} usage, ${rm.change_log} history rows); only code/who/why/when was kept`;
      if (r.freed) return `${head}\n  ${r.code} is now free to reassign`;
      return `${head}\n  ${r.code} is still blocked: ${(r.conflicts ?? []).map((c) => `${c.meaning} [${c.source}]`).join('; ')}`;
    }
    default: return JSON.stringify(r, null, 1);
  }
}

type Advisory = {
  spelling: { field: string; word: string }[];
  nearCode: { code: string; expansion: string; relation: string }[];
  nearMeaning: { code: string; expansion: string; shared: string[] }[];
};
type CandidateRow = {
  id: number; candidate_code: string; meaning: string; status: string;
  utility_score: number | null; proposal_kind: string;
};

/** Advice only — printed after the result, never a refusal. */
function printAdvisory(a: Advisory | undefined): void {
  if (!a) return;
  const lines = [
    ...a.spelling.map((s) => `  spelling? "${s.word}" (${s.field})`),
    ...a.nearCode.map((n) => `  near code: ${n.code} = ${n.expansion} (${n.relation})`),
    ...a.nearMeaning.map((n) => `  similar meaning: ${n.code} = ${n.expansion} (shares ${n.shared.join(', ')})`),
  ];
  if (lines.length) out(`advice (nothing was changed or refused):\n${lines.join('\n')}`);
}

async function main(): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(help);
    return;
  }
  if (argv.includes('--docs')) {
    out(`Open Short documentation: ${docsUrl}`);
    return;
  }
  const [cmd, ...rest] = positional();
  if (!cmd) {
    if (canPickInteractively()) {
      await pickCode();
      return;
    }
    out(help);
    return;
  }

  if (cmd === '-r') {
    const r = await core.resolveText(rest.join(' ')) as { text: string; resolved: { token: string }[] };
    out(r.text);
    await recordResolvedUsage(r.resolved, 'cli');
    return;
  }

  switch (cmd) {
    case 'add': {
      const [code, ...words] = rest;
      if (!code || !words.length) throw new Error('usage: short add <code> <expansion…> [--type expansion|term|directive] [--definition …] [--semantics …] [--family <root>] [--reason …]');
      const entry = await core.addEntry({
        code, expansion: words.join(' '),
        type: flag('type') ?? 'expansion',
        definition: flag('definition'), semantics: flag('semantics'), familyRoot: flag('family'),
        reason: flag('reason') ?? '', approved_by: 'owner (short add)',
      }) as { advisory?: Advisory };
      out(entry);
      printAdvisory(entry.advisory);
      return;
    }
    case 'propose': {
      const [code, ...words] = rest;
      if (!code || !words.length) throw new Error('usage: short propose <code> <meaning…>');
      const r = await core.propose(code, words.join(' ')) as { logged: boolean; refused?: string };
      if (r.refused) throw new Error(`not proposed: ${r.refused}`);
      out(r.logged ? `proposed ${code.toLowerCase()} = ${words.join(' ')} — decide it with: short candidate, short decide <id> ratified|rejected`
        : `already proposed: ${code.toLowerCase()} = ${words.join(' ')}`);
      return;
    }
    // ── lifecycle: edit / retire / restore / delete ──────────────────────
    // Each is a thin call onto the core contract. A missing optional note stays
    // empty; status changes and deletion retain deliberate code confirmation.
    case 'edit': {
      const [code, ...words] = rest;
      if (!code) throw new Error(usage('edit', '<code> [new expansion…] [--definition …] [--semantics …]'));
      const patch: Record<string, string> = {};
      if (words.length) patch.expansion = words.join(' ');
      if (flag('expansion') !== undefined) patch.expansion = String(flag('expansion'));
      for (const field of ['definition', 'semantics'] as const) {
        if (flag(field) !== undefined) patch[field] = String(flag(field));
      }
      if (!Object.keys(patch).length) throw new Error(usage('edit', '<code> — supply new wording, --definition, or --semantics'));
      // --expect-version is REQUIRED and is never filled in for you. Fetching
      // the current version here would defeat the guard entirely: you decided
      // this new wording from something you read earlier, so a version read
      // now would happily overwrite whatever changed in between. Naming the
      // version makes the edit an acknowledgement of what it replaces.
      const flagged = flag('expect-version');
      if (flagged === undefined) {
        const cur = await core.getEntry(code) as { version: number; expansion: string } | null;
        if (!cur) throw new Error(`no registry entry: ${code}`);
        throw new Error(
          `edit requires --expect-version, naming the version you are changing.\n`
          + `${code} is currently at version ${cur.version}: "${cur.expansion}"\n`
          + `If that is what you meant to change, re-run with --expect-version ${cur.version}.`,
        );
      }
      const edited = await core.lifecycle(code, {
        action: 'edit', patch, expected_version: Number(flagged), ...mutation('edit', code),
      }) as { advisory?: Advisory };
      out(describe(edited));
      printAdvisory(edited.advisory);
      return;
    }
    case 'retire': case 'restore': case 'delete': {
      const [code] = rest;
      if (!code) throw new Error(usage(cmd, '<code>'));
      out(describe(await core.lifecycle(code, { action: cmd, ...mutation(cmd, code) })));
      return;
    }
    case 'deletion': {
      const log = await core.deletionLog(Number(flag('limit')) || undefined) as DeletionEvent[];
      out(log.length ? log : 'no codes have been deleted');
      return;
    }
    case 'search': out(await core.search(rest.join(' '))); return;
    case 'entry': out(await core.getEntry(rest[0])); return;
    case 'family': out(await core.getFamily(rest[0])); return;
    case 'conflict': {
      const conflicts = await core.listConflicts(rest[0]) as unknown[];
      out(conflicts.length ? conflicts : `${rest[0]} is free — no conflicts`);
      printAdvisory(await core.advisory(rest[0]) as Advisory);
      return;
    }
    case 'stat': out(await core.stat()); return;
    case 'bkup': {
      if (argv.length !== 1) throw new Error('usage: short bkup');
      const result = await core.backup() as { path: string; entries: number; removed: number };
      out(`backup created: ${result.path}\n  verified: integrity_check ok; ${result.entries} entries; removed ${result.removed} old snapshot(s)`);
      return;
    }
    case 'export': {
      // Parsed by parseExportArgs, NOT by the shared flag()/positional()
      // helpers: those return the first occurrence of a flag and silently drop
      // stray operands and unknown flags, so `--format csv --format json`,
      // `short export csv`, and a misspelled `--portible` would each produce an
      // artifact under options the caller did not give. For a command that
      // writes machine-local content to disk, silently guessing is the wrong
      // failure mode.
      const opts = parseExportArgs(argv.slice(1));
      const body = await core.exportRegistry({ format: opts.format, portable: opts.portable });
      if (opts.stdout) {
        // process.stdout.write, NOT out()/console.log: console.log appends a
        // newline, so `short export --stdout > file` would differ from the
        // artifact by one trailing byte. The contract requires the stream to be the
        // artifact exactly, so a redirection produces the same file the managed
        // path holds.
        //
        // But console.log also SWALLOWS EPIPE and process.stdout.write does not,
        // so this substitution cost pipe safety until the handler below was
        // added: `short export --format json --stdout | head` would die with an
        // unhandled 'error' event mid-artifact, on a workflow this CLI's own
        // help recommends. A reader closing the pipe is ordinary shell usage,
        // not an export failure, so it exits 0 rather than reporting an error.
        process.stdout.on('error', (e: NodeJS.ErrnoException) => {
          if (e.code === 'EPIPE') process.exit(0);
          throw e;
        });
        process.stdout.write(body);
        return;
      }
      // Default: write to the managed directory and print the path — nothing
      // else — so `$(short export …)` yields a usable path.
      const audience: ExportAudience = opts.format === 'md' || opts.portable ? 'portable' : 'local-full';
      out(writeManagedExport(body, opts.format, audience));
      return;
    }
    case 'view': out(await core.generateView()); return;
    case 'corpus': out(await core.runCorpus()); return;
    case 'benchmark': {
      const fixtures = flag('fixtures');
      const limit = flag('limit');
      if (limit !== undefined && !/^[1-9]\d*$/.test(limit)) throw new Error('usage: short benchmark [code…] [--limit <n>] [--fixtures <file>]');
      out(await core.runBenchmark({
        ...(rest.length ? { codes: rest } : { limit: Number(limit ?? 10) }),
        // The service resolves the path, so send it absolute.
        ...(fixtures ? { fixtures: resolvePath(fixtures) } : {}),
      }));
      return;
    }
    case 'optimise': out(await core.runOptimiser()); return;
    case 'sync': {
      // Pull the peer's changes. Reports rather than fails when the peer is
      // unreachable or not configured: a peer disk that is not mounted is an
      // ordinary state of the world, not an error.
      const r = await core.syncPeer(flag('peer')) as {
        peer: string | null; peerDir: string | null; reachable: boolean; examined: number; replayed: number;
        alreadyPresent: number; conflicts: number; deletionsReplayed: number;
        baselineReady: boolean; baselineCopied: boolean; note?: string;
      };
      if (!r.reachable) { out(r.peer ? `peer ${r.peer}: unreachable — ${r.note ?? r.peerDir}` : `no peer: ${r.note}`); return; }
      out(`peer ${r.peer} (${r.peerDir})`
        + `\n  examined ${r.examined} · replayed ${r.replayed} · already present ${r.alreadyPresent}`
        + `\n  deletions ${r.deletionsReplayed} · conflicts ${r.conflicts}`
        + `\n  shared seed baseline ${r.baselineReady ? (r.baselineCopied ? 'copied from peer' : 'ready') : 'MISSING — aggregates not imported'}`
        + (r.conflicts ? `\n  ${r.conflicts} conflict(s) await a decision — see: short candidate` : ''));
      return;
    }
    case 'candidate': {
      const rows = (await core.candidates() as CandidateRow[]).filter((c) => c.status === 'proposed');
      out(rows.length
        ? rows.map((c) => `${String(c.id).padStart(4)}  ${c.proposal_kind.padEnd(15)}  ${c.candidate_code} = ${c.meaning}`
          + (c.utility_score !== null ? `  (utility ${c.utility_score.toFixed(1)})` : '')).join('\n')
        : 'no open proposals');
      return;
    }
    case 'decide': {
      const [id, decision] = rest;
      out(await core.decideCandidate(Number(id), decision, 'owner (short decide)'));
      return;
    }
    default: {
      // At a prompt, every lookup query opens the picker—even an exact code. That
      // keeps the surrounding code family visible (for example, `short d` lists
      // d, del, dt, and du), while the selected row remains the one resolved.
      const r = await core.resolve(cmd) as { found: boolean; expansion?: string; type?: string; semantics?: string; definition?: string; guess?: { word: string } };
      if (canPickInteractively()) {
        await pickCode(cmd);
      } else if (r.found) {
        await printResolved(cmd, 'cli');
      } else if (r.guess) {
        // Shown, never filed: a lookup is not a proposal.
        out(`not registered — derivation guess: ${r.guess.word}`
          + `\n  to propose it: short propose ${cmd} ${r.guess.word}`);
      } else {
        const near = await core.search(cmd) as { code: string; expansion: string }[];
        out(near.length ? { not_found: cmd, near } : `not found: ${cmd}`);
      }
    }
  }
}

main().catch((err) => {
  // ExportWriteError carries an explanation the owner needs (which directory,
  // and why it was refused), so it is surfaced like any other message rather
  // than as a stack trace.
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});

export { ExportWriteError };
