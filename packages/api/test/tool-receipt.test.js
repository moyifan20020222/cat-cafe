// @invariant a pending tool call is never reported as succeeded
// @tier smoke
// @covers packages/api/src/domains/memory
// @mutation packages/api/dist/domains/memory/tool-receipt.js :: return { state: invocationClosed ? 'orphaned' : 'pending', statusSource: 'none' }; :: return { state: 'succeeded', statusSource: 'none' };

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  dispositionOf,
  isSettledToolState,
  isUnresolvedToolState,
  summarizeToolReceipts,
  TOOL_DECLINE_REASONS,
  TOOL_EXECUTION_STATES,
  TOOL_RECEIPT_STATUS_SOURCES,
} from '@cat-cafe/shared';
import { extractToolCalls } from '../dist/domains/memory/eval-tool-extract.js';
import { deriveToolReceipts } from '../dist/domains/memory/tool-receipt.js';
import { fromToolReceiptState } from '../dist/utils/agent-error-kind.js';

/**
 * A transcript is two events per call. Building them by hand keeps each test
 * asserting on the exact field that decides the state, instead of on a fixture
 * whose shape someone has to reverse-engineer later.
 */
function useEvent(eventNo, toolName, options = {}) {
  return {
    eventNo,
    ...(options.t === undefined ? {} : { t: options.t }),
    event: {
      type: 'tool_use',
      toolName,
      ...(options.id === undefined ? {} : { toolUseId: options.id }),
      ...(options.input === undefined ? {} : { toolInput: options.input }),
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
      ...(options.isError === undefined ? {} : { is_error: options.isError }),
      ...(options.errorCode === undefined ? {} : { toolResultErrorCode: options.errorCode }),
      content: options.content ?? 'done',
    },
  };
}

function receiptsFor(events, options = {}) {
  return deriveToolReceipts(extractToolCalls(events), {
    invocationClosed: options.closed ?? true,
  });
}

describe('F303 tool receipt · state derivation', () => {
  it('records a reported success as reported, not assumed', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash'), resultEvent(2, { status: 'ok' })]);
    assert.equal(receipt.state, 'succeeded');
    assert.equal(receipt.statusSource, 'reported');
  });

  it('records a reported failure as failed', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash'), resultEvent(2, { status: 'error' })]);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.statusSource, 'reported');
  });

  it('treats is_error as a failure even without a status word', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash'), resultEvent(2, { isError: true })]);
    assert.equal(receipt.state, 'failed');
  });

  it('keeps an explicit "unknown" out of both success and failure', () => {
    // This is the whole point of the extra states: the provider answered, and
    // the answer was "no verdict". Folding it either way is a guess.
    const [receipt] = receiptsFor([useEvent(1, 'Bash'), resultEvent(2, { status: 'unknown' })]);
    assert.equal(receipt.state, 'indeterminate');
    assert.equal(receipt.statusSource, 'reported');
  });

  it('marks a silent provider as assumed rather than reported', () => {
    // F302 counts "no status" as ok so its ledger does not cry wolf. The receipt
    // keeps that decision but labels it, so it can be counted separately.
    const [receipt] = receiptsFor([useEvent(1, 'Bash'), resultEvent(2)]);
    assert.equal(receipt.state, 'succeeded');
    assert.equal(receipt.statusSource, 'assumed');
  });

  it('calls an unresolved call pending while the invocation may still finish', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash')], { closed: false });
    assert.equal(receipt.state, 'pending');
    assert.equal(receipt.statusSource, 'none');
  });

  it('calls an unresolved call orphaned once the invocation is closed', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash')], { closed: true });
    assert.equal(receipt.state, 'orphaned');
    assert.equal(receipt.outcomeEventNo, null);
  });

  it('does not turn a still-running call into a failure', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash')], { closed: false });
    assert.equal(fromToolReceiptState(receipt.state), null);
  });
});

describe('F303 tool receipt · declined', () => {
  // The provider files a refused call under `error` because it has no better
  // word. The host code says the call never ran at all — which is a different
  // fact, and the one a caller needs before retrying.
  it('reports a grounded user rejection as declined, not failed', () => {
    const [receipt] = receiptsFor([
      useEvent(1, 'mcp:codex_apps/github_create_issue'),
      resultEvent(2, { status: 'error', errorCode: 'user_rejected' }),
    ]);
    assert.equal(receipt.state, 'declined');
    assert.equal(receipt.statusSource, 'reported');
    assert.equal(receipt.declineReason, 'user_rejected');
  });

  it('keeps the reason, because a missing surface is not a person saying no', () => {
    const [receipt] = receiptsFor([
      useEvent(1, 'mcp:codex_apps/github_create_issue'),
      resultEvent(2, { status: 'error', errorCode: 'confirmation_unavailable' }),
    ]);
    assert.equal(receipt.state, 'declined');
    assert.equal(receipt.declineReason, 'confirmation_unavailable');
  });

  it('lets a grounded refusal outrank a contradictory success status', () => {
    // The code is grounded in host capability; the status is the provider's
    // coarse word. When they disagree, the specific fact wins — but the pair
    // still points at real evidence, so this is not a guess.
    const [receipt] = receiptsFor([
      useEvent(1, 'mcp:codex_apps/github_create_issue'),
      resultEvent(2, { status: 'ok', errorCode: 'user_rejected' }),
    ]);
    assert.equal(receipt.state, 'declined');
  });

  it('refuses to invent a decline from free text', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash'), resultEvent(2, { status: 'error', content: 'user rejected' })]);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.declineReason, null);
  });

  it('leaves declineReason null on every state but declined', () => {
    const receipts = receiptsFor([
      useEvent(1, 'A'),
      resultEvent(2, { status: 'ok' }),
      useEvent(3, 'B'),
      resultEvent(4, { status: 'error' }),
    ]);
    assert.deepEqual(
      receipts.map((receipt) => receipt.declineReason),
      [null, null],
    );
  });

  it('counts as settled, because nothing else is coming', () => {
    const [receipt] = receiptsFor([
      useEvent(1, 'mcp:codex_apps/github_create_issue'),
      resultEvent(2, { status: 'error', errorCode: 'user_rejected' }),
    ]);
    assert.equal(isSettledToolState(receipt.state), true);
    assert.equal(isUnresolvedToolState(receipt.state), false);
  });

  it('maps a person declining to refused, which stays out of failure rates', () => {
    const error = fromToolReceiptState('declined', undefined, 'user_rejected');
    assert.equal(error.kind, 'refused');
    assert.equal(error.code, 'user_rejected');
    assert.equal(dispositionOf(error.kind).notAFailure, true);
  });

  it('maps a missing confirmation surface to contract, not to a refusal', () => {
    // Nobody decided anything here. The precondition (a surface that can ask)
    // is missing; give the host one and the same call can proceed.
    const error = fromToolReceiptState('declined', undefined, 'confirmation_unavailable');
    assert.equal(error.kind, 'contract');
    assert.equal(error.code, 'confirmation_unavailable');
    assert.equal(dispositionOf(error.kind).notAFailure, false);
  });

  it('reports a decline with no provenance as unknown instead of guessing', () => {
    const error = fromToolReceiptState('declined');
    assert.equal(error.kind, 'unknown');
    assert.match(error.evidence, /no provenance/);
  });
});

describe('F303 tool receipt · pairing and pointers', () => {
  it('pairs out-of-order results by provider id', () => {
    const receipts = receiptsFor([
      useEvent(1, 'Read', { id: 'a' }),
      useEvent(2, 'Bash', { id: 'b' }),
      resultEvent(3, { id: 'b', status: 'error' }),
      resultEvent(4, { id: 'a', status: 'ok' }),
    ]);
    const byName = new Map(receipts.map((receipt) => [receipt.toolName, receipt]));
    assert.equal(byName.get('Read').state, 'succeeded');
    assert.equal(byName.get('Bash').state, 'failed');
  });

  it('falls back to first-in-first-out when the provider reports no ids', () => {
    const receipts = receiptsFor([
      useEvent(1, 'Bash'),
      useEvent(2, 'Bash'),
      resultEvent(3, { status: 'ok' }),
      resultEvent(4, { status: 'error' }),
    ]);
    assert.equal(receipts[0].state, 'succeeded');
    assert.equal(receipts[1].state, 'failed');
  });

  it('points at both events and never at the result body', () => {
    const [receipt] = receiptsFor([
      useEvent(7, 'Bash', { input: { command: 'ls' } }),
      resultEvent(9, { status: 'ok', content: 'a'.repeat(40) }),
    ]);
    assert.equal(receipt.intentEventNo, 7);
    assert.equal(receipt.outcomeEventNo, 9);
    assert.equal(receipt.resultChars, 40);
    assert.ok(receipt.argsHash.startsWith('sha256:'));
    // A receipt is an index. Copying the body would make it a second truth.
    assert.equal('content' in receipt, false);
  });

  it('measures duration when both timestamps survive', () => {
    const [receipt] = receiptsFor([useEvent(1, 'Bash', { t: 1000 }), resultEvent(2, { t: 1750, status: 'ok' })]);
    assert.equal(receipt.ms, 750);
  });
});

describe('F303 tool receipt · summary', () => {
  it('counts unresolved, failed, indeterminate and assumed separately', () => {
    const receipts = receiptsFor([
      useEvent(1, 'A'),
      resultEvent(2, { status: 'ok' }),
      useEvent(3, 'B'),
      resultEvent(4, { status: 'error' }),
      useEvent(5, 'C'),
      resultEvent(6, { status: 'unknown' }),
      useEvent(7, 'D'),
      resultEvent(8),
      useEvent(9, 'E'),
    ]);
    const summary = summarizeToolReceipts(receipts);
    assert.deepEqual(summary, {
      total: 5,
      settled: 4,
      unresolved: 1,
      failed: 1,
      declined: 0,
      indeterminate: 1,
      assumed: 1,
      overBudget: 0,
      // No liveness judgement ran, so nothing can be stalled — 0 here means
      // "not judged", which is why the CLI prints `off` instead.
      stalled: 0,
      unsignalled: 0,
    });
  });

  it('counts a declined call as declined, never as failed', () => {
    const receipts = receiptsFor([
      useEvent(1, 'mcp:codex_apps/github_create_issue'),
      resultEvent(2, { status: 'error', errorCode: 'user_rejected' }),
    ]);
    const summary = summarizeToolReceipts(receipts);
    assert.equal(summary.declined, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.settled, 1);
  });

  it('separates settled from unresolved without overlap', () => {
    for (const state of TOOL_EXECUTION_STATES) {
      assert.equal(
        isSettledToolState(state) && isUnresolvedToolState(state),
        false,
        `${state} must not be both settled and unresolved`,
      );
      assert.equal(isSettledToolState(state) || isUnresolvedToolState(state), true, `${state} must be one of the two`);
    }
  });
});

describe('F303 tool receipt · disposition mapping', () => {
  it('has a disposition for every state and no dead state', () => {
    for (const state of TOOL_EXECUTION_STATES) {
      const error = fromToolReceiptState(state);
      if (state === 'succeeded' || state === 'pending') {
        assert.equal(error, null, `${state} must not be an error`);
        continue;
      }
      assert.ok(error, `${state} must map to an error`);
      assert.equal(error.layer, 'tool');
      assert.equal(error.code, state, 'the state word must survive as the code');
    }
  });

  it('authorises a probe, never a retry, for an orphaned call', () => {
    const error = fromToolReceiptState('orphaned');
    assert.equal(error.kind, 'side_effect_unknown');
  });

  it('treats a failed call as evidence for the model, not a human escalation', () => {
    assert.equal(fromToolReceiptState('failed').kind, 'semantic');
  });

  it('carries evidence through when given', () => {
    assert.equal(fromToolReceiptState('orphaned', 'no result after e42').evidence, 'no result after e42');
  });

  it('knows every status source', () => {
    assert.deepEqual([...TOOL_RECEIPT_STATUS_SOURCES], ['reported', 'assumed', 'none']);
  });

  it('knows every grounded decline reason and nothing else', () => {
    // Only a host that owns an approval surface can emit these. Adding a third
    // value means somebody found a new grounded producer, not a new guess.
    assert.deepEqual([...TOOL_DECLINE_REASONS], ['user_rejected', 'confirmation_unavailable']);
  });
});

describe('F303 tool receipt · no F302 regression', () => {
  it('still counts a silent provider as ok in the ledger extractor', () => {
    // The receipt adds a distinction; it must not change what the run ledger
    // already decided, or the two views of the same transcript disagree.
    const [call] = extractToolCalls([useEvent(1, 'Bash'), resultEvent(2)]);
    assert.equal(call.status, 'ok');
    assert.equal(call.outcomeSignal, 'none');
  });

  it('still keeps an unknown provider status out of the error count', () => {
    const [call] = extractToolCalls([useEvent(1, 'Bash'), resultEvent(2, { status: 'unknown' })]);
    assert.equal(call.status, 'ok');
    assert.equal(call.outcomeSignal, 'unknown');
  });
});
