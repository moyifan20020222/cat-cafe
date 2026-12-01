/**
 * F302 Phase A — `eval-run-backfill` CLI.
 *
 *   # what would it do? (default is a dry run)
 *   pnpm --filter @cat-cafe/api build
 *   node packages/api/dist/scripts/eval-run-backfill.js --days 7
 *   # write missing rows + tool details
 *   node packages/api/dist/scripts/eval-run-backfill.js --days 7 --apply
 *   # AC-A3: prove the ledger agrees with its source
 *   node packages/api/dist/scripts/eval-run-backfill.js --days 7 --verify
 *
 * Sources of truth, in order: `events.jsonl` (canonical) → this script → the
 * ledger. The script never edits a transcript and never overwrites a settled
 * field: `--apply` only inserts rows the ledger is missing, adds the tool scan
 * to rows that were never scanned, and fills a missing usage fold. Verifying is
 * read-only by construction.
 *
 * Unsealed sessions (only `events.live.jsonl` on disk) are skipped by default:
 * an in-flight transcript has no `done` event yet, and treating "not finished"
 * as "crashed" would manufacture false failures. `--include-live` includes them,
 * which is how a Ctrl-C'd or crashed session becomes reachable at all.
 */

import { createReadStream, existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { type EvalRunRecord, EvalRunStore } from '../domains/memory/EvalRunStore.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import {
  type BackfillPlan,
  derivedFromFor,
  formatPlanPreview,
  planBackfill,
  type RebuiltRun,
  rebuildRuns,
  type TranscriptEventLike,
} from './eval-run-backfill/core.js';

const USAGE = `Usage: node dist/scripts/eval-run-backfill.js [options]

Rebuild eval_runs rows from sealed session transcripts. Dry run by default.

Options:
  --from <date|Nd>     window start (ISO date, epoch ms, or e.g. 7d). Default: 7d
  --to <date>          window end, exclusive. Default: now
  --days <N>           shorthand for --from <N>d (default: 7)
  --apply              write inserts, tool fills and missing usage folds (default: dry run)
  --verify             compare rebuilt rows against the ledger, write nothing
  --data-dir <path>    transcript root (default: $TRANSCRIPT_DATA_DIR or <repo>/data/transcripts)
  --db <path>          event-memory sqlite (default: $EVENT_MEMORY_DB or <repo>/event-memory.sqlite)
  --cat <catId>        only this cat (repeatable)
  --thread <threadId>  only this thread (repeatable)
  --limit <N>          stop after N rebuilt runs (safety valve)
  --tolerance-ms <N>   allowed startedAt/endedAt/durationMs skew in verify (default: 5000)
  --include-live       also scan sessions that have not sealed (live-only transcripts)
  --json               machine-readable output
  --help               print this help
`;

export interface CliArgs {
  mode: 'fill' | 'verify';
  apply: boolean;
  from: number;
  to: number;
  dataDir: string;
  dbPath: string;
  cats: string[];
  threads: string[];
  limit?: number;
  toleranceMs: number;
  includeLive: boolean;
  json: boolean;
  help: boolean;
}

const DEFAULT_DAYS = 7;
const MAX_EVENTS_PER_SESSION = 200_000;

function readValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} requires a positive integer, got: ${raw}`);
  return value;
}

/**
 * Accepts `7d` / `12h` / an ISO date / an epoch ms. A date-only bound means
 * local midnight; for `--to` the exclusive end is the next midnight, so
 * `--to 2026-11-06` includes the whole 6th.
 */
export function parseTimeBound(raw: string, edge: 'from' | 'to'): number {
  const now = Date.now();
  const relative = /^(\d+)\s*([dhm])$/.exec(raw.trim());
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2] === 'd' ? 86_400_000 : relative[2] === 'h' ? 3_600_000 : 60_000;
    return edge === 'from' ? now - amount * unit : now;
  }
  if (/^\d{10,}$/.test(raw.trim())) return Number(raw.trim());

  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim());
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new Error(`cannot parse time bound: ${raw}`);
  if (dateOnly && edge === 'to') {
    const next = new Date(parsed);
    next.setDate(next.getDate() + 1);
    return next.getTime();
  }
  return parsed;
}

function defaultPaths(): { dataDir: string; dbPath: string } {
  const root = findMonorepoRoot(process.cwd());
  return {
    dataDir: process.env.TRANSCRIPT_DATA_DIR ?? join(root, 'data', 'transcripts'),
    dbPath: process.env.EVENT_MEMORY_DB ?? join(root, 'event-memory.sqlite'),
  };
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const defaults = defaultPaths();
  const out: CliArgs = {
    mode: 'fill',
    apply: false,
    from: 0,
    to: 0,
    dataDir: defaults.dataDir,
    dbPath: defaults.dbPath,
    cats: [],
    threads: [],
    toleranceMs: 5_000,
    includeLive: false,
    json: false,
    help: false,
  };
  let fromRaw: string | undefined;
  let toRaw: string | undefined;
  let days: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--apply':
        out.apply = true;
        break;
      case '--verify':
        out.mode = 'verify';
        break;
      case '--json':
        out.json = true;
        break;
      case '--include-live':
        out.includeLive = true;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      case '--from':
        fromRaw = readValue(argv, i, '--from');
        i++;
        break;
      case '--to':
        toRaw = readValue(argv, i, '--to');
        i++;
        break;
      case '--days':
        days = parsePositiveInt(readValue(argv, i, '--days'), '--days');
        i++;
        break;
      case '--data-dir':
        out.dataDir = resolve(readValue(argv, i, '--data-dir'));
        i++;
        break;
      case '--db':
        out.dbPath = resolve(readValue(argv, i, '--db'));
        i++;
        break;
      case '--cat':
        out.cats.push(readValue(argv, i, '--cat'));
        i++;
        break;
      case '--thread':
        out.threads.push(readValue(argv, i, '--thread'));
        i++;
        break;
      case '--limit':
        out.limit = parsePositiveInt(readValue(argv, i, '--limit'), '--limit');
        i++;
        break;
      case '--tolerance-ms':
        out.toleranceMs = parsePositiveInt(readValue(argv, i, '--tolerance-ms'), '--tolerance-ms');
        i++;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  // Resolve the window once, after every flag is known, so `--days 7 --to X`
  // and `--to X --days 7` cannot disagree.
  const to = toRaw !== undefined ? parseTimeBound(toRaw, 'to') : Date.now();
  out.to = to;
  if (fromRaw !== undefined) {
    out.from = parseTimeBound(fromRaw, 'from');
  } else {
    out.from = to - (days ?? DEFAULT_DAYS) * 86_400_000;
  }
  if (out.from >= out.to) throw new Error('--from must be earlier than --to');
  return out;
}

export interface DiscoveredSession {
  threadId: string;
  catId: string;
  sessionId: string;
  dir: string;
  /**
   * Which file actually holds the events.
   *
   * `events.jsonl` is the sealed transcript. `events.live.jsonl` only exists
   * while a session is open or after it died without sealing — a Ctrl-C, a
   * crashed dev server, a killed container. Those sessions are exactly the ones
   * worth freezing, so they have to be readable rather than silently skipped.
   */
  file: 'events.jsonl' | 'events.live.jsonl';
  /** Seal time proxy: the mtime of whichever file holds the events. */
  mtimeMs: number;
  /**
   * `true` when the session never sealed, so its events come from
   * `events.live.jsonl` and it may still be in flight. Callers that must not
   * treat "not finished" as "crashed" filter on this.
   */
  live: boolean;
}

export interface DiscoverFilter {
  cats?: readonly string[];
  threads?: readonly string[];
  includeLive?: boolean;
  /** Sessions sealed before this cannot contain an invocation that started in the window. */
  sealedAfter?: number;
}

/**
 * Walk `<dataDir>/threads/<thread>/<cat>/sessions/<session>/`. Fixed depth on
 * purpose: a recursive walk would also pick up prompt archives and fixtures.
 */
export async function discoverSessions(
  dataDir: string,
  filter: DiscoverFilter = {},
): Promise<{ sessions: DiscoveredSession[]; unreadable: number }> {
  const sessions: DiscoveredSession[] = [];
  let unreadable = 0;
  const threadsDir = join(dataDir, 'threads');

  const threads = await safeReaddir(threadsDir);
  for (const threadId of threads) {
    if (filter.threads?.length && !filter.threads.includes(threadId)) continue;
    const cats = await safeReaddir(join(threadsDir, threadId));
    for (const catId of cats) {
      if (filter.cats?.length && !filter.cats.includes(catId)) continue;
      const sessionIds = await safeReaddir(join(threadsDir, threadId, catId, 'sessions'));
      for (const sessionId of sessionIds) {
        const dir = join(threadsDir, threadId, catId, 'sessions', sessionId);
        const sealed = join(dir, 'events.jsonl');
        const live = join(dir, 'events.live.jsonl');
        const sealedExists = existsSync(sealed);
        const liveExists = existsSync(live);
        if (!sealedExists && !liveExists) continue;
        const file = sealedExists ? sealed : live;
        try {
          const info = await stat(file);
          if (filter.sealedAfter !== undefined && info.mtimeMs < filter.sealedAfter) continue;
          sessions.push({
            threadId,
            catId,
            sessionId,
            dir,
            file: sealedExists ? 'events.jsonl' : 'events.live.jsonl',
            mtimeMs: info.mtimeMs,
            live: !sealedExists,
          });
        } catch {
          unreadable++;
        }
      }
    }
  }

  return {
    sessions: filter.includeLive ? sessions : sessions.filter((session) => !session.live),
    unreadable,
  };
}

export interface ReadEventsResult {
  events: TranscriptEventLike[];
  lines: number;
  malformed: number;
  truncated: boolean;
}

export async function readTranscriptEvents(jsonlPath: string): Promise<ReadEventsResult> {
  const events: TranscriptEventLike[] = [];
  let lines = 0;
  let malformed = 0;
  let truncated = false;

  const stream = createReadStream(jsonlPath, { encoding: 'utf-8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.trim().length === 0) continue;
      lines++;
      if (events.length >= MAX_EVENTS_PER_SESSION) {
        truncated = true;
        break;
      }
      try {
        const parsed = JSON.parse(line) as TranscriptEventLike;
        if (typeof parsed?.eventNo !== 'number') {
          malformed++;
          continue;
        }
        events.push(parsed);
      } catch {
        malformed++;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { events, lines, malformed, truncated };
}

/** Existence probe for F301's manifest table — a manifest means the row had an assembled-context ledger. */
export function createManifestProbe(dbPath: string): (invocationId: string) => boolean {
  let db: InstanceType<typeof Database> | undefined;
  let hasTable = false;
  try {
    db = new Database(dbPath, { readonly: true });
    hasTable = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context_manifests'").get(),
    );
  } catch {
    db = undefined;
  }
  const stmt = db && hasTable ? db.prepare('SELECT 1 AS hit FROM context_manifests WHERE invocationId = ?') : undefined;
  return (invocationId: string): boolean => {
    if (!stmt) return false;
    try {
      return Boolean(stmt.get(invocationId));
    } catch {
      return false;
    }
  };
}

export interface ApplyStats {
  inserted: number;
  filledTools: number;
  filledUsage: number;
  failed: number;
}

export function applyPlan(
  plan: BackfillPlan,
  store: EvalRunStore,
  hasManifest: (invocationId: string) => boolean,
): ApplyStats {
  const stats: ApplyStats = { inserted: 0, filledTools: 0, filledUsage: 0, failed: 0 };
  const backfilledAt = Date.now();

  for (const entry of plan.entries) {
    if (entry.action !== 'insert' && entry.action !== 'fill-tools' && entry.action !== 'fill-usage') continue;
    const run = entry.rebuilt;
    try {
      // Re-check right before writing: the online writer may have opened this
      // row between planning and now, and its status is fresher than ours.
      const current = store.getRun(run.runId);
      if (!current) {
        writeInsert(store, run, hasManifest, backfilledAt);
        stats.inserted++;
        continue;
      }
      if (current.derivedFrom?.transcript) continue;
      // Re-check the exact field too: a usage report may have landed between
      // planning and apply, and the online number wins over the transcript fold.
      const fillUsage = entry.action === 'fill-usage' && current.usage === null && run.usage !== null;
      writeToolFill(store, run, backfilledAt, fillUsage);
      if (fillUsage) stats.filledUsage++;
      else stats.filledTools++;
    } catch (err) {
      stats.failed++;
      console.error(`[F302-backfill] write failed for ${run.runId}:`, err);
    }
  }

  return stats;
}

function writeInsert(
  store: EvalRunStore,
  run: RebuiltRun,
  hasManifest: (invocationId: string) => boolean,
  backfilledAt: number,
): void {
  const manifest = hasManifest(run.runId) ? run.runId : null;
  store.startRun({
    runId: run.runId,
    // The transcript envelope carries no parent pointer. Writing a guess would
    // make `finalizeRunsByParent` match a row it should not touch.
    parentInvocationId: null,
    threadId: run.threadId,
    sessionId: run.sessionId,
    catId: run.catId,
    provider: null,
    model: null,
    startedAt: run.startedAt,
    promptFingerprint: null,
    // Not "baseline": that is a claim about an experiment arm we cannot see.
    variantId: null,
    contextManifestId: manifest,
    derivedFrom: derivedFromFor(run, backfilledAt),
  });
  store.finalizeRun({
    runId: run.runId,
    status: run.status,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    terminalReason: run.terminalReason,
    usage: run.usage,
    toolCallCount: run.summary.count,
    toolErrorCount: run.summary.errorCount,
    toolWallMs: run.summary.wallMs,
    derivedFrom: derivedFromFor(run, backfilledAt),
  });
  if (run.tools.length > 0) {
    store.recordTools(
      run.runId,
      run.tools.map((tool) => ({
        index: tool.index,
        phase: 'execution' as const,
        name: tool.name,
        ms: tool.ms,
        ok: tool.ok,
        exitCode: null,
        argsHash: tool.argsHash,
        resultChars: tool.resultChars,
        resultEventNo: tool.resultEventNo,
      })),
    );
  }
}

function writeToolFill(store: EvalRunStore, run: RebuiltRun, backfilledAt: number, fillUsage: boolean): void {
  if (run.tools.length > 0) {
    store.recordTools(
      run.runId,
      run.tools.map((tool) => ({
        index: tool.index,
        phase: 'execution' as const,
        name: tool.name,
        ms: tool.ms,
        ok: tool.ok,
        exitCode: null,
        argsHash: tool.argsHash,
        resultChars: tool.resultChars,
        resultEventNo: tool.resultEventNo,
      })),
    );
  }
  // The pointer is written even when the count is zero: "we scanned and found
  // no tools" must stay distinguishable from "nobody ever scanned".
  store.finalizeRun({
    runId: run.runId,
    // Usage is only ever filled when the column is empty. A run that reported
    // its own cost is authoritative even if the transcript fold looks close;
    // overwriting would replace observed truth with an inference.
    ...(fillUsage ? { usage: run.usage } : {}),
    toolCallCount: run.summary.count,
    toolErrorCount: run.summary.errorCount,
    toolWallMs: run.summary.wallMs,
    derivedFrom: derivedFromFor(run, backfilledAt),
  });
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

export interface RunBackfillSummary {
  sessionsScanned: number;
  runsRebuilt: number;
  summary: BackfillPlan['summary'];
  applied?: ApplyStats;
}

export async function runBackfill(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const discovery = await discoverSessions(args.dataDir, {
    cats: args.cats,
    threads: args.threads,
    includeLive: args.includeLive,
    sealedAfter: args.from,
  });

  const rebuilt: RebuiltRun[] = [];
  const skipped: Array<{ runId?: string; reason: 'no_events' | 'no_timestamp' }> = [];
  const unreadable = discovery.unreadable;
  let sessionFailures = 0;

  for (const session of discovery.sessions) {
    try {
      const read = await readTranscriptEvents(join(session.dir, session.file));
      if (read.truncated) {
        console.warn(
          `[F302-backfill] ${session.sessionId}: transcript exceeded ${MAX_EVENTS_PER_SESSION} events, truncated`,
        );
      }
      const result = rebuildRuns(read.events, { from: args.from, to: args.to });
      rebuilt.push(...result.runs);
      skipped.push(...result.skipped);
      if (args.limit !== undefined && rebuilt.length >= args.limit) break;
    } catch (err) {
      sessionFailures++;
      console.warn(`[F302-backfill] failed to read ${session.dir}:`, err);
    }
  }

  const capped = args.limit !== undefined ? rebuilt.slice(0, args.limit) : rebuilt;

  // Only `--apply` gets a writable handle. A dry run — and every `--verify` —
  // must be incapable of creating the database or migrating the schema, or a
  // "just checking" run quietly changes the thing it was checking.
  const willWrite = args.mode === 'fill' && args.apply;
  const store = new EvalRunStore(args.dbPath, { readonly: !willWrite });
  await store.initialize();

  const online = new Map<string, EvalRunRecord>();
  for (const run of capped) {
    const row = store.getRun(run.runId);
    if (row) online.set(run.runId, row);
  }

  const plan = planBackfill({
    runs: capped,
    online,
    mode: args.mode,
    toleranceMs: args.toleranceMs,
    skipped,
    unreadableSessions: unreadable + sessionFailures,
  });

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          mode: plan.mode,
          sessionsScanned: discovery.sessions.length,
          runsRebuilt: capped.length,
          summary: plan.summary,
          actionable: plan.entries
            .filter((entry) => entry.action !== 'skip-complete')
            .map((entry) => ({
              action: entry.action,
              runId: entry.rebuilt.runId,
              catId: entry.rebuilt.catId,
              status: entry.rebuilt.status,
              statusBasis: entry.rebuilt.statusBasis,
              mismatches: entry.mismatches,
            })),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `[F302-backfill] window ${new Date(args.from).toISOString()} → ${new Date(args.to).toISOString()}  ` +
        `sessions=${discovery.sessions.length}  runs=${capped.length}`,
    );
    console.log(formatPlanPreview(plan));
  }

  if (plan.mode === 'verify') {
    if (capped.length === 0) {
      // "Nothing to compare" is not "everything matches" — saying OK here would
      // turn a mis-typed window into a green check.
      console.log('[F302-backfill] VERIFY SKIPPED: no runs in this window (check --from/--to/--data-dir)');
      return 0;
    }
    if (plan.summary.mismatch > 0) {
      console.error(`[F302-backfill] VERIFY FAILED: ${plan.summary.mismatch} run(s) disagree with the transcript`);
      return 1;
    }
    if (plan.summary.insert > 0) {
      console.log(
        `[F302-backfill] VERIFY OK on ${plan.summary.skipComplete} row(s); ` +
          `${plan.summary.insert} invocation(s) have no ledger row at all — run --apply to fill them`,
      );
      return 0;
    }
    console.log('[F302-backfill] VERIFY OK: rebuilt rows match the ledger on every provable field');
    return 0;
  }

  if (!args.apply) {
    console.log('[F302-backfill] DRY-RUN — re-run with --apply to write.');
    return 0;
  }

  const applied = applyPlan(plan, store, createManifestProbe(args.dbPath));
  console.log(
    `[F302-backfill] applied: inserted=${applied.inserted} filled-tools=${applied.filledTools} filled-usage=${applied.filledUsage} failed=${applied.failed}`,
  );
  return applied.failed === 0 ? 0 : 2;
}

async function main(): Promise<void> {
  try {
    const code = await runBackfill(process.argv.slice(2));
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    console.error('[F302-backfill] failed:', err);
    process.exit(1);
  }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath.length > 0 && entryPath === fileURLToPath(import.meta.url)) {
  void main();
}
