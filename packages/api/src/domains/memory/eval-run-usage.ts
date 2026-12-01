/**
 * F302 — the single mapping from provider usage to a run row's `usage` column.
 *
 * There are two writers of `eval_runs.usage`: the online terminal write in
 * QueueProcessor, and the offline backfill that rebuilds rows from transcripts.
 * If they each carried their own copy of this mapping, AC-A3 ("rebuilt row is
 * field-identical to the online row") could never pass for a reason that has
 * nothing to do with the data — one side would silently learn about a new token
 * field and the other would not. Hence one function, two callers.
 *
 * Semantics preserved deliberately:
 * - One row = one cat execution, so this is a rename, not an aggregation.
 *   Summing across cats would write a request total onto the first row and 0
 *   onto the rest.
 * - A field nobody reported stays ABSENT rather than becoming 0. "The provider
 *   did not tell us" and "it cost nothing" are different facts.
 * - `contextFillTokens` is the last API turn's input size (the window the cat
 *   actually saw), never a cross-turn sum.
 */

import type { TokenUsage } from '../cats/services/types.js';
import type { EvalRunUsage } from './EvalRunStore.js';

export function toEvalRunUsage(usage: TokenUsage): EvalRunUsage {
  return {
    ...(usage.durationMs !== undefined ? { providerDurationMs: usage.durationMs } : {}),
    ...(usage.durationApiMs !== undefined ? { providerApiDurationMs: usage.durationApiMs } : {}),
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: usage.cacheCreationTokens } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    ...(usage.numTurns !== undefined ? { numTurns: usage.numTurns } : {}),
    ...(usage.lastTurnInputTokens !== undefined ? { contextFillTokens: usage.lastTurnInputTokens } : {}),
  };
}
