// @ts-check

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeEvalOverview, percentile } from '../dist/domains/memory/eval-run-stats.js';

const T0 = 1_770_000_000_000;
const HOUR = 3_600_000;

/** One run row, defaulted to a healthy succeeded run at T0. */
function run(overrides = {}) {
  return {
    runId: `run_${Math.random().toString(16).slice(2)}`,
    parentInvocationId: 'req_1',
    threadId: 'thr_1',
    sessionId: 'sess_1',
    catId: 'opus',
    provider: 'claude',
    model: 'claude-opus-4-6',
    startedAt: T0,
    endedAt: T0 + 1000,
    durationMs: 1000,
    apiDurationMs: null,
    firstTokenMs: null,
    status: 'succeeded',
    terminalReason: null,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, costUsd: 0.01 },
    toolCallCount: 2,
    toolErrorCount: 0,
    toolWallMs: 300,
    contextManifestId: null,
    contextSignals: null,
    outcomeRef: null,
    promptFingerprint: 'sha256:abc',
    variantId: 'baseline',
    derivedFrom: { transcript: { sessionId: 'sess_1' } },
    builtAt: T0,
    ...overrides,
  };
}

function overview(rows, extra = {}) {
  return computeEvalOverview({
    rows,
    window: { from: T0, to: T0 + 24 * HOUR },
    now: T0 + 24 * HOUR,
    ...extra,
  });
}

describe('F302 dashboard: percentiles', () => {
  it('returns null for an empty sample instead of 0ms', () => {
    assert.equal(percentile([], 95), null);
  });

  it('uses nearest-rank, not interpolation', () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    assert.equal(percentile(values, 50), 50);
    assert.equal(percentile(values, 95), 95);
    assert.equal(percentile(values, 99), 99);
    assert.equal(percentile([7], 99), 7);
  });
});

describe('F302 dashboard: status mix', () => {
  it('keeps running calls out of the success denominator', () => {
    const result = overview([
      run(),
      run({ status: 'failed', terminalReason: 'execution_error' }),
      run({ status: 'canceled_by_user' }),
      run({ status: 'running', endedAt: null, durationMs: null, startedAt: T0 + 24 * HOUR - 60_000 }),
    ]);
    assert.equal(result.status.total, 4);
    assert.equal(result.status.terminal, 3);
    assert.equal(result.status.running, 1);
    assert.equal(result.status.successRate, 1 / 3);
  });

  it('reports an orphaned running row as stale and keeps it out of latency', () => {
    const result = overview([
      run(),
      run({ status: 'running', endedAt: null, durationMs: null, startedAt: T0 + 60_000 }),
    ]);
    assert.equal(result.status.staleRunning, 1);
    assert.equal(result.status.running, 0);
    assert.equal(result.latency.p95, 1000, 'the open row must not stretch the percentile');
    assert.equal(result.coverage.staleRunning, 1);
  });

  it('reports a null success rate when nothing has finished', () => {
    const result = overview([run({ status: 'running', endedAt: null, durationMs: null })]);
    assert.equal(result.status.successRate, null);
    assert.equal(result.latency.p50, null);
  });
});

describe('F302 dashboard: money and tokens', () => {
  it('averages cost over runs that reported one, never over runs that did not', () => {
    const result = overview([
      run({ usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.02 } }),
      run({ usage: { inputTokens: 100, outputTokens: 20 } }),
    ]);
    assert.equal(result.cost.totalUsd, 0.02);
    assert.equal(result.cost.coveredRuns, 1);
    assert.equal(result.cost.avgUsdPerRun, 0.02);
    assert.equal(result.coverage.missingCost, 1);
  });

  it('a genuine zero cost is counted, not treated as missing', () => {
    const result = overview([run({ usage: { inputTokens: 10, outputTokens: 1, costUsd: 0 } })]);
    assert.equal(result.cost.coveredRuns, 1);
    assert.equal(result.cost.avgUsdPerRun, 0);
  });

  it('sums tokens and derives the cache share from reported fields', () => {
    const result = overview([run(), run()]);
    assert.equal(result.tokens.inputTokens, 200);
    assert.equal(result.tokens.outputTokens, 40);
    assert.equal(result.tokens.cacheReadTokens, 600);
    assert.equal(result.tokens.cacheReadShare, 600 / 800);
  });

  it('leaves the cache share null when no usage was reported at all', () => {
    const result = overview([run({ usage: null }), run({ usage: null })]);
    assert.equal(result.tokens.cacheReadShare, null);
    assert.equal(result.coverage.missingUsage, 2);
  });
});

describe('F302 dashboard: series', () => {
  it('keeps quiet hours as empty buckets instead of compressing them away', () => {
    const result = overview([run({ startedAt: T0 }), run({ startedAt: T0 + 3 * HOUR + 5_000 })]);
    assert.equal(result.bucketMs, HOUR);
    assert.equal(result.series.length, 24);
    assert.equal(result.series[0].runs, 1);
    assert.equal(result.series[1].runs, 0);
    assert.equal(result.series[3].runs, 1);
  });

  it('counts failures per bucket and computes a per-bucket p95', () => {
    const result = overview([
      run({ startedAt: T0, durationMs: 100 }),
      run({ startedAt: T0 + 1000, durationMs: 900 }),
      run({ startedAt: T0 + 2000, durationMs: 500, status: 'failed', terminalReason: 'execution_error' }),
    ]);
    const bucket = result.series[0];
    assert.equal(bucket.runs, 3);
    assert.equal(bucket.failed, 1);
    assert.equal(bucket.p95Ms, 900);
  });

  it('uses day buckets for windows longer than two days', () => {
    const result = computeEvalOverview({
      rows: [],
      window: { from: T0, to: T0 + 7 * 24 * HOUR },
      now: T0,
    });
    assert.equal(result.bucketMs, 24 * HOUR);
    assert.equal(result.series.length, 7);
  });
});

describe('F302 dashboard: breakdowns', () => {
  it('groups by model and sorts the table by spend', () => {
    const result = overview([
      run({ model: 'cheap', usage: { inputTokens: 1, costUsd: 0.001 } }),
      run({ model: 'pricey', usage: { inputTokens: 1, costUsd: 0.5 } }),
      run({ model: 'pricey', usage: { inputTokens: 1, costUsd: 0.5 }, status: 'failed' }),
    ]);
    assert.deepEqual(
      result.byModel.map((group) => group.key),
      ['pricey', 'cheap'],
    );
    assert.equal(result.byModel[0].runs, 2);
    assert.equal(result.byModel[0].successRate, 0.5);
    assert.equal(result.byModel[0].costUsd, 1);
  });

  it('surfaces rows with no model as an explicit `unknown` bucket', () => {
    const result = overview([run({ model: null })]);
    assert.equal(result.byModel[0].key, 'unknown');
    assert.equal(result.coverage.missingModel, 1);
  });

  it('groups by cat', () => {
    const result = overview([run({ catId: 'opus' }), run({ catId: 'sonnet' }), run({ catId: 'opus' })]);
    const opus = result.byCat.find((group) => group.key === 'opus');
    assert.equal(opus?.runs, 2);
  });

  it('ranks failure reasons', () => {
    const result = overview([
      run({ status: 'failed', terminalReason: 'execution_error' }),
      run({ status: 'failed', terminalReason: 'execution_error' }),
      run({ status: 'failed', terminalReason: 'provider_error' }),
    ]);
    assert.deepEqual(result.failedReasons, [
      { reason: 'execution_error', count: 2 },
      { reason: 'provider_error', count: 1 },
    ]);
  });
});

describe('F302 dashboard: honesty of the sample', () => {
  it('marks zero tools as unscanned when there is no transcript pointer', () => {
    const result = overview([run({ toolCallCount: 0, derivedFrom: {} })]);
    assert.equal(result.recent[0].toolCallCount, 0);
    assert.equal(result.recent[0].toolsScanned, false);
  });

  it('flags a window that hit the scan cap', () => {
    const result = computeEvalOverview({
      rows: [run(), run()],
      window: { from: T0, to: T0 + HOUR },
      now: T0,
      cap: 2,
    });
    assert.equal(result.coverage.truncated, true);
  });

  it('limits the tail table without changing the aggregates', () => {
    const rows = Array.from({ length: 30 }, (_, index) => run({ startedAt: T0 + index * 1000 }));
    const result = overview(rows, { recentLimit: 5 });
    assert.equal(result.recent.length, 5);
    assert.equal(result.status.total, 30);
    assert.equal(result.recent[0].startedAt, T0 + 29_000, 'newest first');
  });

  it('counts rows whose duration was never reported', () => {
    const result = overview([run(), run({ durationMs: null, status: 'failed' })]);
    assert.equal(result.coverage.missingDuration, 1);
    assert.equal(result.latency.p50, 1000);
  });
});
