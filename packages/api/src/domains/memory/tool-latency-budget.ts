/**
 * F303 — per-tool latency budgets.
 *
 * A single global timeout is wrong in both directions: 30s is generous for
 * `Read` and punitive for a test suite. So the limit is derived per tool from
 * observed durations in the same window, which is the only source that knows
 * how long *this* tool usually takes here.
 *
 * The derivation is deliberately conservative, because a budget is a policy and
 * not an observation:
 *
 * - A high quantile, not the mean: one runaway call must not stretch the limit
 *   for every future call.
 * - The call under judgement is excluded from its own cohort. Otherwise the
 *   hung call raises the quantile that is supposed to catch it — with ten
 *   samples the p90 is the second-largest value, so a single hang would hide
 *   behind itself.
 * - A floor, so a 3ms tool does not get a 12ms budget that every GC pause
 *   exceeds.
 * - A ceiling, so a pathological cohort cannot produce a limit that never fires.
 * - A minimum sample count: below it there is no cohort, only noise, and the
 *   honest answer is "no budget" rather than a number with a decimal point.
 *
 * What a budget proves: this call took longer than its peers. What it does not
 * prove: that the call failed, or that it will never return. That distinction
 * lives in the receipt — `exceeded` is an axis, never a state.
 */

/** tool name -> measured durations, ascending. */
export type ToolLatencyBaseline = ReadonlyMap<string, readonly number[]>;

export interface ToolBudgetPolicy {
  /** Cohort quantile that becomes the basis of the limit. */
  quantile: number;
  /** Multiplier applied to that quantile. */
  factor: number;
  /** Floor so fast tools are not judged by sub-millisecond jitter. */
  floorMs: number;
  /** Ceiling so a pathological cohort cannot disable the check. */
  ceilingMs: number;
  /** Below this, there is no cohort worth speaking for. */
  minSamples: number;
}

export const DEFAULT_TOOL_BUDGET_POLICY: ToolBudgetPolicy = {
  quantile: 0.9,
  // p90 x 4 leaves room for the long tail that p90 by definition ignores,
  // while still catching an order-of-magnitude hang.
  factor: 4,
  floorMs: 500,
  ceilingMs: 3_600_000,
  minSamples: 10,
};

export interface ToolBudget {
  limitMs: number;
  /** Observations behind the limit; the call under judgement is not one of them. */
  samples: number;
  quantile: number;
  factor: number;
}

/** Bucket durations by tool name. Unmeasured calls (`ms: null`) contribute nothing. */
export function buildToolLatencyBaseline(
  durations: Iterable<{ name: string; ms: number | null }>,
): Map<string, number[]> {
  const buckets = new Map<string, number[]>();
  for (const { name, ms } of durations) {
    if (ms === null || !Number.isFinite(ms) || ms < 0) continue;
    const bucket = buckets.get(name);
    if (bucket) bucket.push(ms);
    else buckets.set(name, [ms]);
  }
  for (const bucket of buckets.values()) bucket.sort((a, b) => a - b);
  return buckets;
}

/**
 * Nearest-rank quantile over `sorted` with one occurrence of `value` removed.
 *
 * Removal is by rank rather than by rebuilding the array: the cohort is scanned
 * once per invocation window, and copying it per call would make the CLI
 * quadratic for no gain in accuracy.
 */
export function quantileExcluding(sorted: readonly number[], value: number, quantile: number): number | null {
  const removed = lowerBound(sorted, value);
  if (removed >= sorted.length || sorted[removed] !== value) return null;
  return rankQuantile(sorted, virtualLength(sorted.length), quantile, removed);
}

export function quantileIncluding(sorted: readonly number[], quantile: number): number | null {
  if (sorted.length === 0) return null;
  return rankQuantile(sorted, sorted.length, quantile, -1);
}

function virtualLength(length: number): number {
  return Math.max(0, length - 1);
}

/**
 * `removedIndex` is the index skipped when mapping a virtual rank back onto the
 * real array; `-1` means nothing was removed.
 */
function rankQuantile(
  sorted: readonly number[],
  length: number,
  quantile: number,
  removedIndex: number,
): number | null {
  if (length <= 0) return null;
  const rank = Math.min(length - 1, Math.max(0, Math.ceil(quantile * length) - 1));
  const index = removedIndex >= 0 && rank >= removedIndex ? rank + 1 : rank;
  return sorted[index] ?? null;
}

function lowerBound(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Budget for one call, or null when the cohort is too small to speak for it.
 *
 * `ms` is the call's own duration: paired calls are excluded from their own
 * cohort, open calls never entered it in the first place.
 */
export function toolBudgetForCall(
  name: string,
  ms: number | null,
  baseline: ToolLatencyBaseline,
  policy: ToolBudgetPolicy = DEFAULT_TOOL_BUDGET_POLICY,
): ToolBudget | null {
  const sorted = baseline.get(name);
  if (!sorted || sorted.length < policy.minSamples) return null;
  // Exclusion only applies to a call that is actually in the cohort. A call
  // measured elsewhere (another window, a hand-supplied baseline) cannot be
  // removed from an array it never entered, and silently returning "no budget"
  // there would make the check disappear without saying so.
  const excluded = ms === null ? null : quantileExcluding(sorted, ms, policy.quantile);
  const basis = excluded ?? quantileIncluding(sorted, policy.quantile);
  if (basis === null) return null;
  const limitMs = Math.round(Math.min(policy.ceilingMs, Math.max(policy.floorMs, basis * policy.factor)));
  return {
    limitMs,
    samples: excluded === null ? sorted.length : sorted.length - 1,
    quantile: policy.quantile,
    factor: policy.factor,
  };
}
