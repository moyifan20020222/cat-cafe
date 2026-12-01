/**
 * F302 Phase A — pure core of the eval-run backfill.
 *
 * Why this exists: the online writer only sees the turns it was wired into. A
 * process killed between the terminal event and the ledger write, a turn that
 * ran before the feature existed, or the `messages.ts` direct path all leave a
 * hole. This module turns the canonical transcript back into run rows so the
 * hole is repairable — and, more importantly, so the ledger can be *checked*
 * against its own source (AC-A3). If the two ever disagree, the transcript wins,
 * because the ledger is a projection and must never become a second truth.
 *
 * Everything here is deterministic and IO-free: the CLI feeds it events and the
 * rows already in sqlite, it returns a plan. That split is what makes the rules
 * testable without a filesystem or a database.
 *
 * What the transcript CANNOT prove, and therefore never gets overwritten:
 * `provider`, `model`, `promptFingerprint`, `variantId`, `parentInvocationId`
 * (the envelope has no parent pointer), `apiDurationMs`, `firstTokenMs`,
 * `contextSignals`, `outcomeRef`. Verification reports these as `unprovable`
 * instead of inventing an equality.
 */

import { mergeTokenUsage, type TokenUsage } from '../../domains/cats/services/types.js';
import type { EvalRunDerivedFrom, EvalRunRecord, EvalRunUsage } from '../../domains/memory/EvalRunStore.js';
import { toEvalRunUsage } from '../../domains/memory/eval-run-usage.js';
import {
  type ExtractedToolCall,
  extractToolCalls,
  summarizeToolCalls,
  type ToolCallSummary,
} from '../../domains/memory/eval-tool-extract.js';

/** One decoded line of `events.jsonl`. */
export interface TranscriptEventLike {
  eventNo: number;
  t?: number;
  invocationId?: string;
  threadId?: string;
  catId?: string;
  sessionId?: string;
  event?: Record<string, unknown>;
}

export interface InvocationSlice {
  runId: string;
  threadId: string;
  catId: string;
  sessionId: string;
  events: TranscriptEventLike[];
  startedAt: number;
  endedAt: number;
  fromEventNo: number;
  toEventNo: number;
}

/**
 * `done` = the provider stream closed normally.
 * `error` = an error event was never followed by further output (the catch path
 *   emits `error` then `done`, so "error immediately before the end" is a
 *   terminal failure, while a mid-stream error that was followed by text is a
 *   recovered retry).
 * `incomplete` = no `done` at all in a sealed session: the process died.
 */
export type StatusBasis = 'done' | 'error' | 'incomplete';

export interface RebuiltRun {
  runId: string;
  threadId: string;
  catId: string;
  sessionId: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  status: 'succeeded' | 'failed';
  terminalReason: string | null;
  statusBasis: StatusBasis;
  /** Null when no `metadata.usage` was observed, or when the run never ended. */
  usage: EvalRunUsage | null;
  tools: ExtractedToolCall[];
  summary: ToolCallSummary;
  eventRange: { fromEventNo: number; toEventNo: number };
}

export interface SkippedInvocation {
  runId?: string;
  reason: 'no_events' | 'no_timestamp';
}

export interface RebuildResult {
  runs: RebuiltRun[];
  skipped: SkippedInvocation[];
}

/** Events that count as "the run made progress after this error". */
const PROGRESS_EVENT_TYPES = new Set(['text', 'assistant', 'tool_use', 'tool_result', 'system_info']);

export interface RebuildOptions {
  /** Inclusive lower bound on `startedAt`. */
  from?: number;
  /** Exclusive upper bound on `startedAt`. */
  to?: number;
}

/**
 * Rebuild every run in a session transcript, oldest first.
 *
 * Events without an `invocationId` are dropped rather than attributed to a
 * neighbour: a system event with no owner is not evidence about any run.
 */
export function rebuildRuns(events: readonly TranscriptEventLike[], options: RebuildOptions = {}): RebuildResult {
  const slices = groupInvocationEvents(events);
  const runs: RebuiltRun[] = [];
  const skipped: SkippedInvocation[] = [];

  for (const slice of slices) {
    if (options.from !== undefined && slice.startedAt < options.from) continue;
    if (options.to !== undefined && slice.startedAt >= options.to) continue;
    const rebuilt = rebuildRun(slice);
    if (!rebuilt) {
      skipped.push({ runId: slice.runId, reason: 'no_timestamp' });
      continue;
    }
    runs.push(rebuilt);
  }

  runs.sort((left, right) => left.startedAt - right.startedAt);
  return { runs, skipped };
}

/**
 * Group a session's events by invocation, preserving event order inside each
 * group. Invocations are normally contiguous, but grouping rather than
 * slicing-on-change keeps the result correct if a provider ever interleaves.
 */
export function groupInvocationEvents(events: readonly TranscriptEventLike[]): InvocationSlice[] {
  const byRun = new Map<string, TranscriptEventLike[]>();
  for (const entry of events) {
    if (!entry.invocationId) continue;
    const bucket = byRun.get(entry.invocationId);
    if (bucket) bucket.push(entry);
    else byRun.set(entry.invocationId, [entry]);
  }

  const slices: InvocationSlice[] = [];
  for (const [runId, bucket] of byRun) {
    bucket.sort((left, right) => left.eventNo - right.eventNo);
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    const timestamps = bucket.map((entry) => entry.t).filter((t): t is number => typeof t === 'number');
    if (timestamps.length === 0) {
      // Surface it instead of fabricating a startedAt — the store column is NOT
      // NULL and a made-up timestamp would poison every duration aggregate.
      slices.push({
        runId,
        threadId: first?.threadId ?? '',
        catId: first?.catId ?? '',
        sessionId: first?.sessionId ?? '',
        events: bucket,
        startedAt: Number.NaN,
        endedAt: Number.NaN,
        fromEventNo: first?.eventNo ?? 0,
        toEventNo: last?.eventNo ?? 0,
      });
      continue;
    }
    slices.push({
      runId,
      threadId: first?.threadId ?? '',
      catId: first?.catId ?? '',
      sessionId: first?.sessionId ?? '',
      events: bucket,
      startedAt: Math.min(...timestamps),
      endedAt: Math.max(...timestamps),
      fromEventNo: first?.eventNo ?? 0,
      toEventNo: last?.eventNo ?? 0,
    });
  }

  slices.sort((left, right) => left.startedAt - right.startedAt);
  return slices;
}

export function rebuildRun(slice: InvocationSlice): RebuiltRun | null {
  if (slice.events.length === 0) return null;
  if (!Number.isFinite(slice.startedAt) || !Number.isFinite(slice.endedAt)) return null;
  if (!slice.threadId || !slice.catId || !slice.sessionId) return null;

  const basis = detectStatusBasis(slice.events);
  const usage = foldUsage(slice.events);
  const tools = extractToolCalls(slice.events);
  const summary = summarizeToolCalls(tools);

  return {
    runId: slice.runId,
    threadId: slice.threadId,
    catId: slice.catId,
    sessionId: slice.sessionId,
    startedAt: slice.startedAt,
    endedAt: slice.endedAt,
    durationMs: Math.max(0, slice.endedAt - slice.startedAt),
    status: basis === 'done' ? 'succeeded' : 'failed',
    terminalReason: basis === 'done' ? null : basis === 'error' ? 'provider_error' : 'incomplete_transcript',
    statusBasis: basis,
    // A truncated run's usage is a lower bound, so it is not written at all:
    // an under-reported cost quietly makes the run look cheap, which is worse
    // than a null that says "we could not measure this".
    usage: basis === 'incomplete' ? null : usage,
    tools,
    summary,
    eventRange: { fromEventNo: slice.fromEventNo, toEventNo: slice.toEventNo },
  };
}

export function detectStatusBasis(events: readonly TranscriptEventLike[]): StatusBasis {
  let hasDone = false;
  let lastErrorIndex = -1;
  for (let i = 0; i < events.length; i++) {
    const type = events[i]?.event?.type;
    if (type === 'done') hasDone = true;
    if (type === 'error') lastErrorIndex = i;
  }
  if (lastErrorIndex >= 0) {
    const recovered = events
      .slice(lastErrorIndex + 1)
      .some((entry) => PROGRESS_EVENT_TYPES.has(String(entry.event?.type ?? '')));
    if (!recovered) return 'error';
  }
  return hasDone ? 'done' : 'incomplete';
}

/**
 * Fold `metadata.usage` exactly the way the online writer does, so both sides of
 * AC-A3 see the same numbers. `mergeTokenUsage` adds the cumulative fields and
 * keeps the latest snapshot for the contextual ones.
 */
export function foldUsage(events: readonly TranscriptEventLike[]): EvalRunUsage | null {
  let folded: TokenUsage | undefined;
  for (const entry of events) {
    const metadata = entry.event?.metadata;
    if (!metadata || typeof metadata !== 'object') continue;
    const usage = (metadata as { usage?: unknown }).usage;
    if (!usage || typeof usage !== 'object') continue;
    folded = mergeTokenUsage(folded, usage as TokenUsage);
  }
  return folded ? toEvalRunUsage(folded) : null;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export type BackfillMode = 'fill' | 'verify';

/**
 * `insert`      no row online — the hole this script exists for.
 * `fill-usage`  row exists, never scanned, and its usage is absent while the
 *               transcript proves what was consumed. Covers failed runs: the
 *               tokens burned before the throw were still billed, but the online
 *               writer had no `done` event to read them from.
 * `fill-tools`  row exists but was never scanned for tools (no transcript
 *               pointer). Safe: it only writes counts + the pointer, never
 *               status, usage or wall-clock.
 * `skip-complete` row already carries a transcript pointer.
 * `mismatch`    verify only: rebuilt row disagrees with the online row.
 */
export type BackfillAction = 'insert' | 'fill-usage' | 'fill-tools' | 'skip-complete' | 'mismatch';

export type DiffKind = 'different' | 'only-online' | 'only-rebuilt';

export interface FieldDiff {
  field: string;
  online: unknown;
  rebuilt: unknown;
  kind: DiffKind;
}

export interface RunComparison {
  mismatches: FieldDiff[];
  /** Fields the transcript cannot prove; never compared, always reported. */
  unprovable: string[];
}

export interface BackfillEntry {
  action: BackfillAction;
  rebuilt: RebuiltRun;
  online: EvalRunRecord | null;
  mismatches: FieldDiff[];
}

export interface BackfillSummary {
  scanned: number;
  insert: number;
  fillTools: number;
  fillUsage: number;
  skipComplete: number;
  mismatch: number;
  skippedSlices: number;
  unreadableSessions: number;
}

export interface BackfillPlan {
  mode: BackfillMode;
  entries: BackfillEntry[];
  summary: BackfillSummary;
  skipped: SkippedInvocation[];
}

/** Fields with no representation in the transcript. Reported, never faked. */
export const UNPROVABLE_FIELDS: readonly string[] = [
  'parentInvocationId',
  'provider',
  'model',
  'promptFingerprint',
  'variantId',
  'apiDurationMs',
  'firstTokenMs',
  'contextSignals',
  'outcomeRef',
];

const USAGE_FIELDS: readonly (keyof EvalRunUsage)[] = [
  'providerDurationMs',
  'providerApiDurationMs',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'costUsd',
  'numTurns',
  'contextFillTokens',
];

/** Provider-reported money is a float; compare at micro-dollar precision. */
const COST_EPSILON = 1e-6;

export interface CompareOptions {
  /**
   * Transcript timestamps are append times, while the online writer stamps
   * `startedAt` just before the first append and `endedAt` after the close.
   * A few hundred ms of skew is expected; a multi-second skew is a finding.
   */
  toleranceMs?: number;
}

export function compareRun(online: EvalRunRecord, rebuilt: RebuiltRun, options: CompareOptions = {}): RunComparison {
  const toleranceMs = options.toleranceMs ?? 5_000;
  const mismatches: FieldDiff[] = [];

  const exact = (field: string, left: unknown, right: unknown): void => {
    if (left !== right) mismatches.push({ field, online: left, rebuilt: right, kind: 'different' });
  };
  const near = (field: string, left: number | null, right: number | null): void => {
    if (left === null || right === null) {
      if (left !== right) mismatches.push({ field, online: left, rebuilt: right, kind: 'different' });
      return;
    }
    if (Math.abs(left - right) > toleranceMs) {
      mismatches.push({ field, online: left, rebuilt: right, kind: 'different' });
    }
  };

  exact('threadId', online.threadId, rebuilt.threadId);
  exact('catId', online.catId, rebuilt.catId);
  exact('sessionId', online.sessionId, rebuilt.sessionId);
  exact('status', online.status, rebuilt.status);
  exact('toolCallCount', online.toolCallCount, rebuilt.summary.count);
  exact('toolErrorCount', online.toolErrorCount, rebuilt.summary.errorCount);
  exact('toolWallMs', online.toolWallMs, rebuilt.summary.wallMs);
  near('startedAt', online.startedAt, rebuilt.startedAt);
  near('endedAt', online.endedAt, rebuilt.endedAt);
  near('durationMs', online.durationMs, rebuilt.durationMs);

  compareUsage(online.usage, rebuilt.usage, mismatches);

  return { mismatches, unprovable: [...UNPROVABLE_FIELDS] };
}

function compareUsage(online: EvalRunUsage | null, rebuilt: EvalRunUsage | null, out: FieldDiff[]): void {
  if (online === null && rebuilt === null) return;
  for (const field of USAGE_FIELDS) {
    const left = online?.[field];
    const right = rebuilt?.[field];
    if (left === undefined && right === undefined) continue;
    const name = `usage.${field}`;
    if (left === undefined) {
      out.push({ field: name, online: undefined, rebuilt: right ?? null, kind: 'only-rebuilt' });
      continue;
    }
    if (right === undefined) {
      out.push({ field: name, online: left, rebuilt: undefined, kind: 'only-online' });
      continue;
    }
    if (field === 'costUsd' ? Math.abs(left - right) > COST_EPSILON : left !== right) {
      out.push({ field: name, online: left, rebuilt: right, kind: 'different' });
    }
  }
}

export interface PlanBackfillInput {
  runs: readonly RebuiltRun[];
  /** Rows already in the ledger, keyed by `runId`. */
  online: ReadonlyMap<string, EvalRunRecord>;
  mode: BackfillMode;
  toleranceMs?: number;
  skipped?: readonly SkippedInvocation[];
  unreadableSessions?: number;
}

export function planBackfill(input: PlanBackfillInput): BackfillPlan {
  const entries: BackfillEntry[] = [];
  const summary: BackfillSummary = {
    scanned: input.runs.length,
    insert: 0,
    fillTools: 0,
    fillUsage: 0,
    skipComplete: 0,
    mismatch: 0,
    skippedSlices: input.skipped?.length ?? 0,
    unreadableSessions: input.unreadableSessions ?? 0,
  };

  for (const rebuilt of input.runs) {
    const online = input.online.get(rebuilt.runId) ?? null;

    if (!online) {
      entries.push({ action: 'insert', rebuilt, online: null, mismatches: [] });
      summary.insert++;
      continue;
    }

    if (input.mode === 'verify') {
      const comparison = compareRun(online, rebuilt, { toleranceMs: input.toleranceMs });
      if (comparison.mismatches.length > 0) {
        entries.push({ action: 'mismatch', rebuilt, online, mismatches: comparison.mismatches });
        summary.mismatch++;
      } else {
        entries.push({ action: 'skip-complete', rebuilt, online, mismatches: [] });
        summary.skipComplete++;
      }
      continue;
    }

    // Fill mode never rewrites a settled row. The only safe repairs are the ones
    // that add what is provably absent: a missing usage fold and the tool scan.
    if (online.derivedFrom?.transcript) {
      entries.push({ action: 'skip-complete', rebuilt, online, mismatches: [] });
      summary.skipComplete++;
      continue;
    }

    // Failed runs land here with `usage = null` because there was no `done`
    // event; the transcript still proves which turns were billed. A `null`
    // rebuilt usage (truncated transcript) is not evidence, so it stays
    // `fill-tools`.
    if (online.usage === null && rebuilt.usage !== null) {
      entries.push({ action: 'fill-usage', rebuilt, online, mismatches: [] });
      summary.fillUsage++;
      continue;
    }

    entries.push({ action: 'fill-tools', rebuilt, online, mismatches: [] });
    summary.fillTools++;
  }

  return {
    mode: input.mode,
    entries,
    summary,
    skipped: [...(input.skipped ?? [])],
  };
}

/** Derived-from pointer for a rebuilt row. `statusBasis` is what makes the row auditable. */
export function derivedFromFor(run: RebuiltRun, backfilledAt: number): EvalRunDerivedFrom {
  return {
    transcript: {
      sessionId: run.sessionId,
      fromEventNo: run.eventRange.fromEventNo,
      toEventNo: run.eventRange.toEventNo,
      statusBasis: run.statusBasis,
      backfilledAt,
    },
  };
}

export interface FormatOptions {
  /** How many sample entries to print. */
  sampleLimit?: number;
}

export function formatPlanPreview(plan: BackfillPlan, options: FormatOptions = {}): string {
  const sampleLimit = options.sampleLimit ?? 10;
  const lines: string[] = [];
  const s = plan.summary;

  lines.push(
    `[F302-backfill] mode=${plan.mode}  scanned=${s.scanned}  insert=${s.insert}  ` +
      `fill-tools=${s.fillTools}  fill-usage=${s.fillUsage}  skip-complete=${s.skipComplete}  mismatch=${s.mismatch}` +
      (s.skippedSlices > 0 ? `  skipped-slices=${s.skippedSlices}` : '') +
      (s.unreadableSessions > 0 ? `  unreadable-sessions=${s.unreadableSessions}` : ''),
  );

  const actionable = plan.entries.filter((entry) => entry.action !== 'skip-complete');
  for (const entry of actionable.slice(0, sampleLimit)) {
    const run = entry.rebuilt;
    const usage = run.usage
      ? `usage=${run.usage.inputTokens ?? '?'}/${run.usage.outputTokens ?? '?'}` +
        (run.usage.costUsd !== undefined ? ` $${run.usage.costUsd.toFixed(4)}` : '')
      : 'usage=absent';
    lines.push(
      `  ${entry.action.padEnd(10)} ${run.runId.slice(0, 12)}  ${run.catId}  ${run.status}` +
        `  ${(run.durationMs / 1000).toFixed(1)}s  tools=${run.summary.count}` +
        `(${run.summary.errorCount} err)  ${usage}  basis=${run.statusBasis}`,
    );
    for (const diff of entry.mismatches.slice(0, 5)) {
      lines.push(`      ! ${diff.field}: online=${formatValue(diff.online)} rebuilt=${formatValue(diff.rebuilt)}`);
    }
    if (entry.mismatches.length > 5) {
      lines.push(`      ! ... ${entry.mismatches.length - 5} more field(s)`);
    }
  }
  if (actionable.length > sampleLimit) {
    lines.push(`  ... ${actionable.length - sampleLimit} more`);
  }

  return lines.join('\n');
}

function formatValue(value: unknown): string {
  if (value === undefined) return '<absent>';
  if (value === null) return 'null';
  if (typeof value === 'number') return String(Math.round(value * 1000) / 1000);
  return String(value);
}
