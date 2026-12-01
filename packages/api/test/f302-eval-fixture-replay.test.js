// @ts-check

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scoreCase } from '../dist/domains/memory/eval-scorers.js';
import { parseFixtureLines, replayFixture } from '../dist/scripts/eval-fixture-replay.js';

const T0 = 1_770_000_000_000;
const THREAD = 'thr_1';
const CAT = 'opus';
const SESSION = 'sess_1';
const RUN = 'inv_gate_1';

function event(invocationId, eventNo, offset, body, extra = {}) {
  return {
    v: 1,
    threadId: THREAD,
    catId: CAT,
    sessionId: SESSION,
    invocationId,
    eventNo,
    t: T0 + offset,
    event: body,
    ...extra,
  };
}

function transcript(invocationId = RUN, { tools = 1, usage = true, terminal = 'done' } = {}) {
  const base = [
    event(invocationId, 0, 0, { type: 'text', content: 'hi' }, { threadId: THREAD, catId: CAT, sessionId: SESSION }),
  ];
  let cursor = 1;
  for (let i = 0; i < tools; i++) {
    base.push(
      event(invocationId, cursor++, 100 + i * 100, { type: 'tool_use', toolName: 'Read', toolUseId: `u${i}` }),
      event(invocationId, cursor++, 150 + i * 100, { type: 'tool_result', toolUseId: `u${i}`, content: 'x' }),
    );
  }
  if (terminal === 'done') {
    const metadata = usage ? { usage: { inputTokens: 850, outputTokens: 30, costUsd: 0.004 } } : {};
    base.push(event(invocationId, cursor++, 400, { type: 'done', metadata }));
  } else if (terminal === 'error') {
    const metadata = usage ? { usage: { inputTokens: 400, outputTokens: 10, costUsd: 0.001 } } : {};
    base.push(event(invocationId, cursor++, 400, { type: 'error', message: 'boom', metadata }));
  }
  return base;
}

function lines(entries) {
  return entries.map((entry) => JSON.stringify(entry)).join('\n');
}

describe('f302 eval fixture replay', () => {
  it('rebuilds a succeeded run with usage and tools', () => {
    const result = replayFixture(lines(transcript()), RUN);

    assert.equal(result.problems.length, 0);
    assert.ok(result.scorable);
    const run = result.scorable.run;
    assert.equal(run.status, 'succeeded');
    assert.equal(run.terminalReason, null);
    assert.equal(run.usage?.inputTokens, 850);
    assert.equal(run.usage?.costUsd, 0.004);
    assert.equal(run.toolCallCount, 1);
    assert.equal(run.threadId, THREAD);
    assert.equal(run.sessionId, SESSION);
    // The transcript cannot prove these; leaving them null is the point.
    assert.equal(run.model, null);
    assert.equal(run.provider, null);
    assert.equal(result.scorable.toolsScanned, true);
    assert.deepEqual(
      result.scorable.tools.map((tool) => tool.name),
      ['Read'],
    );
  });

  it('counts a trailing error as a failed run and keeps the billed usage', () => {
    const result = replayFixture(lines(transcript(RUN, { terminal: 'error' })), RUN);
    assert.ok(result.scorable);
    assert.equal(result.scorable.run.status, 'failed');
    assert.equal(result.scorable.run.terminalReason, 'provider_error');
    // The tokens were burned before the throw; a failed run still cost money.
    assert.equal(result.scorable.run.usage?.inputTokens, 400);
  });

  it('reports a fixture that belongs to another invocation', () => {
    const result = replayFixture(lines(transcript('inv_someone_else')), RUN);
    assert.equal(result.scorable, null);
    assert.ok(result.problems.some((problem) => problem.kind === 'no-events-for-run'));
    assert.match(result.problems[0].detail, /inv_someone_else/);
  });

  it('refuses a fixture with undecodable lines instead of scoring the rest', () => {
    const text = `${lines(transcript())}\n{"eventNo": 99, broken`;
    const result = replayFixture(text, RUN);
    assert.deepEqual(
      result.problems.map((problem) => problem.kind),
      ['malformed-lines'],
    );
    assert.equal(result.stats.malformed, 1);
    // The scorable view still exists, but the caller treats problems as red.
    assert.ok(result.scorable);
  });

  it('reports an empty fixture once, with the right reason', () => {
    const result = replayFixture('', RUN);
    assert.equal(result.scorable, null);
    assert.deepEqual(
      result.problems.map((problem) => problem.kind),
      ['empty-fixture'],
    );
  });

  it('reports unrebuildable events (no session id)', () => {
    const entries = transcript().map((entry) => ({ ...entry, sessionId: undefined }));
    const result = replayFixture(lines(entries), RUN);
    assert.equal(result.scorable, null);
    assert.ok(result.problems.some((problem) => problem.kind === 'unrebuildable'));
  });

  it('parses lines without inventing invocation ids', () => {
    const parsed = parseFixtureLines(`${lines(transcript())}\n\n`);
    assert.equal(parsed.stats.lines, 4);
    assert.equal(parsed.stats.malformed, 0);
    assert.deepEqual(parsed.seenRunIds, [RUN]);
  });

  it('feeds the scorers: a replayed run can fail an assertion', () => {
    const replayed = replayFixture(lines(transcript(RUN, { tools: 3 })), RUN);
    assert.ok(replayed.scorable);

    const evalCase = {
      caseId: 'too-many-tools',
      version: 1,
      kind: 'bad-case',
      split: 'dev',
      title: 'should reuse the window',
      source: { kind: 'incident', ref: RUN },
      expectation: { assertions: [{ type: 'max-tool-count', value: 1, phase: 'execution' }] },
    };
    const score = scoreCase(evalCase, replayed.scorable);
    assert.equal(score.verdict, 'fail');
    assert.equal(score.scores[0].value, 3);
  });

  it('yields UNKNOWN (not pass) when the provider reported no cost', () => {
    const replayed = replayFixture(lines(transcript(RUN, { usage: false })), RUN);
    assert.ok(replayed.scorable);
    const evalCase = {
      caseId: 'cost',
      version: 1,
      kind: 'baseline',
      split: 'dev',
      title: 'cost guard',
      source: { kind: 'sample', ref: RUN },
      expectation: { assertions: [{ type: 'max-cost-usd', value: 1 }] },
    };
    const score = scoreCase(evalCase, replayed.scorable);
    assert.equal(score.verdict, 'unknown');
  });
});
