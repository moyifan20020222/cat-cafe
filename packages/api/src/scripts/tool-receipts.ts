/**
 * F303 — `tool-receipts` CLI.
 *
 *   pnpm --filter @cat-cafe/api build
 *   node packages/api/dist/scripts/tool-receipts.js --days 1
 *   node packages/api/dist/scripts/tool-receipts.js --thread <id> --state orphaned
 *
 * Prints one receipt per tool call: intent event -> outcome event, the state in
 * between, and whether the verdict was reported by the provider or assumed.
 *
 * Read-only by construction. It reads the same `events.jsonl` the run ledger is
 * built from and writes nothing anywhere, because a receipt is a projection and
 * a projection that stores itself is a second truth source.
 *
 * Options mirror `eval-run-backfill` where they overlap (`--from/--to/--days`,
 * `--data-dir`, `--cat`, `--thread`, `--live`, `--limit`), so an operator who
 * already learned one of these tools does not have to learn a second dialect.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_STALL_SILENCE_MS,
  summarizeToolReceipts,
  TOOL_EXECUTION_STATES,
  type ToolExecutionState,
  type ToolReceipt,
  type ToolReceiptBudget,
  type ToolReceiptLiveness,
} from '@cat-cafe/shared';
import { type ExtractedToolCall, extractToolCalls } from '../domains/memory/eval-tool-extract.js';
import {
  buildToolLatencyBaseline,
  DEFAULT_TOOL_BUDGET_POLICY,
  type ToolBudgetPolicy,
  type ToolLatencyBaseline,
} from '../domains/memory/tool-latency-budget.js';
import { annotateToolBudgets, annotateToolLiveness, deriveToolReceipts } from '../domains/memory/tool-receipt.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { groupInvocationEvents, type InvocationSlice } from './eval-run-backfill/core.js';
import { discoverSessions, parseTimeBound, readTranscriptEvents } from './eval-run-backfill.js';

const USAGE = `Usage: node dist/scripts/tool-receipts.js [options]

Derive tool execution receipts from session transcripts. Read-only.

Options:
  --from <date|Nd>     window start (ISO date, epoch ms, or e.g. 7d). Default: 7d
  --to <date>          window end, exclusive. Default: now
  --days <N>           shorthand for --from <N>d (default: 7)
  --data-dir <path>    transcript root (default: $TRANSCRIPT_DATA_DIR or <repo>/data/transcripts)
  --cat <catId>        only this cat (repeatable)
  --thread <threadId>  only this thread (repeatable)
  --state <state>      only invocations holding at least one receipt in this state
                       (${TOOL_EXECUTION_STATES.join(' | ')})
  --budget-factor <N>  scale the per-tool p90 by N (default: ${DEFAULT_TOOL_BUDGET_POLICY.factor})
  --budget-floor <ms>  minimum budget for any tool (default: ${DEFAULT_TOOL_BUDGET_POLICY.floorMs})
  --no-budget          skip timeliness (states only)
  --expect-progress    treat every tool as expected to report progress, so silence is
                       judged. Optionally take a comma-separated tool list to scope it.
                       Off by default: a channel that never promised progress cannot
                       stall, and claiming otherwise would invent a verdict.
  --stall-silence <ms> silence that counts as stalled (default: ${DEFAULT_STALL_SILENCE_MS})
  --live               include transcripts that never sealed (still in flight)
  --limit <N>          stop after N invocations
  --json               machine-readable output
  --help               print this help
`;

export interface ToolReceiptsArgs {
  from: number;
  to: number;
  dataDir: string;
  cats: string[];
  threads: string[];
  state?: ToolExecutionState;
  /** False when `--no-budget`: the receipt then carries states only. */
  budget: boolean;
  budgetFactor: number;
  budgetFloorMs: number;
  /** `true` = every tool; a list = only those names; empty = silence is never judged. */
  expectProgress: true | string[];
  stallSilenceMs: number;
  includeLive: boolean;
  limit?: number;
  json: boolean;
  help: boolean;
}

export interface InvocationReceipts {
  runId: string;
  threadId: string;
  catId: string;
  sessionId: string;
  /** False for live transcripts: an unresolved call may still resolve. */
  closed: boolean;
  /** False when `--expect-progress` was not given: silence carries no verdict. */
  livenessJudged: boolean;
  summary: ReturnType<typeof summarizeToolReceipts>;
  receipts: ToolReceipt[];
}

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

function parsePositiveNumber(raw: string, flag: string): number {
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} requires a positive number, got: ${raw}`);
  return value;
}

function parseState(raw: string): ToolExecutionState {
  // Derived from the shared tuple: a new state must be filterable the day it is
  // added, not the day someone notices this list drifted.
  const allowed: readonly string[] = TOOL_EXECUTION_STATES;
  if (!allowed.includes(raw)) throw new Error(`--state must be one of ${allowed.join(', ')}, got: ${raw}`);
  return raw as ToolExecutionState;
}

/**
 * A bare flag means "every tool in this scan", which is the honest reading for
 * a scan of a single channel. A value scopes it, because a mixed scan may
 * contain tools that were never going to speak.
 *
 * Returns the index of the last argv item consumed.
 */
function consumeExpectProgress(out: ToolReceiptsArgs, argv: readonly string[], index: number): number {
  const next = argv[index + 1];
  if (!next || next.startsWith('--')) {
    out.expectProgress = true;
    return index;
  }
  const names = next
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) throw new Error('--expect-progress requires at least one tool name');
  const current = out.expectProgress === true ? [] : out.expectProgress;
  out.expectProgress = [...current, ...names];
  return index + 1;
}

/**
 * `true` = every tool, `string[]` = only those names, empty = nobody.
 *
 * The empty case is not "all", it is "none on purpose": a channel that never
 * promised progress must not have its silence scored as a stall.
 */
function progressPredicate(value: true | string[]): boolean | ((toolName: string) => boolean) {
  if (value === true) return true;
  if (value.length === 0) return false;
  return (toolName: string) => value.includes(toolName);
}

export function parseArgs(argv: readonly string[]): ToolReceiptsArgs {
  const root = findMonorepoRoot(process.cwd());
  const out: ToolReceiptsArgs = {
    from: 0,
    to: 0,
    dataDir: process.env.TRANSCRIPT_DATA_DIR ?? join(root, 'data', 'transcripts'),
    cats: [],
    threads: [],
    budget: true,
    budgetFactor: DEFAULT_TOOL_BUDGET_POLICY.factor,
    budgetFloorMs: DEFAULT_TOOL_BUDGET_POLICY.floorMs,
    expectProgress: [],
    stallSilenceMs: DEFAULT_STALL_SILENCE_MS,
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
      case '--json':
        out.json = true;
        break;
      case '--live':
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
      case '--cat':
        out.cats.push(readValue(argv, i, '--cat'));
        i++;
        break;
      case '--thread':
        out.threads.push(readValue(argv, i, '--thread'));
        i++;
        break;
      case '--state':
        out.state = parseState(readValue(argv, i, '--state'));
        i++;
        break;
      case '--budget-factor':
        out.budgetFactor = parsePositiveNumber(readValue(argv, i, '--budget-factor'), '--budget-factor');
        i++;
        break;
      case '--budget-floor':
        out.budgetFloorMs = parsePositiveInt(readValue(argv, i, '--budget-floor'), '--budget-floor');
        i++;
        break;
      case '--no-budget':
        out.budget = false;
        break;
      case '--expect-progress':
        i = consumeExpectProgress(out, argv, i);
        break;
      case '--stall-silence':
        out.stallSilenceMs = parsePositiveInt(readValue(argv, i, '--stall-silence'), '--stall-silence');
        i++;
        break;
      case '--limit':
        out.limit = parsePositiveInt(readValue(argv, i, '--limit'), '--limit');
        i++;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  // Resolve the window once, after every flag is known, so ordering cannot
  // change the answer.
  const to = toRaw !== undefined ? parseTimeBound(toRaw, 'to') : Date.now();
  out.to = to;
  out.from = fromRaw !== undefined ? parseTimeBound(fromRaw, 'from') : to - (days ?? 7) * 86_400_000;
  if (out.from >= out.to) throw new Error('--from must be earlier than --to');
  return out;
}

export function formatReceiptLine(receipt: ToolReceipt): string {
  const state = receipt.state.padEnd(13);
  const source = receipt.statusSource.padEnd(8);
  const duration = receipt.ms === null ? '-' : `${receipt.ms}ms`;
  const pointer =
    receipt.outcomeEventNo === null
      ? `e${receipt.intentEventNo} -> -`
      : `e${receipt.intentEventNo} -> e${receipt.outcomeEventNo}`;
  // The reason is the whole point of separating declined from failed; a line
  // that says "declined" and hides why forces the reader back to the transcript.
  const reason = receipt.declineReason ? `  (${receipt.declineReason})` : '';
  // Only overruns are printed. A line per call saying "within budget" turns the
  // one row that matters into background noise.
  const late = formatBudget(receipt.budget);
  const quiet = formatLiveness(receipt.liveness);
  return `  #${String(receipt.index).padEnd(3)} ${receipt.toolName.padEnd(28)} ${state} ${source} ${duration.padStart(9)}  ${pointer}${reason}${late}${quiet}`;
}

function formatBudget(budget: ToolReceiptBudget | null): string {
  if (!budget?.exceeded || budget.elapsedMs === null) return '';
  return `  over-budget ${(budget.elapsedMs / budget.limitMs).toFixed(1)}x (>${budget.limitMs}ms)`;
}

function formatLiveness(liveness: ToolReceiptLiveness): string {
  if (liveness.stalled) {
    // Two observations share the verdict but not the wording: a call that spoke
    // and stopped, and a trusted tool that never spoke at all.
    const quiet = Math.round((liveness.silenceMs ?? liveness.sinceStartMs ?? 0) / 1000);
    return liveness.silenceMs !== null ? `  stalled ${quiet}s silent` : `  stalled ${quiet}s silent-since-start`;
  }
  // Expected to speak, still running, and never heard from — an observation, not
  // a verdict. Printing nothing here would make an unjudgeable call look clean.
  if (liveness.expectsProgress && !liveness.trusted && liveness.sinceStartMs !== null) {
    return `  awaiting-first ${Math.round(liveness.sinceStartMs / 1000)}s (untrusted)`;
  }
  return '';
}

function collectToolsWithProgress(collected: readonly { calls: readonly ExtractedToolCall[] }[]): Set<string> {
  const names = new Set<string>();
  for (const entry of collected) {
    for (const call of entry.calls) {
      // One sighting is enough: trust is a property of the tool, not of the
      // call, and a single speaking call proves the channel can carry it.
      if (call.progressCount > 0) names.add(call.name);
    }
  }
  return names;
}

export function formatInvocation(entry: InvocationReceipts): string {
  const { summary } = entry;
  const budgeted = entry.receipts.filter((receipt) => receipt.budget !== null).length;
  const head =
    `run ${entry.runId.slice(0, 8)}  ${entry.catId}@${entry.threadId.slice(0, 10)}` +
    `  closed=${entry.closed ? 'yes' : 'no'}` +
    `  tools=${summary.total} settled=${summary.settled} unresolved=${summary.unresolved}` +
    ` failed=${summary.failed} declined=${summary.declined} indeterminate=${summary.indeterminate}` +
    ` assumed=${summary.assumed} overBudget=${summary.overBudget}` +
    // "0 stalled" means something different when silence was never judged, and
    // different again when calls could not be judged for lack of a baseline.
    (entry.livenessJudged ? ` stalled=${summary.stalled} unsignalled=${summary.unsignalled}` : ' stalled=off') +
    // How many calls had a cohort at all: "0 over budget" means something
    // different when no call could be judged.
    ` budgeted=${budgeted}/${summary.total}`;
  return [head, ...entry.receipts.map(formatReceiptLine)].join('\n');
}

export async function runToolReceipts(argv: readonly string[]): Promise<number> {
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

  // Pass 1 collects calls, pass 2 derives receipts. The split exists because a
  // budget needs a cohort, and a cohort spans invocations: deriving receipts
  // while scanning would make each receipt's timeliness depend on scan order.
  const collected: { slice: InvocationSlice; closed: boolean; calls: ExtractedToolCall[] }[] = [];
  let sessionsScanned = 0;

  for (const session of discovery.sessions) {
    const path = join(session.dir, session.file);
    if (!existsSync(path)) continue;
    sessionsScanned++;
    const read = await readTranscriptEvents(path);
    for (const slice of groupInvocationEvents(read.events)) {
      // A slice with no timestamps cannot be placed in a window. Including it
      // would make `--from/--to` quietly behave as if it were unbounded.
      if (!Number.isFinite(slice.startedAt)) continue;
      if (slice.startedAt < args.from || slice.startedAt >= args.to) continue;
      // A live transcript may still write the outcome; a sealed one cannot.
      collected.push({ slice, closed: !session.live, calls: extractToolCalls(slice.events) });
    }
  }

  const policy: ToolBudgetPolicy = {
    ...DEFAULT_TOOL_BUDGET_POLICY,
    factor: args.budgetFactor,
    floorMs: args.budgetFloorMs,
  };
  const baseline: ToolLatencyBaseline = buildToolLatencyBaseline(
    collected.flatMap((entry) => entry.calls.map((call) => ({ name: call.name, ms: call.ms }))),
  );
  // Trust is a cohort fact too: a tool earns the right to be called quiet only
  // after something in this window was heard speaking for it. Scoped to the
  // scan on purpose — a tool that stopped reporting months ago should not stay
  // certifiable forever.
  const toolsWithProgress = collectToolsWithProgress(collected);

  const invocations: InvocationReceipts[] = [];
  const livenessJudged = args.expectProgress === true || args.expectProgress.length > 0;
  const expectsProgress = progressPredicate(args.expectProgress);
  for (const { slice, closed, calls } of collected) {
    const derived = deriveToolReceipts(calls, { invocationClosed: closed });
    // Open calls are measured against the window end, so the same window always
    // yields the same answer instead of drifting with wall-clock time.
    const timed = args.budget ? annotateToolBudgets(derived, { baseline, policy, observedAt: args.to }) : derived;
    // Liveness is judged separately from timeliness: one asks whether the call
    // outgrew its peers, the other whether it stopped speaking at all.
    const receipts = annotateToolLiveness(timed, {
      expectsProgress,
      isTrusted: (toolName) => toolsWithProgress.has(toolName),
      silenceMs: args.stallSilenceMs,
      observedAt: args.to,
      // Sealed transcripts have no live clock for their orphaned calls; the
      // invocation's own end is the only far end that means anything.
      endedAt: slice.endedAt,
    });
    if (args.state && !receipts.some((receipt) => receipt.state === args.state)) continue;
    invocations.push({
      runId: slice.runId,
      threadId: slice.threadId,
      catId: slice.catId,
      sessionId: slice.sessionId,
      closed,
      livenessJudged,
      summary: summarizeToolReceipts(receipts),
      receipts,
    });
    // Applied after filtering so `--limit 5 --state orphaned` means five orphaned
    // runs, not five scanned runs of which two happened to qualify.
    if (args.limit !== undefined && invocations.length >= args.limit) break;
  }

  const totals = invocations.reduce(
    (acc, entry) => ({
      tools: acc.tools + entry.summary.total,
      unresolved: acc.unresolved + entry.summary.unresolved,
      failed: acc.failed + entry.summary.failed,
      declined: acc.declined + entry.summary.declined,
      assumed: acc.assumed + entry.summary.assumed,
      overBudget: acc.overBudget + entry.summary.overBudget,
      stalled: acc.stalled + entry.summary.stalled,
      unsignalled: acc.unsignalled + entry.summary.unsignalled,
    }),
    { tools: 0, unresolved: 0, failed: 0, declined: 0, assumed: 0, overBudget: 0, stalled: 0, unsignalled: 0 },
  );

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          window: { from: args.from, to: args.to },
          sessionsScanned,
          invocations: invocations.length,
          totals,
          runs: invocations,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.log(
    `[F303-receipts] ${new Date(args.from).toISOString()} -> ${new Date(args.to).toISOString()}  ` +
      `sessions=${sessionsScanned} invocations=${invocations.length} tools=${totals.tools} ` +
      `unresolved=${totals.unresolved} failed=${totals.failed} declined=${totals.declined}` +
      ` assumed=${totals.assumed} overBudget=${totals.overBudget}` +
      (livenessJudged ? ` stalled=${totals.stalled} unsignalled=${totals.unsignalled}` : ' stalled=off'),
  );
  if (invocations.length === 0) {
    // "Nothing found" is not "nothing happened": a wrong window or data dir must
    // say so instead of printing a clean empty table.
    console.log('[F303-receipts] no invocations in this window (check --from/--to/--data-dir, or --live)');
    return 0;
  }
  for (const entry of invocations) console.log(formatInvocation(entry));
  return 0;
}

async function main(): Promise<void> {
  try {
    const code = await runToolReceipts(process.argv.slice(2));
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    console.error('[F303-receipts] failed:', err);
    process.exit(1);
  }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath.length > 0 && entryPath === fileURLToPath(import.meta.url)) {
  void main();
}
