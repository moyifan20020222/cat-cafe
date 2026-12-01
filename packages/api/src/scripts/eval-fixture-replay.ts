/**
 * F302 Phase D (subset) — replay an archived fixture into a scorable run.
 *
 * Why this exists: `eval-score` reads the ledger, and CI has no ledger. A fresh
 * checkout has no `event-memory.sqlite`, no `data/transcripts`, and no history —
 * so every case would score `MISS` and the gate would be meaningless noise.
 *
 * The fixture is the way out. `eval-case:freeze` archives the raw transcript of
 * the invocation a case was frozen from, next to the case. That transcript is
 * self-sufficient: `groupInvocationEvents` + `rebuildRun` reconstruct the same
 * row the backfill would have written, without a database, a network, or a
 * provider.
 *
 * Two properties this buys:
 *
 * 1. **Determinism.** Same fixture in, same verdict out, on any machine. A CI
 *    gate has to be reproducible or it becomes a coin flip people re-run.
 * 2. **It guards the eval plane, not the agent.** The replay runs through
 *    `extractToolCalls` and `scoreCase`, so a change to the *scoring or
 *    extraction logic* shows up here as a changed verdict. A change to agent
 *    behaviour does not — that needs a real execution (Phase D).
 *
 * The module is pure: text in, run out. No fs, no sqlite.
 */

import { type EvalRunRecord, type EvalRunToolRecord, TOOL_SEQ_BASE } from '../domains/memory/EvalRunStore.js';
import type { ScorableRun } from '../domains/memory/eval-scorers.js';
import {
  groupInvocationEvents,
  type RebuiltRun,
  rebuildRun,
  type TranscriptEventLike,
} from './eval-run-backfill/core.js';

export interface FixtureStats {
  lines: number;
  events: number;
  malformed: number;
}

export type ReplayProblemKind = 'empty-fixture' | 'malformed-lines' | 'no-events-for-run' | 'unrebuildable';

export interface ReplayProblem {
  kind: ReplayProblemKind;
  detail: string;
}

export interface ReplayResult {
  runId: string;
  scorable: ScorableRun | null;
  problems: ReplayProblem[];
  stats: FixtureStats;
  /** Invocation ids the fixture actually contains, first-seen order. */
  seenRunIds: string[];
}

/**
 * One archived fixture, decoded. Malformed lines are counted, never skipped
 * silently: a fixture that lost half its lines would still yield *a* run, and
 * scoring a partial transcript is how a case starts passing for the wrong
 * reason.
 */
export interface ParsedFixture {
  events: TranscriptEventLike[];
  stats: FixtureStats;
  seenRunIds: string[];
}

export function parseFixtureLines(text: string): ParsedFixture {
  const events: TranscriptEventLike[] = [];
  const seen: string[] = [];
  let lines = 0;
  let malformed = 0;

  for (const raw of text.split('\n')) {
    if (raw.trim().length === 0) continue;
    lines++;
    let parsed: TranscriptEventLike;
    try {
      parsed = JSON.parse(raw) as TranscriptEventLike;
    } catch {
      malformed++;
      continue;
    }
    if (typeof parsed?.eventNo !== 'number' || parsed.eventNo < 0) {
      malformed++;
      continue;
    }
    if (typeof parsed.invocationId === 'string' && !seen.includes(parsed.invocationId)) {
      seen.push(parsed.invocationId);
    }
    events.push(parsed);
  }

  return { events, stats: { lines, events: events.length, malformed }, seenRunIds: seen };
}

/**
 * Rebuild `runId` from an archived fixture.
 *
 * `problems` is non-empty whenever the fixture cannot honestly prove anything;
 * the caller must treat that as red rather than falling back to "no run found",
 * because "we deleted the evidence" and "this run never happened" are different
 * facts and only one of them is our fault.
 */
export function replayFixture(text: string, runId: string): ReplayResult {
  const parsed = parseFixtureLines(text);
  const problems: ReplayProblem[] = [];

  if (parsed.stats.lines === 0) {
    problems.push({ kind: 'empty-fixture', detail: 'the fixture file contains no events' });
  }
  if (parsed.stats.malformed > 0) {
    problems.push({
      kind: 'malformed-lines',
      detail: `${parsed.stats.malformed} of ${parsed.stats.lines} line(s) are not decodable transcript events`,
    });
  }

  const rebuilt = rebuiltFor(parsed.events, runId);
  if (!rebuilt) {
    if (!problems.some((entry) => entry.kind === 'empty-fixture')) {
      problems.push({
        kind: 'no-events-for-run',
        detail:
          parsed.seenRunIds.length === 0
            ? `the fixture has no events for ${runId}`
            : `the fixture has no events for ${runId}; it contains ${parsed.seenRunIds.slice(0, 3).join(', ')}`,
      });
    }
    return { runId, scorable: null, problems, stats: parsed.stats, seenRunIds: parsed.seenRunIds };
  }

  if (!rebuilt.ok) {
    problems.push(rebuilt.problem);
    return { runId, scorable: null, problems, stats: parsed.stats, seenRunIds: parsed.seenRunIds };
  }

  const run = rebuilt.run;

  return {
    runId,
    scorable: {
      run: toRecord(run),
      tools: toToolRecords(run),
      // The fixture *is* the scan. `false` here would turn every tool assertion
      // into UNKNOWN and quietly make the gate prove nothing.
      toolsScanned: true,
    },
    problems,
    stats: parsed.stats,
    seenRunIds: parsed.seenRunIds,
  };
}

type RebuiltLookup = { ok: true; run: RebuiltRun } | { ok: false; problem: ReplayProblem };

/**
 * Find the slice for `runId` and rebuild it.
 *
 * A slice that exists but cannot be rebuilt means the fixture was hand-edited
 * or captured without the routing envelope — a different failure from "this run
 * is not in here", and one that a scanner-only fallback would have hidden.
 */
function rebuiltFor(events: readonly TranscriptEventLike[], runId: string): RebuiltLookup | null {
  if (events.length === 0) return null;
  const slice = groupInvocationEvents(events).find((entry) => entry.runId === runId);
  if (!slice) return null;

  const rebuilt = rebuildRun(slice);
  if (rebuilt) return { ok: true, run: rebuilt };

  const missing = [
    slice.threadId.length === 0 ? 'threadId' : '',
    slice.catId.length === 0 ? 'catId' : '',
    slice.sessionId.length === 0 ? 'sessionId' : '',
  ].filter((entry) => entry.length > 0);

  return {
    ok: false,
    problem: {
      kind: 'unrebuildable',
      detail:
        missing.length > 0
          ? `cannot rebuild ${runId}: the fixture has no ${missing.join(', ')}`
          : `cannot rebuild ${runId}: the events carry no usable timestamp`,
    },
  };
}

/**
 * Project the rebuilt run into the ledger row shape the scorers expect.
 *
 * Fields the transcript cannot prove stay `null` on purpose (`provider`,
 * `model`, `promptFingerprint`, `apiDurationMs`, ...). Filling them in with
 * guesses would let a report claim more than the evidence supports — and the
 * gate's whole job is to not do that.
 */
function toRecord(run: RebuiltRun): EvalRunRecord {
  return {
    runId: run.runId,
    parentInvocationId: null,
    threadId: run.threadId,
    sessionId: run.sessionId,
    catId: run.catId,
    provider: null,
    model: null,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    apiDurationMs: null,
    firstTokenMs: null,
    status: run.status,
    terminalReason: run.terminalReason,
    usage: run.usage,
    toolCallCount: run.summary.count,
    toolErrorCount: run.summary.errorCount,
    toolWallMs: run.summary.wallMs,
    contextManifestId: null,
    contextSignals: null,
    outcomeRef: null,
    promptFingerprint: null,
    variantId: null,
    derivedFrom: {
      transcript: {
        sessionId: run.sessionId,
        fromEventNo: run.eventRange.fromEventNo,
        toEventNo: run.eventRange.toEventNo,
        statusBasis: run.statusBasis,
      },
    },
    builtAt: 0,
  };
}

function toToolRecords(run: RebuiltRun): EvalRunToolRecord[] {
  return run.tools.map((tool) => ({
    runId: run.runId,
    seq: TOOL_SEQ_BASE.execution + tool.index,
    phase: 'execution',
    index: tool.index,
    name: tool.name,
    ms: tool.ms,
    ok: tool.ok,
    exitCode: null,
    argsHash: tool.argsHash,
    resultChars: tool.resultChars,
    resultEventNo: tool.resultEventNo,
    hits: null,
  }));
}
