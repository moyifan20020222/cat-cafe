// @invariant silence only becomes a verdict after the call promised progress
// @tier full
// @covers packages/api/src/domains/memory
// @covers packages/api/src/domains/cats/services/agents/providers/acp
// @mutation packages/api/dist/domains/memory/tool-receipt.js :: const stalled = promised && trusted :: const stalled = trusted

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarizeToolReceipts } from '@cat-cafe/shared';
import {
  createAcpSessionState,
  transformAcpEvent,
} from '../dist/domains/cats/services/agents/providers/acp/acp-event-transformer.js';
import { extractToolCalls } from '../dist/domains/memory/eval-tool-extract.js';
import { annotateToolLiveness, deriveToolReceipts } from '../dist/domains/memory/tool-receipt.js';
import { parseArgs } from '../dist/scripts/tool-receipts.js';
import { fromToolReceiptState } from '../dist/utils/agent-error-kind.js';

/**
 * F303 liveness axis.
 *
 * The property under test is not "did we see progress". It is "did we refuse to
 * turn silence into a verdict when nobody promised to speak" — every test below
 * is a way that distinction can be lost.
 */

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

function progressEvent(eventNo, options = {}) {
  return {
    eventNo,
    ...(options.t === undefined ? {} : { t: options.t }),
    event: {
      type: 'tool_progress',
      ...(options.id === undefined ? {} : { toolUseId: options.id }),
      ...(options.toolName === undefined ? {} : { toolName: options.toolName }),
    },
  };
}

function receiptsFor(events, options = {}) {
  return deriveToolReceipts(extractToolCalls(events), {
    invocationClosed: options.closed ?? false,
  });
}

describe('F303 liveness · extraction', () => {
  it('attributes progress to the call id and keeps the latest timestamp', () => {
    const [call] = extractToolCalls([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      progressEvent(2, { id: 'tc-1', t: 4_000 }),
      progressEvent(3, { id: 'tc-1', t: 7_000 }),
    ]);
    assert.equal(call.progressCount, 2);
    assert.equal(call.lastProgressAt, 7_000);
  });

  it('drops progress with no call id instead of guessing an owner', () => {
    // An unattributed heartbeat would let one tool keep another tool's receipt
    // alive, which is a worse error than recording silence.
    const [call] = extractToolCalls([useEvent(1, 'Bash', { id: 'tc-1' }), progressEvent(2, { t: 5_000 })]);
    assert.equal(call.progressCount, 0);
    assert.equal(call.lastProgressAt, null);
  });

  it('ignores progress that arrives after the call already has an outcome', () => {
    const [call] = extractToolCalls([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      resultEvent(2, { id: 'tc-1', t: 2_000, status: 'ok' }),
      progressEvent(3, { id: 'tc-1', t: 9_000 }),
    ]);
    assert.equal(call.progressCount, 0);
    assert.equal(call.ms, 1_000);
  });

  it('counts a re-emitted tool_use as a heartbeat without creating a second call', () => {
    // Some providers have no progress vocabulary and repeat `tool_use` instead.
    // That is real evidence and must not be discarded with the duplicate.
    const calls = extractToolCalls([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      useEvent(2, 'Bash', { id: 'tc-1', t: 6_000 }),
      resultEvent(3, { id: 'tc-1', t: 8_000, status: 'ok' }),
    ]);
    assert.equal(calls.length, 1, 'one call, two observations');
    assert.equal(calls[0].progressCount, 1);
    assert.equal(calls[0].lastProgressAt, 6_000);
    assert.equal(calls[0].intentAt, 1_000, 'the start time stays the first observation');
  });

  it('does not let progress consume the tool-event budget', () => {
    // 5000 progress events would exhaust MAX_TOOL_EVENTS if they shared its
    // counter, and the result would be silently dropped.
    const events = [useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 })];
    for (let i = 0; i < 5_000; i++) events.push(progressEvent(2 + i, { id: 'tc-1', t: 2_000 + i }));
    events.push(resultEvent(6_000, { id: 'tc-1', t: 9_000, status: 'ok' }));
    const [call] = extractToolCalls(events);
    assert.equal(call.status, 'ok');
    assert.equal(call.ms, 8_000);
    assert.equal(call.progressCount, 5_000);
  });
});

describe('F303 liveness · judgement', () => {
  it('never marks a tool stalled when the channel promised nothing', () => {
    const receipts = receiptsFor([useEvent(1, 'Read', { id: 'tc-1', t: 1_000 })]);
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: false, observedAt: 900_000 });
    assert.equal(judged.state, 'pending');
    assert.equal(judged.liveness.expectsProgress, false);
    assert.equal(judged.liveness.silenceMs, null, 'it never spoke, so it has no silence to measure');
    assert.equal(judged.liveness.sinceStartMs, 899_000, 'but its age is still visible');
    assert.equal(judged.liveness.stalled, false, 'and neither is evidence of anything');
  });

  it('does not turn a stray progress note into a stall when nothing was promised', () => {
    // A provider can emit a progress frame for a tool it never promised to
    // keep alive. That makes the call trusted, and trust is what lets silence
    // be measured -- but trust is not a promise. Without expectsProgress the
    // silence still means nothing, however long it lasts.
    const events = [useEvent(1, 'Read', { id: 'tc-1', t: 1_000 }), progressEvent(2, { id: 'tc-1', t: 2_000 })];
    const [judged] = annotateToolLiveness(receiptsFor(events), {
      expectsProgress: false,
      silenceMs: 60_000,
      observedAt: 900_000,
    });

    assert.equal(judged.liveness.trusted, true, 'it spoke, so it has a baseline');
    assert.equal(judged.liveness.silenceMs, 898_000);
    assert.equal(judged.liveness.stalled, false, 'but no promise was made');
  });

  it('leaves the first silence unjudged when the tool has never been heard', () => {
    // The channel promised, but nothing has ever spoken for this tool. Calling
    // that a stall would punish the tool for a promise only we believed in, so
    // the observation is recorded and the verdict is withheld.
    const receipts = receiptsFor([useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 })]);
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: true, silenceMs: 60_000, observedAt: 900_000 });
    assert.equal(judged.liveness.trusted, false);
    assert.equal(judged.liveness.stalled, false);
    assert.equal(judged.liveness.sinceStartMs, 899_000, 'the age is what makes it suspicious later');
    const summary = summarizeToolReceipts([judged]);
    assert.equal(summary.unsignalled, 1, 'untested, not clean');
    assert.equal(summary.stalled, 0);
  });

  it('judges a silent call once the same tool has been heard in the cohort', () => {
    // Same call as above; the only difference is that something else proved the
    // tool can speak. Now the silence is a deviation from a known behaviour
    // rather than a first contact.
    const receipts = receiptsFor([useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 })]);
    const [judged] = annotateToolLiveness(receipts, {
      expectsProgress: true,
      isTrusted: (name) => name === 'Bash',
      silenceMs: 60_000,
      observedAt: 900_000,
    });
    assert.equal(judged.liveness.trusted, true);
    assert.equal(judged.liveness.silenceMs, null, 'still no silence: it never spoke');
    assert.equal(judged.liveness.stalled, true, 'judged by age, because this tool usually speaks');
  });

  it('trusts a call that spoke, so one sighting is enough for itself', () => {
    const receipts = receiptsFor([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      progressEvent(2, { id: 'tc-1', t: 10_000 }),
    ]);
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: true, silenceMs: 60_000, observedAt: 80_000 });
    assert.equal(judged.liveness.trusted, true, 'no cohort needed');
    assert.equal(judged.liveness.silenceMs, 70_000);
    assert.equal(judged.liveness.stalled, true);
  });

  it('does not treat the threshold itself as a stall', () => {
    const receipts = receiptsFor([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      progressEvent(2, { id: 'tc-1', t: 1_000 }),
    ]);
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: true, silenceMs: 60_000, observedAt: 61_000 });
    assert.equal(judged.liveness.silenceMs, 60_000);
    assert.equal(judged.liveness.stalled, false, 'strictly greater, so the boundary is stable');
  });

  it('does not judge a call that already has an outcome', () => {
    const receipts = receiptsFor([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      resultEvent(2, { id: 'tc-1', t: 2_000, status: 'ok' }),
    ]);
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: true, silenceMs: 100, observedAt: 900_000 });
    assert.equal(judged.liveness.silenceMs, null);
    assert.equal(judged.liveness.stalled, false);
  });

  it('does not judge an orphaned call, whose end time is unknown', () => {
    // Same rule as the budget: `observedAt - intentAt` would describe the
    // observer's patience, not the call.
    const receipts = receiptsFor([useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 })], { closed: true });
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: true, silenceMs: 100, observedAt: 900_000 });
    assert.equal(judged.state, 'orphaned');
    assert.equal(judged.liveness.silenceMs, null);
    assert.equal(judged.liveness.stalled, false);
  });

  it('judges an orphaned call against the invocation end when that end is known', () => {
    // A sealed transcript does know when the run stopped. "Quiet for 170s
    // before it ended" is a fact about the tool; "ended 900s ago" is not.
    const receipts = receiptsFor(
      [useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }), progressEvent(2, { id: 'tc-1', t: 10_000 })],
      { closed: true },
    );
    const [judged] = annotateToolLiveness(receipts, {
      expectsProgress: true,
      silenceMs: 60_000,
      observedAt: 900_000,
      endedAt: 180_000,
    });
    assert.equal(judged.liveness.silenceMs, 170_000);
    assert.equal(judged.liveness.stalled, true);
  });

  it('scopes the expectation per tool when a scan mixes channels', () => {
    const receipt = receiptsFor([useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 })])[0];
    const [judged] = annotateToolLiveness([receipt], {
      expectsProgress: (name) => name === 'Read',
      silenceMs: 100,
      observedAt: 900_000,
    });
    assert.equal(judged.liveness.stalled, false, 'Bash was not in the promised set');
  });
});

describe('F303 liveness · disposition', () => {
  const stalledReceipt = () =>
    annotateToolLiveness(
      receiptsFor([useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }), progressEvent(2, { id: 'tc-1', t: 2_000 })]),
      {
        expectsProgress: true,
        silenceMs: 60_000,
        observedAt: 900_000,
      },
    )[0];

  it('maps a stalled call to absent, because the work may still be running', () => {
    const error = fromToolReceiptState(stalledReceipt().state, undefined, null, null, stalledReceipt().liveness);
    assert.equal(error?.kind, 'absent');
    assert.equal(error?.code, 'stalled');
    assert.equal(error?.layer, 'tool');
  });

  it('prefers the stall over the budget when both fire', () => {
    // A slow tool still talking is a different case from one that went silent.
    // The stall is a fact about this call; the budget is a comparison.
    const receipt = stalledReceipt();
    const budget = { limitMs: 100, elapsedMs: 899_000, exceeded: true, samples: 20, quantile: 0.9, factor: 4 };
    const error = fromToolReceiptState(receipt.state, undefined, null, budget, receipt.liveness);
    assert.equal(error?.code, 'stalled');
  });

  it('leaves a live, talking call without a disposition', () => {
    const receipts = receiptsFor([
      useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
      progressEvent(2, { id: 'tc-1', t: 899_000 }),
    ]);
    const [judged] = annotateToolLiveness(receipts, { expectsProgress: true, silenceMs: 60_000, observedAt: 900_000 });
    assert.equal(fromToolReceiptState(judged.state, undefined, null, null, judged.liveness), null);
  });

  it('counts stalled receipts in the summary', () => {
    const receipts = annotateToolLiveness(
      receiptsFor([
        useEvent(1, 'Bash', { id: 'tc-1', t: 1_000 }),
        progressEvent(2, { id: 'tc-1', t: 1_000 }),
        useEvent(3, 'Bash', { id: 'tc-2', t: 899_000 }),
      ]),
      { expectsProgress: true, silenceMs: 60_000, observedAt: 900_000 },
    );
    const summary = summarizeToolReceipts(receipts);
    assert.equal(summary.stalled, 1, 'only the call past the threshold counts');
    assert.equal(summary.unsignalled, 1, 'the young call is untested, not stalled');
  });
});

describe('F303 liveness · CLI wiring', () => {
  it('judges nobody by default', () => {
    const args = parseArgs([]);
    assert.deepEqual(args.expectProgress, []);
    assert.equal(args.stallSilenceMs, 120_000);
  });

  it('accepts a bare flag as "every tool"', () => {
    const args = parseArgs(['--expect-progress']);
    assert.equal(args.expectProgress, true);
  });

  it('accepts a comma-separated scope and accumulates repeats', () => {
    const args = parseArgs(['--expect-progress', 'Bash,Read', '--expect-progress', 'Edit']);
    assert.deepEqual(args.expectProgress, ['Bash', 'Read', 'Edit']);
  });

  it('reads a custom silence threshold', () => {
    const args = parseArgs(['--stall-silence', '5000']);
    assert.equal(args.stallSilenceMs, 5_000);
  });

  it('rejects a flag value that is not a positive integer', () => {
    assert.throws(() => parseArgs(['--stall-silence', '0']), /positive integer/);
  });
});

describe('F303 liveness · ACP producer', () => {
  const catId = 'cat-1';
  const metadata = {};

  it('keeps final results intact alongside progress emissions', () => {
    const state = createAcpSessionState();
    state.emittedToolUseByCallId.add('tc-1');
    const progress = transformAcpEvent(
      {
        sessionId: 's1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', toolName: 'Bash' },
      },
      catId,
      metadata,
      state,
    );
    assert.equal(progress.type, 'tool_progress');

    const final = transformAcpEvent(
      {
        sessionId: 's1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', toolName: 'Bash', status: 'completed' },
      },
      catId,
      metadata,
      state,
    );
    assert.equal(Array.isArray(final) ? final.at(-1).type : final.type, 'tool_result');
  });

  it('does not emit progress for a call it has never announced', () => {
    // First observation still becomes tool_use; progress without a preceding
    // intent would leave the receipt unable to pair anything.
    const state = createAcpSessionState();
    const first = transformAcpEvent(
      {
        sessionId: 's1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-new', toolName: 'Bash' },
      },
      catId,
      metadata,
      state,
    );
    assert.equal(first.type, 'tool_use');
  });
});
