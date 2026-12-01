/**
 * F302 A-2 — tool extraction from transcript events.
 *
 * These are the assertions that make the tool layer trustworthy: pairing,
 * "never returned" vs "failed" vs "succeeded", and the refusal to invent
 * durations. The DB-level backfill is exercised separately in
 * f302-eval-run-store.test.js.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractToolCalls, summarizeToolCalls } from '../dist/domains/memory/eval-tool-extract.js';

function use(eventNo, t, name, input, useId) {
  return {
    eventNo,
    t,
    event: {
      type: 'tool_use',
      toolName: name,
      ...(input !== undefined ? { toolInput: input } : {}),
      ...(useId !== undefined ? { toolUseId: useId } : {}),
    },
  };
}

function result(eventNo, t, content, status, useId) {
  return {
    eventNo,
    t,
    event: {
      type: 'tool_result',
      content,
      ...(status !== undefined ? { toolResultStatus: status } : {}),
      ...(useId !== undefined ? { toolUseId: useId } : {}),
    },
  };
}

describe('extractToolCalls', () => {
  it('pairs a use with its result and measures the gap', () => {
    const calls = extractToolCalls([use(0, 1000, 'Bash', { command: 'ls' }), result(1, 1350, 'a\nb', 'ok')]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'Bash');
    assert.equal(calls[0].ms, 350);
    assert.equal(calls[0].status, 'ok');
    assert.equal(calls[0].ok, true);
    assert.equal(calls[0].resultChars, 3);
    assert.equal(calls[0].resultEventNo, 1);
  });

  it('records an explicit provider error as error, not as unknown', () => {
    const calls = extractToolCalls([use(0, 0, 'Bash', {}), result(1, 10, 'boom', 'error')]);

    assert.equal(calls[0].status, 'error');
    assert.equal(calls[0].ok, false);
  });

  it('treats an unpaired tool_use as pending instead of inventing a duration', () => {
    const calls = extractToolCalls([use(0, 1000, 'Bash', { command: 'sleep 999' })]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, 'pending');
    assert.equal(calls[0].ms, null, 'a hung tool must not look instant');
    assert.equal(calls[0].resultChars, null);
    assert.equal(calls[0].resultEventNo, null);
  });

  it('pairs by toolUseId even when results arrive out of order', () => {
    const calls = extractToolCalls([
      use(0, 100, 'Read', { file: 'a' }, 't1'),
      use(1, 200, 'Read', { file: 'b' }, 't2'),
      result(2, 700, 'bbb', 'ok', 't2'),
      result(3, 900, 'aaa', 'ok', 't1'),
    ]);

    const byName = calls.find((call) => call.argsHash && call.resultEventNo === 3);
    assert.equal(calls.length, 2);
    assert.equal(byName.ms, 800, 't1 opened at 100 and closed at 900');
    assert.equal(calls.find((call) => call.resultEventNo === 2).ms, 500);
  });

  it('falls back to FIFO when the provider sends no ids', () => {
    const calls = extractToolCalls([
      use(0, 0, 'Bash', { command: 'one' }),
      use(1, 10, 'Bash', { command: 'two' }),
      result(2, 60, 'x', 'ok'),
      result(3, 200, 'y', 'ok'),
    ]);

    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((call) => call.ms),
      [60, 190],
    );
  });

  it('ignores an orphan result and a repeated tool_use for the same id', () => {
    const calls = extractToolCalls([
      result(0, 10, 'stray', 'ok', 'ghost'),
      use(1, 100, 'Bash', {}, 't1'),
      // Provider re-emits in_progress: same call observed twice, not two calls.
      use(2, 300, 'Bash', {}, 't1'),
      result(3, 400, 'done', 'ok', 't1'),
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].ms, 300, 'the first observation carries the real start');
  });

  it('keeps the tool input as a comparable hash, never as text', () => {
    const calls = extractToolCalls([use(0, 0, 'Bash', { command: 'rm -rf /tmp/x' }), result(1, 5, 'ok', 'ok')]);

    assert.match(calls[0].argsHash, /^sha256:[0-9a-f]{12}$/);
    assert.equal(JSON.stringify(calls).includes('rm -rf'), false, 'the ledger must not carry the payload');
  });

  it('measures a zero-millisecond gap as 0, not as unknown', () => {
    // `0` is a legal timestamp and a legal duration. Collapsing it into null
    // would make the fastest calls indistinguishable from unmeasured ones.
    const calls = extractToolCalls([use(0, 0, 'Bash', {}), result(1, 0, 'ok', 'ok')]);

    assert.equal(calls[0].ms, 0);
  });

  it('reports a backwards clock as unmeasurable rather than negative', () => {
    const calls = extractToolCalls([use(0, 900, 'Bash', {}), result(1, 100, 'ok', 'ok')]);

    assert.equal(calls[0].ms, null);
    assert.equal(calls[0].status, 'ok', 'the call still succeeded; only the timing is unknown');
  });

  it('copies a grounded refusal code and never derives one from text', () => {
    const rejected = extractToolCalls([
      use(0, 0, 'Bash', {}),
      result(1, 5, 'user rejected MCP tool call', 'error', undefined),
      // free text that reads like a denial must NOT become a decline reason
    ]);
    assert.equal(rejected[0].declineReason, null, 'text is not provenance');

    const grounded = extractToolCalls([
      {
        eventNo: 0,
        t: 0,
        event: { type: 'tool_use', toolName: 'mcp:codex_apps/github_create_issue' },
      },
      {
        eventNo: 1,
        t: 5,
        event: {
          type: 'tool_result',
          toolResultStatus: 'error',
          toolResultErrorCode: 'user_rejected',
          content: 'declined',
        },
      },
    ]);
    assert.equal(grounded[0].declineReason, 'user_rejected');
    assert.equal(grounded[0].status, 'error', 'the ledger keeps the provider word; the receipt splits it');
  });

  it('carries both grounded decline reasons through unchanged', () => {
    for (const reason of ['user_rejected', 'confirmation_unavailable']) {
      const [call] = extractToolCalls([
        use(0, 0, 'Bash', {}),
        {
          eventNo: 1,
          t: 5,
          event: { type: 'tool_result', toolResultStatus: 'error', toolResultErrorCode: reason, content: '' },
        },
      ]);
      assert.equal(call.declineReason, reason);
    }
  });

  it('leaves declineReason null on an unpaired call', () => {
    const [call] = extractToolCalls([use(0, 0, 'Bash', {})]);
    assert.equal(call.declineReason, null);
  });

  it('measures a non-string result body by its serialized size', () => {
    const calls = extractToolCalls([use(0, 0, 'Read', {}), result(1, 5, [{ type: 'text', text: 'abc' }], 'ok')]);

    assert.ok(calls[0].resultChars > 0);
  });
});

describe('summarizeToolCalls', () => {
  it('counts errors and pending separately, and only sums measured time', () => {
    const calls = [
      { index: 0, name: 'a', ms: 100, status: 'ok', ok: true, argsHash: null, resultChars: 1, resultEventNo: 1 },
      { index: 1, name: 'b', ms: 50, status: 'error', ok: false, argsHash: null, resultChars: 1, resultEventNo: 2 },
      { index: 2, name: 'c', ms: null, status: 'pending', ok: false, argsHash: null, resultChars: null, resultEventNo: null },
    ];

    const summary = summarizeToolCalls(calls);
    assert.deepEqual(summary, { count: 3, errorCount: 1, pendingCount: 1, wallMs: 150 });
  });

  it('reports an empty invocation honestly', () => {
    assert.deepEqual(summarizeToolCalls([]), { count: 0, errorCount: 0, pendingCount: 0, wallMs: 0 });
  });
});
