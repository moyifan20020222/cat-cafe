import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarizeToolReceipts } from '@cat-cafe/shared';
import { extractToolCalls } from '../dist/domains/memory/eval-tool-extract.js';
import {
  buildToolLatencyBaseline,
  quantileExcluding,
  quantileIncluding,
  toolBudgetForCall,
} from '../dist/domains/memory/tool-latency-budget.js';
import { annotateToolBudgets, deriveToolReceipts } from '../dist/domains/memory/tool-receipt.js';
import { fromToolReceiptState } from '../dist/utils/agent-error-kind.js';

const POLICY = {
  quantile: 0.9,
  factor: 4,
  floorMs: 100,
  ceilingMs: 60_000,
  minSamples: 5,
};

function useEvent(eventNo, toolName, options = {}) {
  return {
    eventNo,
    ...(options.t === undefined ? {} : { t: options.t }),
    event: {
      type: 'tool_use',
      toolName,
      ...(options.id === undefined ? {} : { toolUseId: options.id }),
    },
  };
}

function resultEvent(eventNo, options = {}) {
  return {
    eventNo,
    ...(options.t === undefined ? {} : { t: options.t }),
    event: {
      type: 'tool_result',
      ...(options.id === undefined ? {} : { toolUseId: options.id }),
      ...(options.status === undefined ? {} : { toolResultStatus: options.status }),
      content: 'done',
    },
  };
}

/** Ten samples of 10ms: the smallest cohort that is allowed to speak. */
function bashBaseline() {
  return buildToolLatencyBaseline(Array.from({ length: 10 }, () => ({ name: 'Bash', ms: 10 })));
}

describe('F303 tool budget · cohort', () => {
  it('buckets durations per tool and ignores unmeasured calls', () => {
    const baseline = buildToolLatencyBaseline([
      { name: 'Bash', ms: 30 },
      { name: 'Bash', ms: 10 },
      { name: 'Bash', ms: null },
      { name: 'Read', ms: 5 },
    ]);
    assert.deepEqual(baseline.get('Bash'), [10, 30]);
    assert.deepEqual(baseline.get('Read'), [5]);
    // A null duration is "not measured", never zero — counting it would make
    // every metric tool look instantaneous.
    assert.equal(baseline.get('Bash').length, 2);
  });

  it('computes nearest-rank quantiles', () => {
    assert.equal(quantileIncluding([10, 20, 30, 40, 50], 0.5), 30);
    assert.equal(quantileIncluding([10, 20, 30, 40, 50], 0.9), 50);
    assert.equal(quantileIncluding([], 0.9), null);
  });

  it('excludes the call under judgement from its own cohort', () => {
    // Without exclusion the hung call raises the very quantile meant to catch
    // it: p90 of [10,10,10,10,1000] is 1000, so it would always be "on time".
    const sorted = [10, 10, 10, 10, 1000];
    assert.equal(quantileExcluding(sorted, 1000, 0.9), 10);
    assert.equal(quantileIncluding(sorted, 0.9), 1000);
  });

  it('reports no quantile when the value is not in the cohort', () => {
    assert.equal(quantileExcluding([10, 20, 30], 99, 0.9), null);
  });
});

describe('F303 tool budget · limits', () => {
  it('refuses to speak below the minimum sample count', () => {
    const baseline = buildToolLatencyBaseline([
      { name: 'Rare', ms: 10 },
      { name: 'Rare', ms: 10 },
    ]);
    assert.equal(toolBudgetForCall('Rare', 10, baseline, POLICY), null);
  });

  it('refuses to speak about a tool it never saw', () => {
    assert.equal(toolBudgetForCall('Never', null, bashBaseline(), POLICY), null);
  });

  it('scales the cohort quantile by the factor', () => {
    const budget = toolBudgetForCall('Bash', 10, bashBaseline(), { ...POLICY, floorMs: 0 });
    assert.equal(budget.limitMs, 40);
    assert.equal(budget.samples, 9, 'the judged call is not part of its own cohort');
  });

  it('applies the floor so a fast tool is not judged by jitter', () => {
    const budget = toolBudgetForCall('Bash', 10, bashBaseline(), POLICY);
    assert.equal(budget.limitMs, 100);
  });

  it('applies the ceiling so a pathological cohort cannot disable the check', () => {
    const slow = buildToolLatencyBaseline(Array.from({ length: 10 }, () => ({ name: 'Slow', ms: 30_000 })));
    const budget = toolBudgetForCall('Slow', 30_000, slow, { ...POLICY, ceilingMs: 5_000, minSamples: 5 });
    assert.equal(budget.limitMs, 5_000);
  });
});

describe('F303 tool budget · annotation', () => {
  it('measures a closed call by its real duration', () => {
    const receipts = deriveToolReceipts(
      extractToolCalls([useEvent(1, 'Bash', { t: 1000 }), resultEvent(2, { t: 1400, status: 'ok' })]),
      { invocationClosed: true },
    );
    const [receipt] = annotateToolBudgets(receipts, { baseline: bashBaseline(), policy: POLICY, observedAt: 9_999 });
    assert.equal(receipt.budget.elapsedMs, 400);
    assert.equal(receipt.budget.exceeded, true);
  });

  it('measures an open call against the observation clock', () => {
    const receipts = deriveToolReceipts(extractToolCalls([useEvent(1, 'Bash', { t: 1000 })]), {
      invocationClosed: false,
    });
    const [receipt] = annotateToolBudgets(receipts, { baseline: bashBaseline(), policy: POLICY, observedAt: 5_000 });
    assert.equal(receipt.budget.elapsedMs, 4_000);
    assert.equal(receipt.budget.exceeded, true);
  });

  it('does not measure an orphaned call, because the end is unknown', () => {
    // The invocation closed at some unknown moment. `observedAt - intentAt`
    // would report how long ago it started, not how long it ran.
    const receipts = deriveToolReceipts(extractToolCalls([useEvent(1, 'Bash', { t: 1000 })]), {
      invocationClosed: true,
    });
    const [receipt] = annotateToolBudgets(receipts, { baseline: bashBaseline(), policy: POLICY, observedAt: 5_000 });
    assert.equal(receipt.state, 'orphaned');
    assert.equal(receipt.budget.elapsedMs, null);
    assert.equal(receipt.budget.exceeded, false, 'unknown time is not an overrun');
  });

  it('reports no basis instead of "on time" when the cohort is too small', () => {
    const receipts = deriveToolReceipts(
      extractToolCalls([useEvent(1, 'Bash', { t: 1000 }), resultEvent(2, { t: 2000, status: 'ok' })]),
      { invocationClosed: true },
    );
    const [receipt] = annotateToolBudgets(receipts, { baseline: new Map(), policy: POLICY, observedAt: 9_999 });
    assert.equal(receipt.budget, null);
  });

  it('never changes the state, only the verdict about timeliness', () => {
    const receipts = deriveToolReceipts(extractToolCalls([useEvent(1, 'Bash', { t: 1000 })]), {
      invocationClosed: false,
    });
    const [receipt] = annotateToolBudgets(receipts, { baseline: bashBaseline(), policy: POLICY, observedAt: 60_000 });
    assert.equal(receipt.state, 'pending');
    assert.equal(receipt.budget.exceeded, true);
  });

  it('counts overruns in the summary, whatever the state', () => {
    const receipts = deriveToolReceipts(
      extractToolCalls([
        useEvent(1, 'Bash', { t: 1000 }),
        resultEvent(2, { t: 1400, status: 'ok' }),
        useEvent(3, 'Bash', { t: 2000 }),
        resultEvent(4, { t: 3050, status: 'ok' }),
      ]),
      { invocationClosed: true },
    );
    const annotated = annotateToolBudgets(receipts, { baseline: bashBaseline(), policy: POLICY, observedAt: 9_999 });
    assert.equal(summarizeToolReceipts(annotated).overBudget, 2);
  });
});

describe('F303 tool budget · disposition', () => {
  const exceededBudget = {
    limitMs: 100,
    elapsedMs: 4_000,
    exceeded: true,
    samples: 9,
    quantile: 0.9,
    factor: 4,
  };

  it('turns an over-budget open call into absent, not into a failure', () => {
    // Nothing says a retry would work and the work may still be running, so the
    // only safe next move is a probe. `absent` says exactly that.
    const error = fromToolReceiptState('pending', undefined, null, exceededBudget);
    assert.equal(error.kind, 'absent');
    assert.equal(error.code, 'budget_exceeded');
    assert.match(error.evidence, /4000ms against a 100ms budget/);
  });

  it('leaves a pending call alone while it is still within budget', () => {
    assert.equal(
      fromToolReceiptState('pending', undefined, null, { ...exceededBudget, elapsedMs: 50, exceeded: false }),
      null,
    );
  });

  it('leaves a pending call alone when no budget could be derived', () => {
    assert.equal(fromToolReceiptState('pending', undefined, null, null), null);
  });
});
