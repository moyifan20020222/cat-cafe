/**
 * F302: closing a run is the same job whether the turn came off the queue or
 * off a direct route, so it lives here instead of inside QueueProcessor.
 *
 * Both entry points know the *request-level* invocation id, while rows are
 * keyed by a per-cat id — `parentInvocationId` is the only bridge between the
 * two id spaces. Every function below tolerates a missing store/reader: the
 * ledger is observability, and observability must never decide turn semantics.
 */

import type { IEvalRunStore } from '../../../../memory/EvalRunStore.js';
import { toEvalRunUsage } from '../../../../memory/eval-run-usage.js';
import { extractToolCalls, summarizeToolCalls } from '../../../../memory/eval-tool-extract.js';
import type { TokenUsage } from '../../types.js';

export type EvalRunTerminalStatus = 'succeeded' | 'failed' | 'canceled' | 'canceled_by_user';

/** Structural subset of QueueProcessorDeps — keeps this module cycle-free. */
export interface EvalRunObserverDeps {
  evalRunStore?: IEvalRunStore;
  transcriptReader?: {
    readInvocationEvents(
      sessionId: string,
      threadId: string,
      catId: string,
      invocationId: string,
    ): Promise<Array<{ eventNo: number; event: unknown; t?: number }> | null>;
  };
  log: { warn(obj: unknown, msg?: string): void };
}

export interface CloseEvalRunPatch {
  status: EvalRunTerminalStatus;
  usageByCat?: ReadonlyMap<string, TokenUsage>;
  terminalReason?: string | null;
}

/**
 * Close every run opened by this request.
 *
 * Per-cat usage is written first so each row carries its own cost, then a
 * parent-wide sweep closes any row that never reported one (a cat that failed
 * before its first `done`). Fail-open: a broken store logs and moves on.
 */
export function closeEvalRuns(
  deps: EvalRunObserverDeps,
  parentInvocationId: string | undefined,
  patch: CloseEvalRunPatch,
): void {
  const store = deps.evalRunStore;
  if (!store || !parentInvocationId) return;
  try {
    const endedAt = Date.now();
    const terminalReason = patch.terminalReason !== undefined ? { terminalReason: patch.terminalReason } : {};
    if (patch.usageByCat) {
      for (const [catId, usage] of patch.usageByCat) {
        store.finalizeRunsByParent({
          parentInvocationId,
          catId,
          status: patch.status,
          endedAt,
          ...terminalReason,
          usage: toEvalRunUsage(usage),
        });
      }
    }
    store.finalizeRunsByParent({
      parentInvocationId,
      status: patch.status,
      endedAt,
      ...terminalReason,
    });
  } catch (err) {
    deps.log.warn({ parentInvocationId, err }, '[F302] eval run close failed');
  }
  // Backfill runs after the status write, so a slow transcript scan can never
  // delay or corrupt the terminal transition. Not awaited on purpose: the turn
  // is already over, and a ledger scan must not add latency to the response
  // path. `backfillEvalRunTools` never rejects.
  void backfillEvalRunTools(deps, parentInvocationId);
}

/**
 * F302 A-2: recover the tool layer from the transcript.
 *
 * The run row only knows the invocation; the transcript only knows the
 * invocation's events. The join key is `runId === transcript.invocationId`, and
 * the row carries the `sessionId` needed to find the file — which is exactly why
 * that column is written by a second patch once the session resolves.
 *
 * Every failure here is silent-by-design at the turn level (fail-open), but
 * never silent in the ledger: a row whose transcript could not be read keeps
 * `toolCallCount = 0` *and* no `derivedFrom.transcript`, so "zero tools" and
 * "we never looked" stay distinguishable.
 */
export async function backfillEvalRunTools(deps: EvalRunObserverDeps, parentInvocationId: string): Promise<void> {
  const store = deps.evalRunStore;
  const reader = deps.transcriptReader;
  if (!store || !reader) return;

  let runs: ReturnType<IEvalRunStore['getRunsByParent']>;
  try {
    runs = store.getRunsByParent(parentInvocationId);
  } catch (err) {
    deps.log.warn({ parentInvocationId, err }, '[F302] eval run lookup for tool backfill failed');
    return;
  }

  for (const run of runs) {
    if (!run.sessionId) continue;
    try {
      const events = await reader.readInvocationEvents(run.sessionId, run.threadId, run.catId, run.runId);
      if (!events || events.length === 0) continue;
      const calls = extractToolCalls(events as Parameters<typeof extractToolCalls>[0]);
      if (calls.length > 0) {
        store.recordTools(run.runId, calls);
      }
      const summary = summarizeToolCalls(calls);
      const first = events[0];
      const last = events[events.length - 1];
      store.finalizeRun({
        runId: run.runId,
        toolCallCount: summary.count,
        toolErrorCount: summary.errorCount,
        toolWallMs: summary.wallMs,
        derivedFrom: {
          transcript: {
            sessionId: run.sessionId,
            ...(first ? { fromEventNo: first.eventNo } : {}),
            ...(last ? { toEventNo: last.eventNo } : {}),
          },
        },
      });
      if (summary.pendingCount > 0) {
        // A call that never returned is usually a killed provider or a hung
        // tool. Worth a log line: the ledger records the count, but nobody
        // reads the ledger during an incident.
        deps.log.warn(
          { runId: run.runId, catId: run.catId, pendingCount: summary.pendingCount },
          '[F302] tool calls ended without a result',
        );
      }
    } catch (err) {
      deps.log.warn({ runId: run.runId, catId: run.catId, err }, '[F302] tool backfill failed');
    }
  }
}
