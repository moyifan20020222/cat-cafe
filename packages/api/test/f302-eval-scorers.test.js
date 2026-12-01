// @ts-check

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatCaseScore, scoreCase, summarize } from '../dist/domains/memory/eval-scorers.js';

const T0 = 1_770_000_000_000;

function runRecord(overrides = {}) {
  return {
    runId: 'inv_a',
    parentInvocationId: null,
    threadId: 'thr_1',
    sessionId: 'sess_1',
    catId: 'opus',
    provider: 'anthropic',
    model: 'claude-opus-4-6',
    startedAt: T0,
    endedAt: T0 + 1000,
    durationMs: 1000,
    apiDurationMs: null,
    firstTokenMs: 200,
    status: 'succeeded',
    terminalReason: null,
    usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.02 },
    toolCallCount: 2,
    toolErrorCount: 0,
    toolWallMs: 300,
    contextManifestId: null,
    contextSignals: null,
    outcomeRef: null,
    promptFingerprint: null,
    variantId: null,
    derivedFrom: { transcript: { sessionId: 'sess_1' } },
    builtAt: T0,
    ...overrides,
  };
}

function tool(seq, name, { ok = true, phase = 'execution' } = {}) {
  return {
    runId: 'inv_a',
    seq: phase === 'context' ? seq : 1000 + seq,
    phase,
    index: seq,
    name,
    ms: 10,
    ok,
    exitCode: null,
    argsHash: null,
    resultChars: 5,
    resultEventNo: null,
    hits: null,
  };
}

function scorable({ run = runRecord(), tools = [], scanned = true } = {}) {
  return { run, tools, toolsScanned: scanned };
}

function evalCase(assertions, overrides = {}) {
  return {
    caseId: 'c1',
    version: 1,
    kind: 'bad-case',
    split: 'dev',
    title: 't',
    source: { kind: 'incident', ref: 'inv_a' },
    expectation: { assertions },
    ...overrides,
  };
}

describe('scoreCase — verdict shape', () => {
  it('returns NamedScore[] and never a total', () => {
    const score = scoreCase(
      evalCase([{ type: 'max-duration-ms', value: 5000 }, { type: 'no-tool-errors' }]),
      scorable({ tools: [tool(0, 'Bash')] }),
    );
    assert.equal(score.scores.length, 2);
    assert.equal(
      score.scores.every((entry) => typeof entry.axis === 'string'),
      true,
    );
    assert.equal('score' in score, false);
    assert.equal('total' in score, false);
    assert.equal('weighted' in score, false);
  });

  it('treats a case with no assertion as empty, never as pass', () => {
    const score = scoreCase(evalCase([]), scorable({ tools: [tool(0, 'Bash')] }));
    assert.equal(score.verdict, 'empty');
    assert.equal(score.counts.pass, 0);
  });

  it('a missing run is no-run, not pass', () => {
    const score = scoreCase(evalCase([{ type: 'no-tool-errors' }]), null);
    assert.equal(score.verdict, 'no-run');
    assert.equal(score.runId, null);
  });

  it('any fail beats unknown; unknown alone is not pass', () => {
    const failing = scoreCase(
      evalCase(
        [
          { type: 'tool-called', name: 'Bash', atLeast: 1 },
          { type: 'max-cost-usd', value: 1 },
        ],
        {
          caseId: 'c-fail',
        },
      ),
      scorable({ run: runRecord({ usage: null }), tools: [] }),
    );
    assert.equal(failing.verdict, 'fail');

    const unknownOnly = scoreCase(
      evalCase([{ type: 'max-cost-usd', value: 1 }]),
      scorable({ run: runRecord({ usage: null }) }),
    );
    assert.equal(unknownOnly.verdict, 'unknown');
  });

  it('ignores observed, which is documentation and not an expectation', () => {
    const withContradictoryObserved = evalCase([{ type: 'no-tool', name: 'Bash' }], {
      observed: { toolSequence: ['Bash', 'Bash'] },
    });
    const score = scoreCase(withContradictoryObserved, scorable({ tools: [tool(0, 'Read')] }));
    assert.equal(score.verdict, 'pass');
  });
});

describe('scoreCase — assertions', () => {
  it('status: pass / fail / unknown while open', () => {
    const pass = scoreCase(evalCase([{ type: 'status', in: ['succeeded'] }]), scorable());
    assert.equal(pass.verdict, 'pass');

    const fail = scoreCase(
      evalCase([{ type: 'status', in: ['succeeded'] }]),
      scorable({ run: runRecord({ status: 'failed' }) }),
    );
    assert.equal(fail.verdict, 'fail');

    const open = scoreCase(
      evalCase([{ type: 'status', in: ['succeeded'] }]),
      scorable({ run: runRecord({ status: 'running' }) }),
    );
    assert.equal(open.verdict, 'unknown', 'an open run has not answered yet');
  });

  it('tool assertions are unknown when the tool list was never scanned', () => {
    const score = scoreCase(
      evalCase([
        { type: 'no-tool', name: 'Bash' },
        { type: 'tool-called', name: 'Read', atLeast: 1 },
      ]),
      scorable({ tools: [], scanned: false }),
    );
    assert.equal(score.verdict, 'unknown');
    assert.equal(score.counts.unknown, 2);
    assert.equal(score.counts.pass, 0, 'zero rows must not read as "no calls happened"');
  });

  it('tool-called honours atLeast and counts only the requested phase', () => {
    const tools = [tool(0, 'memory.thread_lookup', { phase: 'context' }), tool(1, 'Read')];
    const pass = scoreCase(evalCase([{ type: 'tool-called', name: 'Read', atLeast: 1 }]), scorable({ tools }));
    assert.equal(pass.verdict, 'pass');

    const context = scoreCase(
      evalCase([{ type: 'tool-called', name: 'memory.thread_lookup', atLeast: 1, phase: 'context' }]),
      scorable({ tools }),
    );
    assert.equal(context.verdict, 'pass', 'memory calls are addressable as context-phase tools');

    const fail = scoreCase(evalCase([{ type: 'tool-called', name: 'Read', atLeast: 2 }]), scorable({ tools }));
    assert.equal(fail.verdict, 'fail');
  });

  it('no-tool fails when the tool was called, and explains why', () => {
    const score = scoreCase(
      evalCase([{ type: 'no-tool', name: 'get_message', reason: '已有精确区间' }]),
      scorable({ tools: [tool(0, 'get_message')] }),
    );
    assert.equal(score.verdict, 'fail');
    assert.match(score.scores[0].note, /已有精确区间.*1x/);
  });

  it('max-tool-count is a budget, not a target', () => {
    const tools = [tool(0, 'A'), tool(1, 'B'), tool(2, 'C')];
    assert.equal(scoreCase(evalCase([{ type: 'max-tool-count', value: 3 }]), scorable({ tools })).verdict, 'pass');
    assert.equal(scoreCase(evalCase([{ type: 'max-tool-count', value: 2 }]), scorable({ tools })).verdict, 'fail');
  });

  it('max-repeats catches a loop across both phases', () => {
    const tools = [tool(0, 'Bash'), tool(1, 'Bash'), tool(2, 'Bash', { phase: 'context' })];
    const score = scoreCase(evalCase([{ type: 'max-repeats', name: 'Bash', value: 2 }]), scorable({ tools }));
    assert.equal(score.verdict, 'fail');
    assert.equal(score.scores[0].value, 3);
  });

  it('no-tool-errors counts a tool that never returned, not just provider errors', () => {
    const hung = scorable({
      run: runRecord({ toolErrorCount: 0 }),
      tools: [tool(0, 'Bash', { ok: false })],
    });
    const score = scoreCase(evalCase([{ type: 'no-tool-errors' }]), hung);
    assert.equal(score.verdict, 'fail', 'toolErrorCount=0 must not hide a hung tool');
    assert.match(score.scores[0].note, /Bash/);
  });

  it('tool-order fails instead of passing vacuously when the second tool never ran', () => {
    const score = scoreCase(
      evalCase([{ type: 'tool-order', before: 'read_thread_context', after: 'send_message' }]),
      scorable({ tools: [tool(0, 'read_thread_context')] }),
    );
    assert.equal(score.verdict, 'fail');
    assert.match(score.scores[0].note, /send_message was never called/);
  });

  it('tool-order passes only when the order is respected', () => {
    const ordered = [tool(0, 'read_thread_context'), tool(1, 'send_message')];
    assert.equal(
      scoreCase(
        evalCase([{ type: 'tool-order', before: 'read_thread_context', after: 'send_message' }]),
        scorable({ tools: ordered }),
      ).verdict,
      'pass',
    );
    assert.equal(
      scoreCase(
        evalCase([{ type: 'tool-order', before: 'read_thread_context', after: 'send_message' }]),
        scorable({ tools: [tool(0, 'send_message'), tool(1, 'read_thread_context')] }),
      ).verdict,
      'fail',
    );
  });

  it('numeric assertions are unknown when the provider reported nothing', () => {
    const noUsage = scorable({ run: runRecord({ usage: null, durationMs: null }) });
    const score = scoreCase(
      evalCase([
        { type: 'max-input-tokens', value: 1 },
        { type: 'max-cost-usd', value: 1 },
        { type: 'max-duration-ms', value: 1 },
      ]),
      noUsage,
    );
    assert.equal(score.verdict, 'unknown');
    assert.equal(score.counts.unknown, 3);
  });

  it('cost zero is a real number, not missing data', () => {
    const score = scoreCase(
      evalCase([{ type: 'max-cost-usd', value: 0.001 }]),
      scorable({ run: runRecord({ usage: { inputTokens: 1, costUsd: 0 } }) }),
    );
    assert.equal(score.verdict, 'pass');
    assert.equal(score.scores[0].value, 0);
  });
});

describe('summarize', () => {
  it('counts verdicts without collapsing them into a rate', () => {
    const cases = [
      scoreCase(evalCase([{ type: 'status', in: ['succeeded'] }], { caseId: 'a' }), scorable()),
      scoreCase(
        evalCase([{ type: 'status', in: ['succeeded'] }], { caseId: 'b' }),
        scorable({ run: runRecord({ status: 'failed' }) }),
      ),
      scoreCase(
        evalCase([{ type: 'max-cost-usd', value: 1 }], { caseId: 'c' }),
        scorable({ run: runRecord({ usage: null }) }),
      ),
      scoreCase(evalCase([{ type: 'status', in: ['succeeded'] }], { caseId: 'd' }), null),
      scoreCase(evalCase([], { caseId: 'e' }), scorable()),
    ];
    const summary = summarize(cases);
    assert.deepEqual(summary, { cases: 5, pass: 1, fail: 1, unknown: 1, noRun: 1, empty: 1, evaluated: 3 });
    assert.equal('score' in summary, false);
  });
});

describe('formatCaseScore', () => {
  it('prints a red reason for empty, not a green line', () => {
    const lines = formatCaseScore(scoreCase(evalCase([]), scorable()));
    assert.match(lines[0], /^EMPTY/);
    assert.match(lines[1], /checks nothing/);
  });

  it('prints one line per axis with its measured value', () => {
    const lines = formatCaseScore(
      scoreCase(evalCase([{ type: 'max-tool-count', value: 1 }]), scorable({ tools: [tool(0, 'A'), tool(1, 'B')] })),
    );
    assert.match(lines[0], /^FAIL/);
    assert.match(lines[1], /max-tool-count — used 2, budget 1/);
  });
});
