/**
 * F303 — turn paired tool calls into receipts.
 *
 * This is a projection, not a journal: it reads the same `ExtractedToolCall[]`
 * the run ledger already derives from the transcript and adds no storage of its
 * own. A receipt can therefore never disagree with the transcript, and there is
 * no second place to repair when the two drift.
 *
 * The one thing the transcript cannot answer on its own is whether an
 * unresolved call is still expected to resolve. That is why the caller must
 * state `invocationClosed`: a live transcript may still write the outcome, and
 * calling that "orphaned" would manufacture a failure out of work in progress —
 * the same mistake F302 already refuses to make when it skips unsealed sessions.
 *
 * A grounded refusal (`declineReason`) becomes `declined` rather than `failed`.
 * The provider has only the word "error" for it, but the call never ran, so
 * calling it a failure both mis-attributes the cause and authorises a retry
 * that a person already said no to.
 */

import type {
  ToolExecutionState,
  ToolReceipt,
  ToolReceiptBudget,
  ToolReceiptLiveness,
  ToolReceiptStatusSource,
} from '@cat-cafe/shared';
import { DEFAULT_STALL_SILENCE_MS } from '@cat-cafe/shared';
import type { ExtractedToolCall, ToolOutcomeSignal } from './eval-tool-extract.js';
import {
  DEFAULT_TOOL_BUDGET_POLICY,
  type ToolBudgetPolicy,
  type ToolLatencyBaseline,
  toolBudgetForCall,
} from './tool-latency-budget.js';

export interface ToolReceiptContext {
  /**
   * `false` while the invocation may still produce an outcome (live
   * transcript). Sealed, crashed and killed invocations are all closed — the
   * process that would have written the result is gone either way.
   */
  invocationClosed: boolean;
}

export function deriveToolReceipts(calls: readonly ExtractedToolCall[], context: ToolReceiptContext): ToolReceipt[] {
  return calls.map((call) => {
    const { state, statusSource } = classify(call, context.invocationClosed);
    return {
      index: call.index,
      toolName: call.name,
      toolUseId: call.toolUseId,
      state,
      statusSource,
      // Bound to the state rather than copied blindly: the field's contract is
      // "present only when declined", and this is the only place that can make
      // it true by construction.
      declineReason: state === 'declined' ? call.declineReason : null,
      intentEventNo: call.intentEventNo,
      intentAt: call.intentAt,
      outcomeEventNo: call.resultEventNo,
      ms: call.ms,
      budget: null,
      // Facts only. `silenceMs` / `stalled` need a clock and an expectation,
      // which are properties of the scan rather than of the call — they arrive
      // through `annotateToolLiveness` so that deriving a receipt stays pure.
      liveness: {
        // Derivation records facts only; the expectation is filled in by
        // `annotateToolLiveness`, which is the single place that judges.
        expectsProgress: false,
        observed: call.progressCount > 0,
        progressCount: call.progressCount,
        lastProgressAt: call.lastProgressAt,
        silenceMs: null,
        sinceStartMs: null,
        trusted: false,
        stalled: false,
      } satisfies ToolReceiptLiveness,
      resultChars: call.resultChars,
      argsHash: call.argsHash,
    };
  });
}

export interface ToolBudgetContext {
  baseline: ToolLatencyBaseline;
  policy?: ToolBudgetPolicy;
  /** Clock for open calls. Injectable so tests do not depend on wall time. */
  observedAt?: number;
}

/**
 * Attach a timeliness verdict to each receipt.
 *
 * Kept separate from `deriveToolReceipts` because it needs a cohort, and a
 * cohort is a property of the window rather than of the invocation. Deriving a
 * receipt must not depend on how many other runs happened to be scanned.
 *
 * Only open calls get an elapsed time computed here. `orphaned` deliberately
 * does not: the invocation ended at an unknown moment, so `observedAt - intentAt`
 * would report how long ago it started, not how long it ran.
 */
export function annotateToolBudgets(receipts: readonly ToolReceipt[], context: ToolBudgetContext): ToolReceipt[] {
  const policy = context.policy ?? DEFAULT_TOOL_BUDGET_POLICY;
  const observedAt = context.observedAt ?? Date.now();
  return receipts.map((receipt) => {
    const budget = toolBudgetForCall(receipt.toolName, receipt.ms, context.baseline, policy);
    if (!budget) return receipt;
    const elapsedMs = elapsedFor(receipt, observedAt);
    return {
      ...receipt,
      budget: {
        limitMs: budget.limitMs,
        elapsedMs,
        exceeded: elapsedMs !== null && elapsedMs > budget.limitMs,
        samples: budget.samples,
        quantile: budget.quantile,
        factor: budget.factor,
      } satisfies ToolReceiptBudget,
    };
  });
}

function elapsedFor(receipt: ToolReceipt, observedAt: number): number | null {
  if (receipt.ms !== null) return receipt.ms;
  if (receipt.state !== 'pending' || receipt.intentAt === null) return null;
  // A clock that ran backwards reports nothing rather than a negative span,
  // matching the extractor's rule for paired calls.
  return Math.max(0, observedAt - receipt.intentAt);
}

export interface ToolLivenessContext {
  /**
   * Which calls are expected to report progress. A predicate rather than a set
   * of names, because the expectation belongs to the executing channel: a scan
   * that covers a single channel answers `true`, and a scan that mixes channels
   * answers per tool. Defaulting to `false` is deliberate — a receipt must not
   * call a tool stalled on a promise nobody made.
   */
  expectsProgress?: boolean | ((toolName: string) => boolean);
  /**
   * Whether this tool has ever spoken in the cohort being scanned. This is the
   * certificate that makes silence meaningful: a tool nobody has ever heard
   * report progress cannot be late in reporting it, so its first quiet call is
   * an unjudgeable observation rather than a suspicion.
   *
   * Absent means "no cohort was consulted", which only lets a call vouch for
   * itself — it can still be judged if it spoke before going quiet.
   */
  isTrusted?: (toolName: string) => boolean;
  /** Silence past this counts as stalled. */
  silenceMs?: number;
  /** Clock for open calls. Injectable so tests do not depend on wall time. */
  observedAt?: number;
  /**
   * When the invocation closed, when it is known.
   *
   * This is the only honest far end for an `orphaned` call: it answers "how
   * long was the tool quiet before the run ended" instead of "how long ago did
   * the run end". Without it, an orphaned call has no silence window and is
   * never judged — which is why sealed transcripts need it passed in.
   */
  endedAt?: number;
}

/**
 * Turn liveness observations into one judgement: has this call gone quiet for
 * longer than its channel promised?
 *
 * Four inputs are required for `stalled`, and each removes a way to be wrong:
 *
 * - `expectsProgress` — without it, silence is the tool's normal condition.
 * - `trusted` — the tool has spoken at some point, here or in the cohort. A
 *   tool that has never been heard has no baseline to be late against, and
 *   calling its first silence a stall would punish the channel for a promise
 *   only we believed in.
 * - an unresolved state with a usable far end — a settled call already has an
 *   answer, and an `orphaned` one only has a window when `endedAt` is known.
 * - a clock — the silence itself when the call spoke, otherwise its age. A
 *   trusted tool that has said nothing for four minutes is suspicious *because*
 *   it usually speaks, which is exactly what `sinceStartMs` measures.
 */
export function annotateToolLiveness(receipts: readonly ToolReceipt[], context: ToolLivenessContext): ToolReceipt[] {
  const judge: LivenessJudge = {
    observedAt: context.observedAt ?? Date.now(),
    endedAt: context.endedAt,
    threshold: context.silenceMs ?? DEFAULT_STALL_SILENCE_MS,
    promisedFor: asPredicate(context.expectsProgress ?? false),
    trustedBefore: context.isTrusted ?? (() => false),
  };
  return receipts.map((receipt) => judgeLiveness(receipt, judge));
}

interface LivenessJudge {
  observedAt: number;
  endedAt: number | undefined;
  threshold: number;
  promisedFor: (toolName: string) => boolean;
  trustedBefore: (toolName: string) => boolean;
}

/** Normalise the "all or per-tool" forms once per scan, not once per receipt. */
function asPredicate(value: boolean | ((toolName: string) => boolean)): (toolName: string) => boolean {
  return typeof value === 'function' ? value : () => value;
}

function judgeLiveness(receipt: ToolReceipt, judge: LivenessJudge): ToolReceipt {
  const window = quietWindow(receipt, judge.observedAt, judge.endedAt);
  const spoke = receipt.liveness.progressCount > 0;
  const trusted = spoke || judge.trustedBefore(receipt.toolName);
  // A call that spoke is judged by its silence; one that never did is judged by
  // its age. Mixing them would let a chatty tool look quiet for five minutes.
  const quietMs = spoke ? window.silenceMs : window.sinceStartMs;
  const promised = judge.promisedFor(receipt.toolName);
  const stalled = promised && trusted && quietMs !== null && quietMs > judge.threshold;
  return {
    ...receipt,
    liveness: {
      ...receipt.liveness,
      expectsProgress: promised,
      silenceMs: window.silenceMs,
      sinceStartMs: window.sinceStartMs,
      trusted,
      stalled,
    } satisfies ToolReceiptLiveness,
  };
}

interface QuietWindow {
  silenceMs: number | null;
  sinceStartMs: number | null;
}

/**
 * Both clocks for one call, or two nulls when there is no honest far end.
 *
 * `silenceMs` is null when nothing was ever heard: silence presupposes a voice,
 * and reporting the call's age under that name would quietly turn "never spoke"
 * into "has been quiet for a while" — the exact conflation this axis exists to
 * avoid.
 */
function quietWindow(receipt: ToolReceipt, observedAt: number, endedAt: number | undefined): QuietWindow {
  const farEnd = farEndFor(receipt, observedAt, endedAt);
  if (farEnd === null) return { silenceMs: null, sinceStartMs: null };
  return {
    silenceMs: receipt.liveness.lastProgressAt === null ? null : Math.max(0, farEnd - receipt.liveness.lastProgressAt),
    sinceStartMs: receipt.intentAt === null ? null : Math.max(0, farEnd - receipt.intentAt),
  };
}

/**
 * `pending` is measured to the scan clock, `orphaned` to the invocation's own
 * end. Anything else already has an answer. Note this differs from `elapsedFor`:
 * a budget wants how long the call ran, liveness wants how long it stayed quiet,
 * and only the second question survives an unknown end.
 */
function farEndFor(receipt: ToolReceipt, observedAt: number, endedAt: number | undefined): number | null {
  const farEnd = receipt.state === 'pending' ? observedAt : receipt.state === 'orphaned' ? endedAt : undefined;
  if (farEnd === undefined || !Number.isFinite(farEnd)) return null;
  return farEnd;
}

/**
 * An unpaired call is `pending` or `orphaned`, never a failure — the outcome
 * may exist and be in flight, or it may never have been written at all.
 */
function classify(
  call: ExtractedToolCall,
  invocationClosed: boolean,
): { state: ToolExecutionState; statusSource: ToolReceiptStatusSource } {
  // No result event at all: the outcome never arrived, so the signal is silence
  // rather than a verdict.
  if (call.resultEventNo === null) {
    return { state: invocationClosed ? 'orphaned' : 'pending', statusSource: 'none' };
  }
  // A grounded refusal outranks the reported verdict. The provider files a
  // declined call as `error` because it has no better word; the host code says
  // the call never ran at all, which is the fact the caller needs.
  if (call.declineReason !== null) {
    return { state: 'declined', statusSource: 'reported' };
  }
  return classifySignal(call.outcomeSignal);
}

function classifySignal(signal: ToolOutcomeSignal): {
  state: ToolExecutionState;
  statusSource: ToolReceiptStatusSource;
} {
  switch (signal) {
    case 'error':
      return { state: 'failed', statusSource: 'reported' };
    case 'ok':
      return { state: 'succeeded', statusSource: 'reported' };
    case 'unknown':
      // The provider answered, but only to say it does not know. Folding this
      // into either side is what the receipt exists to prevent.
      return { state: 'indeterminate', statusSource: 'reported' };
    case 'none':
      // An outcome arrived with no verdict attached. F302 counts that as ok so
      // the ledger does not cry wolf; the receipt keeps the assumption visible.
      return { state: 'succeeded', statusSource: 'assumed' };
  }
}
