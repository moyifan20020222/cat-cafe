/**
 * F302 dashboard: fold run rows into the numbers an LLM relay console shows —
 * request count, success rate, latency percentiles, tokens, spend.
 *
 * Deliberately a pure function over rows: the store owns SQL, this owns
 * arithmetic, and a test can drive any window without a database.
 *
 * Two rules carried over from the ledger's design:
 *   1. A missing value is `null`, never 0. `costUsd = 0` means "free",
 *      `null` means "the provider never told us" — averaging them together
 *      makes every spend figure look better than reality.
 *   2. Every aggregate reports its own coverage. A p95 computed from 3 of 400
 *      rows is not wrong, but presenting it as "the p95" is.
 *
 * `running` rows older than `staleAfterMs` are counted as `staleRunning` and
 * excluded from latency/success math: they are almost always a crashed process
 * whose close never ran, and letting them sit in the denominator quietly drags
 * the success rate down forever.
 */

import type { EvalRunRecord, EvalRunStatus } from './EvalRunStore.js';

export interface EvalOverviewWindow {
  from: number;
  to: number;
}

export interface LatencySummary {
  /** null when no run in the window reported a duration. */
  p50: number | null;
  p95: number | null;
  p99: number | null;
  avg: number | null;
}

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** cacheRead / (cacheRead + fresh input). null when nothing was reported. */
  cacheReadShare: number | null;
}

export interface CostTotals {
  /** Sum of reported costs. 0 with `coveredRuns = 0` means "nobody reported", not "free". */
  totalUsd: number;
  avgUsdPerRun: number | null;
  coveredRuns: number;
}

export interface StatusCounts {
  total: number;
  succeeded: number;
  failed: number;
  canceled: number;
  canceledByUser: number;
  running: number;
  staleRunning: number;
  /** Everything that reached a terminal state: the success-rate denominator. */
  terminal: number;
  /** succeeded / terminal. null when nothing has finished yet. */
  successRate: number | null;
}

export interface EvalOverviewBucket {
  bucketStart: number;
  runs: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  p95Ms: number | null;
}

export interface EvalOverviewGroup {
  key: string;
  provider: string | null;
  model: string | null;
  catId: string | null;
  runs: number;
  failed: number;
  successRate: number | null;
  latency: LatencySummary;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Runs in this group that reported a cost. */
  costCoveredRuns: number;
}

export interface EvalOverviewRecent {
  runId: string;
  catId: string;
  provider: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: EvalRunStatus;
  terminalReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  costUsd: number | null;
  toolCallCount: number;
  toolErrorCount: number;
  toolWallMs: number;
  /** False when the transcript was never scanned — "0 tools" vs "not looked". */
  toolsScanned: boolean;
}

export interface EvalOverviewCoverage {
  scanned: number;
  cap: number;
  /** The window held more rows than the cap; aggregates are a partial sample. */
  truncated: boolean;
  missingUsage: number;
  missingCost: number;
  missingModel: number;
  missingDuration: number;
  staleRunning: number;
}

export interface EvalOverview {
  window: EvalOverviewWindow;
  bucketMs: number;
  status: StatusCounts;
  latency: LatencySummary;
  tokens: TokenTotals;
  cost: CostTotals;
  tools: { calls: number; errors: number; wallMs: number; errorRate: number | null };
  series: EvalOverviewBucket[];
  byModel: EvalOverviewGroup[];
  byCat: EvalOverviewGroup[];
  failedReasons: Array<{ reason: string; count: number }>;
  recent: EvalOverviewRecent[];
  coverage: EvalOverviewCoverage;
}

export interface ComputeEvalOverviewInput {
  rows: readonly EvalRunRecord[];
  window: EvalOverviewWindow;
  /** Clock override for tests. */
  now?: number;
  /** A `running` row older than this is presumed orphaned. */
  staleAfterMs?: number;
  bucketMs?: number;
  recentLimit?: number;
  cap?: number;
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Nearest-rank percentile. Returns null for an empty sample — not 0ms. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

function summarizeLatency(rows: readonly EvalRunRecord[]): LatencySummary {
  const values = rows
    .map((row) => row.durationMs)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (values.length === 0) return { p50: null, p95: null, p99: null, avg: null };
  const sum = values.reduce((acc, value) => acc + value, 0);
  return {
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    avg: Math.round(sum / values.length),
  };
}

function groupKeyOf(row: EvalRunRecord, mode: 'model' | 'cat'): string {
  if (mode === 'cat') return row.catId;
  // Unknown is a key on purpose: hiding rows whose model was never recorded
  // would make the group table sum to less than the header, with no explanation.
  return row.model ?? 'unknown';
}

function groupRuns(rows: readonly EvalRunRecord[], mode: 'model' | 'cat'): EvalOverviewGroup[] {
  const buckets = new Map<string, EvalRunRecord[]>();
  for (const row of rows) {
    const key = groupKeyOf(row, mode);
    const list = buckets.get(key);
    if (list) list.push(row);
    else buckets.set(key, [row]);
  }

  const groups: EvalOverviewGroup[] = [];
  for (const [key, list] of buckets) {
    const terminal = list.filter((row) => row.status !== 'running');
    const succeeded = terminal.filter((row) => row.status === 'succeeded').length;
    const usage = foldUsage(list);
    const costCovered = list.filter((row) => typeof row.usage?.costUsd === 'number');
    groups.push({
      key,
      provider: list.find((row) => row.provider)?.provider ?? null,
      model: mode === 'model' ? (list[0]?.model ?? null) : (list.find((row) => row.model)?.model ?? null),
      catId: mode === 'cat' ? key : null,
      runs: list.length,
      failed: list.filter((row) => row.status === 'failed').length,
      successRate: terminal.length > 0 ? succeeded / terminal.length : null,
      latency: summarizeLatency(terminal),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: costCovered.reduce((acc, row) => acc + (row.usage?.costUsd ?? 0), 0),
      costCoveredRuns: costCovered.length,
    });
  }

  return groups.sort((a, b) => b.costUsd - a.costUsd || b.runs - a.runs || a.key.localeCompare(b.key));
}

function foldUsage(rows: readonly EvalRunRecord[]): TokenTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let reportedInput = 0;
  let reportedCacheRead = 0;
  for (const row of rows) {
    const usage = row.usage;
    if (!usage) continue;
    inputTokens += usage.inputTokens ?? 0;
    outputTokens += usage.outputTokens ?? 0;
    cacheReadTokens += usage.cacheReadTokens ?? 0;
    cacheCreationTokens += usage.cacheCreationTokens ?? 0;
    if (typeof usage.inputTokens === 'number') reportedInput += usage.inputTokens;
    if (typeof usage.cacheReadTokens === 'number') reportedCacheRead += usage.cacheReadTokens;
  }
  const cacheDenominator = reportedInput + reportedCacheRead;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheReadShare: cacheDenominator > 0 ? reportedCacheRead / cacheDenominator : null,
  };
}

function emptyBucket(bucketStart: number): EvalOverviewBucket {
  return { bucketStart, runs: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, p95Ms: null };
}

export function computeEvalOverview(input: ComputeEvalOverviewInput): EvalOverview {
  const now = input.now ?? Date.now();
  const staleAfterMs = input.staleAfterMs ?? 30 * 60_000;
  const span = Math.max(1, input.window.to - input.window.from);
  const bucketMs = input.bucketMs ?? (span <= 2 * DAY ? HOUR : DAY);
  const recentLimit = Math.max(1, Math.min(200, input.recentLimit ?? 20));
  const cap = input.cap ?? 20_000;

  const rows = [...input.rows].sort((a, b) => b.startedAt - a.startedAt);

  const counts: StatusCounts = {
    total: rows.length,
    succeeded: 0,
    failed: 0,
    canceled: 0,
    canceledByUser: 0,
    running: 0,
    staleRunning: 0,
    terminal: 0,
    successRate: null,
  };
  const terminalRows: EvalRunRecord[] = [];
  for (const row of rows) {
    switch (row.status) {
      case 'succeeded':
        counts.succeeded++;
        counts.terminal++;
        terminalRows.push(row);
        break;
      case 'failed':
        counts.failed++;
        counts.terminal++;
        terminalRows.push(row);
        break;
      case 'canceled':
        counts.canceled++;
        counts.terminal++;
        terminalRows.push(row);
        break;
      case 'canceled_by_user':
        counts.canceledByUser++;
        counts.terminal++;
        terminalRows.push(row);
        break;
      case 'running':
        if (row.startedAt < now - staleAfterMs) counts.staleRunning++;
        else counts.running++;
        break;
      default:
        break;
    }
  }
  counts.successRate = counts.terminal > 0 ? counts.succeeded / counts.terminal : null;

  // Series: iterate buckets across the window so a quiet hour renders as a gap
  // instead of being compressed away.
  const bucketCount = Math.max(1, Math.min(400, Math.ceil(span / bucketMs)));
  const buckets: EvalOverviewBucket[] = [];
  const bucketIndex = new Map<number, EvalOverviewBucket>();
  for (let i = 0; i < bucketCount; i++) {
    const bucket = emptyBucket(input.window.from + i * bucketMs);
    buckets.push(bucket);
    bucketIndex.set(bucket.bucketStart, bucket);
  }
  const bucketDurations = new Map<number, number[]>();
  for (const row of terminalRows) {
    const index = Math.floor((row.startedAt - input.window.from) / bucketMs);
    if (index < 0 || index >= buckets.length) continue;
    const bucket = buckets[index];
    bucket.runs++;
    if (row.status === 'failed') bucket.failed++;
    bucket.inputTokens += row.usage?.inputTokens ?? 0;
    bucket.outputTokens += row.usage?.outputTokens ?? 0;
    bucket.costUsd += row.usage?.costUsd ?? 0;
    if (typeof row.durationMs === 'number') {
      const list = bucketDurations.get(index);
      if (list) list.push(row.durationMs);
      else bucketDurations.set(index, [row.durationMs]);
    }
  }
  for (const [index, values] of bucketDurations) {
    buckets[index].p95Ms = percentile(
      values.sort((a, b) => a - b),
      95,
    );
  }

  const costRows = rows.filter((row) => typeof row.usage?.costUsd === 'number');
  const costTotal = costRows.reduce((acc, row) => acc + (row.usage?.costUsd ?? 0), 0);
  const toolCalls = rows.reduce((acc, row) => acc + row.toolCallCount, 0);
  const toolErrors = rows.reduce((acc, row) => acc + row.toolErrorCount, 0);
  const toolWallMs = rows.reduce((acc, row) => acc + row.toolWallMs, 0);

  const reasonCounts = new Map<string, number>();
  for (const row of rows) {
    if (row.status !== 'failed') continue;
    const reason = row.terminalReason ?? 'unknown';
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }

  return {
    window: input.window,
    bucketMs,
    status: counts,
    latency: summarizeLatency(terminalRows),
    tokens: foldUsage(rows),
    cost: {
      totalUsd: costTotal,
      avgUsdPerRun: costRows.length > 0 ? costTotal / costRows.length : null,
      coveredRuns: costRows.length,
    },
    tools: {
      calls: toolCalls,
      errors: toolErrors,
      wallMs: toolWallMs,
      errorRate: toolCalls > 0 ? toolErrors / toolCalls : null,
    },
    series: buckets,
    byModel: groupRuns(rows, 'model'),
    byCat: groupRuns(rows, 'cat'),
    failedReasons: [...reasonCounts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count),
    recent: rows.slice(0, recentLimit).map((row) => ({
      runId: row.runId,
      catId: row.catId,
      provider: row.provider,
      model: row.model,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      durationMs: row.durationMs,
      status: row.status,
      terminalReason: row.terminalReason,
      inputTokens: row.usage?.inputTokens ?? null,
      outputTokens: row.usage?.outputTokens ?? null,
      cacheReadTokens: row.usage?.cacheReadTokens ?? null,
      costUsd: row.usage?.costUsd ?? null,
      toolCallCount: row.toolCallCount,
      toolErrorCount: row.toolErrorCount,
      toolWallMs: row.toolWallMs,
      toolsScanned: Boolean(row.derivedFrom?.transcript),
    })),
    coverage: {
      scanned: rows.length,
      cap,
      truncated: rows.length >= cap,
      missingUsage: rows.filter((row) => row.usage === null).length,
      missingCost: rows.filter((row) => typeof row.usage?.costUsd !== 'number').length,
      missingModel: rows.filter((row) => !row.model).length,
      missingDuration: rows.filter((row) => row.durationMs === null).length,
      staleRunning: counts.staleRunning,
    },
  };
}
