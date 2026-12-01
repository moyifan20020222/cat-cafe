/**
 * F303 — tool execution receipt.
 *
 * The tool face used to speak three words: `ok | error | unknown`. None of them
 * can express the state that actually changes what a caller should do next —
 * "the call was handed off and no outcome ever came back". Under the old
 * vocabulary that state had to be read as either a failure (re-run a side
 * effect that may already have landed) or a success (carry on with a missing
 * result).
 *
 * A receipt is the pair (intent, outcome) reduced to one state. It holds
 * pointers into the transcript and never the result body: it is an index, and
 * the transcript stays the single source of truth (LL-099).
 *
 * One state is deliberately absent:
 *
 * - `dispatched` — a transcript shows `tool_use` either before or after the
 *   process starts, and nothing records the handoff itself. Claiming to tell
 *   those apart would be invention.
 *
 * `declined` used to be on that list, on the grounds that a denial reached the
 * transcript as an ordinary error. That was wrong: the Codex transform grounds
 * an approval failure in host capability (`toolResultErrorCode`) and writes it
 * to the same transcript, so the reason survives. What was missing was an
 * index, not a producer — and a refused call that gets filed as `failed` is
 * exactly the mis-attribution this file exists to stop.
 */

/** Why a call was never authorized to run. Only a grounded host may emit these. */
export const TOOL_DECLINE_REASONS = [
  /** A person said no on an interactive surface. */
  'user_rejected',
  /** The host had no surface to ask at all — nobody decided anything. */
  'confirmation_unavailable',
] as const;

export type ToolDeclineReason = (typeof TOOL_DECLINE_REASONS)[number];

/** What is known about one tool call. Ordered from least to most conclusive. */
export const TOOL_EXECUTION_STATES = [
  /** An intent is on record, no outcome yet, and the invocation may still produce one. */
  'pending',
  /** An outcome arrived and said the call completed. */
  'succeeded',
  /** An outcome arrived and said the call did not complete. */
  'failed',
  /**
   * An outcome arrived saying the call was never authorized to run. The side
   * effect definitely did not land. `declineReason` says whether a person
   * declined or the host had no way to ask — the two want opposite handling.
   */
  'declined',
  /** An outcome arrived but carried no usable verdict. */
  'indeterminate',
  /** The invocation ended without an outcome. The side effect may have landed. */
  'orphaned',
] as const;

export type ToolExecutionState = (typeof TOOL_EXECUTION_STATES)[number];

/**
 * Where the verdict came from.
 *
 * `assumed` exists because the F302 extractor already counts "no reported
 * status" as ok (only an explicit failure counts as an error, to avoid crying
 * wolf). A receipt must not silently inherit that call, nor overturn it — so it
 * records the assumption as an assumption, where it can be counted.
 */
export const TOOL_RECEIPT_STATUS_SOURCES = ['reported', 'assumed', 'none'] as const;

export type ToolReceiptStatusSource = (typeof TOOL_RECEIPT_STATUS_SOURCES)[number];

/**
 * How a call compares against the time it is normally allowed to take.
 *
 * This is deliberately **not** a state. A call that is past its budget while
 * the invocation is still open has not failed and has not expired — it is a
 * call we are tired of waiting for, which is a fact about our patience, not
 * about the tool. Turning elapsed time into `expired` would manufacture the
 * same kind of verdict this file refuses everywhere else: a slow-but-healthy
 * tool would be filed as dead, and a retry would re-run a side effect that is
 * still in flight.
 *
 * What the budget *does* change is what the caller should do: `pending` plus
 * `exceeded` maps to `absent` (liveness unknown, probe before retrying) instead
 * of null (wait), which is the decision this axis exists to unlock.
 */
export interface ToolReceiptBudget {
  /** Limit derived from the cohort, already clamped by floor and ceiling. */
  limitMs: number;
  /**
   * Measured time. Paired calls use their real duration; open calls use
   * `intentAt -> observedAt`. Null when the intent carried no timestamp and the
   * call never returned — an unknown duration must not read as zero.
   */
  elapsedMs: number | null;
  /** True only when `elapsedMs` is known and above `limitMs`. */
  exceeded: boolean;
  /** Observations the limit was derived from (the call itself excluded). */
  samples: number;
  /** Quantile of the cohort that was scaled into the limit. */
  quantile: number;
  /** Multiplier applied to the quantile. */
  factor: number;
}

/**
 * What a tool is expected to say while it runs.
 *
 * This is a property of the *executing channel*, not of the tool's business
 * meaning: the same `Bash` call can be observable when it runs behind a channel
 * that forwards progress updates and silent when it runs in-process. A receipt
 * therefore records the expectation next to the observation, so that "we heard
 * nothing" is never quietly read as "it stopped".
 *
 * Only two kinds exist on purpose. A third `process` kind (sample the child
 * PID's CPU) would be the strongest signal of all, but nothing in the executor
 * chain exposes a per-call PID today — declaring it would make every call look
 * untested rather than unobservable.
 */
export const TOOL_LIVENESS_KINDS = [
  /** The channel emits progress updates for this call; silence is evidence. */
  'progress',
  /** No signal is promised. Silence carries no information and is never judged. */
  'none',
] as const;

export type ToolLivenessKind = (typeof TOOL_LIVENESS_KINDS)[number];

/**
 * How long a channel that *does* promise progress may stay quiet before the
 * silence itself is treated as evidence. Two minutes matches the CLI soft
 * warning that already exists, so operators do not have to learn a second
 * number for the same phenomenon.
 */
export const DEFAULT_STALL_SILENCE_MS = 120_000;

/**
 * The liveness axis: what we heard, and whether hearing nothing means anything.
 *
 * This is orthogonal to `ToolReceiptBudget` in the same way budget is
 * orthogonal to `state`. The budget asks "is this slower than its peers"; this
 * asks "is it still saying anything". Neither is a verdict, and neither is
 * allowed to overwrite the state on its own.
 */
export interface ToolReceiptLiveness {
  /**
   * Whether this channel was expected to report progress for this tool.
   *
   * Stored rather than re-derived because silence is unreadable without it:
   * an empty liveness block cannot distinguish "nobody ever promised anything"
   * from "promised, and said nothing". The expectation is an input here, never
   * a conclusion.
   */
  expectsProgress: boolean;
  /** True when at least one progress event was observed for this call. */
  observed: boolean;
  /** Progress events observed. Producers throttle, so this is a floor, not a count of work. */
  progressCount: number;
  /** Absolute time of the last progress event; null when none arrived. */
  lastProgressAt: number | null;
  /**
   * Time since the last sign of life, measured from `lastProgressAt`. null when
   * nothing was ever heard — silence presupposes that something spoke, so a
   * call with no signal has no silence to be measured against, only an age.
   *
   * The far end of the window is the scan clock for a `pending` call and the
   * invocation's end for an `orphaned` one — "how long did it stay quiet before
   * the run ended" is a fact; "how long ago did the run end" is not.
   */
  silenceMs: number | null;
  /**
   * Time since the call started, regardless of whether it ever spoke. This is
   * where a call that never reported anything is visible: "alive for four
   * minutes, said nothing" is a different observation from "quiet for four
   * minutes", and only the first one is true here. null when settled or when no
   * start time was recorded.
   */
  sinceStartMs: number | null;
  /**
   * Whether silence is allowed to mean anything yet. True when this call spoke,
   * or when the same tool has spoken in the cohort before. A tool that has never
   * been seen to report progress cannot be "late" in reporting it — the first
   * silence only teaches us whether it speaks at all.
   */
  trusted: boolean;
  /**
   * True only when the channel promised progress, the tool is trusted to speak,
   * the measured silence is past the threshold, and the call is still open. A
   * tool with no promised signal can never be stalled: it has no clock to be
   * late against.
   */
  stalled: boolean;
}

/**
 * One tool call, as a receipt rather than as a transcript excerpt.
 *
 * `intentEventNo` is mandatory and `outcomeEventNo` is nullable on purpose:
 * every receipt can be traced back to the call it describes, and a receipt with
 * no outcome says so by pointing at nothing rather than by omitting the field.
 */
export interface ToolReceipt {
  /** 0-based execution order within the invocation. */
  index: number;
  toolName: string;
  /** Provider-native id when one was reported; null when the pair was matched by order. */
  toolUseId: string | null;
  state: ToolExecutionState;
  statusSource: ToolReceiptStatusSource;
  /**
   * Present only when `state === 'declined'`. A receipt that collapsed "a
   * person said no" and "nobody could be asked" into one word would repeat at
   * the receipt layer the flattening this file exists to undo.
   */
  declineReason: ToolDeclineReason | null;
  /** Transcript pointer to the `tool_use` event. */
  intentEventNo: number;
  /** Transcript pointer to the `tool_result` event; null when none arrived. */
  outcomeEventNo: number | null;
  /** Absolute time of the `tool_use`; null when the event carried no timestamp. */
  intentAt: number | null;
  /** Wall-clock from intent to outcome; null when it cannot be measured. */
  ms: number | null;
  /**
   * Timeliness against a per-tool budget, when a cohort large enough to justify
   * one exists. Null means "no basis", never "on time".
   */
  budget: ToolReceiptBudget | null;
  /**
   * What was heard while the call was open. Always present: "no progress events"
   * is itself a fact, and carrying the expectation next to it keeps that fact
   * from being read as a verdict.
   */
  liveness: ToolReceiptLiveness;
  /** Size of the result text, never the text. Null when there was no outcome. */
  resultChars: number | null;
  /** Hash of the tool input; comparable without being reversible. */
  argsHash: string | null;
}

/** True when the call has produced everything it is going to produce. */
export function isSettledToolState(state: ToolExecutionState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'declined' || state === 'indeterminate';
}

/**
 * True when the call has no verdict yet.
 *
 * `pending` and `orphaned` are separated because they authorise opposite
 * actions: wait, versus probe before touching anything again.
 */
export function isUnresolvedToolState(state: ToolExecutionState): boolean {
  return state === 'pending' || state === 'orphaned';
}

export interface ToolReceiptSummary {
  total: number;
  settled: number;
  unresolved: number;
  failed: number;
  /** Calls that never ran because authorization was absent. Not tool failures. */
  declined: number;
  indeterminate: number;
  /** Calls counted as ok without the provider saying so. */
  assumed: number;
  /** Calls past their per-tool budget, in any state. */
  overBudget: number;
  /** Calls whose channel promised progress and then went quiet past the threshold. */
  stalled: number;
  /**
   * Calls that were expected to speak, are still open, and have never said a
   * word — neither this call nor this tool before. Kept apart from `stalled`
   * because the certificate is missing, not the signal: these calls cannot be
   * judged yet, and counting them as failures would manufacture evidence.
   */
  unsignalled: number;
}

export function summarizeToolReceipts(receipts: readonly ToolReceipt[]): ToolReceiptSummary {
  const summary: ToolReceiptSummary = {
    total: receipts.length,
    settled: 0,
    unresolved: 0,
    failed: 0,
    declined: 0,
    indeterminate: 0,
    assumed: 0,
    overBudget: 0,
    stalled: 0,
    unsignalled: 0,
  };
  for (const receipt of receipts) tallyReceipt(receipt, summary);
  return summary;
}

function tallyReceipt(receipt: ToolReceipt, summary: ToolReceiptSummary): void {
  if (isSettledToolState(receipt.state)) summary.settled++;
  if (isUnresolvedToolState(receipt.state)) summary.unresolved++;
  if (receipt.state === 'failed') summary.failed++;
  if (receipt.state === 'declined') summary.declined++;
  if (receipt.state === 'indeterminate') summary.indeterminate++;
  if (receipt.statusSource === 'assumed') summary.assumed++;
  if (receipt.budget?.exceeded) summary.overBudget++;
  if (receipt.liveness.stalled) summary.stalled++;
  // A call can only be untrusted while unresolved: a settled call already
  // answered for itself, and `trusted` is true the moment anything is heard.
  if (receipt.liveness.expectsProgress && isUnresolvedToolState(receipt.state) && !receipt.liveness.trusted) {
    summary.unsignalled++;
  }
}
