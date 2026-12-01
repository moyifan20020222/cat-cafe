/**
 * F302 A-2 — recover tool calls from a transcript.
 *
 * The run row knows *that* an invocation happened; the transcript knows *what
 * it did*. This module turns the second into the first, in one direction only:
 * it never writes to the transcript and never reinterprets a tool result, it
 * just pairs `tool_use` with `tool_result` and reduces each pair to numbers.
 *
 * Deliberate omissions:
 * - No result body. `resultChars` + `resultEventNo` is enough to find it again;
 *   copying the body would make this a second source of truth (LL-099) and turn
 *   the ledger into a place where secrets leak.
 * - No durations invented. A `tool_use` with no matching result reports
 *   `ms: null` and `status: 'pending'` — "we never saw it finish" is a fact, and
 *   guessing zero would make a hung tool look instant.
 * - No refusal invented. `declineReason` is copied from the host's structured
 *   `toolResultErrorCode`; text that merely looks like a denial stays `error`,
 *   because the ledger must not put words in a person's mouth.
 * - No progress body. A `tool_progress` event contributes its timestamp and a
 *   counter, never its content: a receipt needs to know *when* the call last
 *   spoke, not what it said, and copying the body would turn the ledger into a
 *   second place where tool output lives.
 *
 * Pairing is by `toolUseId` when the provider supplies one, otherwise FIFO
 * among unpaired uses of the same invocation. FIFO can mis-pair concurrent
 * identical tools; the timestamps stay approximately right while the identity
 * of the pair does not matter for counting or for wall-clock totals.
 */

import { createHash } from 'node:crypto';
import type { ToolDeclineReason } from '@cat-cafe/shared';

export type ExtractedToolStatus = 'ok' | 'error' | 'pending';

/**
 * The verdict the provider actually reported, before F302 flattened it.
 *
 * `none` is a distinct fact from `ok`: the provider said nothing, and F302
 * counts that as ok so a ledger does not cry wolf. F303's receipts need to keep
 * the difference — a receipt that records an assumption as an observation is
 * worse than no receipt.
 */
export type ToolOutcomeSignal = 'ok' | 'error' | 'unknown' | 'none';

export interface ToolEventLike {
  eventNo: number;
  t?: number;
  event?: Record<string, unknown>;
}

export interface ExtractedToolCall {
  /** 0-based execution order. Becomes `index` in `eval_run_tools`. */
  index: number;
  name: string;
  /** Provider-native id when one was reported; null when the pair was matched by order. */
  toolUseId: string | null;
  /** Wall-clock from `tool_use` to `tool_result`; null when never paired. */
  ms: number | null;
  status: ExtractedToolStatus;
  /** `true` only for `status === 'ok'`. */
  ok: boolean;
  /** sha256 prefix of the tool input — comparable without being reversible. */
  argsHash: string | null;
  /** Size of the tool result text, in characters. */
  resultChars: number | null;
  /** Transcript pointer to the `tool_use` event, for reading the input back. */
  intentEventNo: number;
  /**
   * Absolute time of the `tool_use`; null when the event carried none. Needed to
   * measure how long an open call has been open — `ms` is only for pairs, and
   * "still running" is exactly the case a budget has to judge.
   */
  intentAt: number | null;
  /** Transcript pointer to the result event, for reading the body back. */
  resultEventNo: number | null;
  /**
   * Progress events observed while the call was open. Producers throttle, so
   * this is a floor on activity, never a count of work performed.
   */
  progressCount: number;
  /**
   * Absolute time of the last progress event; null when none arrived. This is
   * the silence clock: `intentAt` says when the call started, this says when it
   * was last heard from.
   */
  lastProgressAt: number | null;
  /** Verdict as reported, or `none` when no outcome arrived / none was stated. */
  outcomeSignal: ToolOutcomeSignal;
  /**
   * Set only when the host grounded a refusal (`toolResultErrorCode`). The
   * provider still reports `status: 'error'` in that case — this field says the
   * error was "never authorized to run", which is a different thing.
   */
  declineReason: ToolDeclineReason | null;
}

interface PendingUse {
  name: string;
  toolUseId: string | null;
  /** Undefined when the event carried no timestamp — `0` is a legal timestamp. */
  at: number | undefined;
  eventNo: number;
  argsHash: string | null;
  paired: boolean;
  progressCount: number;
  /** Undefined until the first progress event with a timestamp arrives. */
  lastProgressAt: number | undefined;
}

/** Bound the work: a runaway session must not turn a terminal write into a scan of 100k events. */
const MAX_TOOL_EVENTS = 5000;

/**
 * Progress events are counted separately from tool events. A chatty producer
 * must not evict the tool calls a receipt is actually about, and a silent one
 * must not be able to grow this scan without bound either.
 */
const MAX_PROGRESS_EVENTS = 20_000;

export function extractToolCalls(events: readonly ToolEventLike[]): ExtractedToolCall[] {
  const pendingById = new Map<string, PendingUse>();
  const pendingFifo: PendingUse[] = [];
  const calls: ExtractedToolCall[] = [];
  let scanned = 0;
  let progressScanned = 0;

  for (const entry of events) {
    if (scanned >= MAX_TOOL_EVENTS) break;
    const evt = entry.event;
    if (!evt) continue;
    const type = evt.type;
    if (type !== 'tool_use' && type !== 'tool_result' && type !== 'tool_progress') continue;

    const at = pickNumber(entry.t) ?? pickNumber(evt.timestamp);

    if (type === 'tool_progress') {
      // A progress event is a liveness fact, not a tool call: it creates no
      // call and does not consume the tool-event budget.
      if (progressScanned < MAX_PROGRESS_EVENTS) {
        progressScanned++;
        recordProgress(pendingById, evt, at);
      }
      continue;
    }

    scanned++;

    if (type === 'tool_use') {
      const name = pickString(evt.toolName) ?? pickString(evt.name) ?? 'unknown';
      const useId = pickString(evt.toolUseId);
      const inputJson = stringifyInput(evt.toolInput ?? evt.input);
      const pending: PendingUse = {
        name,
        toolUseId: useId ?? null,
        at,
        eventNo: entry.eventNo,
        argsHash: inputJson === null ? null : shortHash(inputJson),
        paired: false,
        progressCount: 0,
        lastProgressAt: undefined,
      };
      // A repeated `tool_use` for the same id (provider re-emits in_progress)
      // must not create a second call — it is the same tool call being observed
      // again. Keep the first observation, which carries the true start time,
      // but count the re-emission as a heartbeat: it is the only progress
      // vocabulary some providers have, and its timestamp is real evidence.
      if (useId && pendingById.has(useId)) {
        const existing = pendingById.get(useId);
        if (existing && !existing.paired) markAlive(existing, at);
        continue;
      }
      if (useId) pendingById.set(useId, pending);
      pendingFifo.push(pending);
      continue;
    }

    // tool_result: pair it with the earliest matching open call.
    const useId = pickString(evt.toolUseId);
    let target: PendingUse | undefined;
    if (useId) {
      const byId = pendingById.get(useId);
      if (byId && !byId.paired) target = byId;
      if (byId) pendingById.delete(useId);
    }
    if (!target && !useId) {
      target = pendingFifo.find((candidate) => !candidate.paired);
    }
    if (!target) continue; // an orphan result is not a call we made
    target.paired = true;

    const outcomeSignal = normalizeOutcomeSignal(evt.toolResultStatus, evt.is_error);
    const status = statusFromSignal(outcomeSignal);
    const resultChars = measureContent(evt.content);
    calls.push({
      index: calls.length,
      name: target.name,
      toolUseId: target.toolUseId,
      ms: measureDuration(target.at, at),
      status,
      ok: status === 'ok',
      argsHash: target.argsHash,
      resultChars,
      intentEventNo: target.eventNo,
      intentAt: target.at ?? null,
      resultEventNo: entry.eventNo,
      progressCount: target.progressCount,
      lastProgressAt: target.lastProgressAt ?? null,
      outcomeSignal,
      declineReason: pickDeclineReason(evt.toolResultErrorCode),
    });
  }

  // Uses that never got a result are still calls — the interesting failure.
  for (const pending of pendingFifo) {
    if (pending.paired) continue;
    calls.push({
      index: calls.length,
      name: pending.name,
      toolUseId: pending.toolUseId,
      ms: null,
      status: 'pending',
      ok: false,
      argsHash: pending.argsHash,
      resultChars: null,
      intentEventNo: pending.eventNo,
      intentAt: pending.at ?? null,
      resultEventNo: null,
      progressCount: pending.progressCount,
      lastProgressAt: pending.lastProgressAt ?? null,
      outcomeSignal: 'none',
      declineReason: null,
    });
  }

  return calls.sort((a, b) => a.index - b.index);
}

/**
 * `null` means "cannot be measured", not "took no time". A clock that ran
 * backwards reports null rather than a negative duration that would quietly
 * corrupt every sum downstream.
 */
/**
 * Attribute one progress event to the call it names.
 *
 * Attribution requires a provider id. Guessing an owner for an unidentified
 * update would let one tool's heartbeat keep another tool's receipt alive,
 * which is worse than recording silence — the caller would act on a liveness
 * claim that belongs to a different call.
 */
function recordProgress(
  pendingById: Map<string, PendingUse>,
  evt: Record<string, unknown>,
  at: number | undefined,
): void {
  const id = pickString(evt.toolUseId);
  if (!id) return;
  const target = pendingById.get(id);
  if (!target || target.paired) return;
  markAlive(target, at);
}

/** Count one sign of life. Out-of-order delivery must not move the clock backwards. */
function markAlive(target: PendingUse, at: number | undefined): void {
  target.progressCount++;
  if (at !== undefined) target.lastProgressAt = Math.max(target.lastProgressAt ?? at, at);
}

function measureDuration(start: number | undefined, end: number | undefined): number | null {
  if (start === undefined || end === undefined) return null;
  if (end < start) return null;
  return end - start;
}

function pickNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Only an explicit provider failure counts as an error. `unknown` stays `ok`:
 * the repo already argues (F153 AC-J1) that inferring failure from result text
 * produces false positives, and a ledger that cries wolf gets ignored.
 *
 * This is the single place where the precedence lives. The receipt reuses it
 * rather than re-deriving a verdict from the raw fields, so the ledger and the
 * receipt can never disagree about what the provider said.
 */
function normalizeOutcomeSignal(raw: unknown, isError: unknown): ToolOutcomeSignal {
  if (raw === 'error' || isError === true) return 'error';
  if (raw === 'unknown') return 'unknown';
  if (raw === 'ok') return 'ok';
  return 'none';
}

function statusFromSignal(signal: ToolOutcomeSignal): ExtractedToolStatus {
  return signal === 'error' ? 'error' : 'ok';
}

/**
 * A refusal is copied, never derived. Only the host that owns the approval
 * surface can say a call was declined, and it says so with a structured code;
 * anything else — including text that reads like "user denied" — stays an
 * ordinary error. Guessing here would turn a tool's own error message into a
 * claim about what a person decided.
 */
function pickDeclineReason(raw: unknown): ToolDeclineReason | null {
  return raw === 'user_rejected' || raw === 'confirmation_unavailable' ? raw : null;
}

function measureContent(content: unknown): number | null {
  if (typeof content === 'string') return content.length;
  if (content === null || content === undefined) return null;
  try {
    return JSON.stringify(content).length;
  } catch {
    return null;
  }
}

function stringifyInput(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input);
  } catch {
    return null;
  }
}

/** 12 hex chars is plenty to tell two inputs apart and short enough to eyeball. */
function shortHash(input: string): string {
  return `sha256:${createHash('sha256').update(input).digest('hex').slice(0, 12)}`;
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export interface ToolCallSummary {
  count: number;
  errorCount: number;
  /** Sum of measured wall-clock. Unpaired calls contribute nothing — see `pendingCount`. */
  wallMs: number;
  pendingCount: number;
}

export function summarizeToolCalls(calls: readonly ExtractedToolCall[]): ToolCallSummary {
  let errorCount = 0;
  let pendingCount = 0;
  let wallMs = 0;
  for (const call of calls) {
    if (call.status === 'error') errorCount++;
    if (call.status === 'pending') pendingCount++;
    wallMs += call.ms ?? 0;
  }
  return { count: calls.length, errorCount, pendingCount, wallMs };
}
