import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countsAsFailure, dispositionOf, ERROR_KINDS } from '@cat-cafe/shared';
import {
  fromCarrierClass,
  fromCliReason,
  fromCustodyVerdict,
  fromQueueReason,
  fromTimeout,
  fromToolOutcome,
} from '../dist/utils/agent-error-kind.js';

/**
 * The full union, restated here on purpose. If a new reason code lands in the shared
 * package and nobody adds it to this list, the exhaustive-mapping test below stops
 * covering it — so this list drifting is itself the symptom worth catching.
 */
const CLI_CODES = [
  'invalid_thinking_signature',
  'missing_rollout',
  'session_not_found',
  'model_not_found',
  'auth_failed',
  'quota_exceeded',
  'network_error',
  'invalid_config',
  'spawn_failed',
  'context_window_exceeded',
  'tool_call_parse_failed',
  'server_overloaded',
  'cli_response_timeout',
  'cli_stall_timeout',
  'silent_completion',
  'active_writer_recovery',
  'upstream_policy_reject',
  'incompatible_cli_arguments',
];

describe('agent error kind · CLI face', () => {
  it('maps every known reason code and keeps the original word', () => {
    for (const code of CLI_CODES) {
      const error = fromCliReason(code);
      assert.ok(error, `${code} must produce an error`);
      assert.equal(error.code, code, `${code} must survive translation`);
      assert.equal(error.layer, 'model');
      assert.ok(ERROR_KINDS.includes(error.kind), `${code} produced an unknown kind`);
    }
  });

  it('treats a rejected argv as structural, not transient', () => {
    // The same argv is rejected identically every time. Retrying is pure budget burn,
    // so this row must not be retryable.
    const error = fromCliReason('incompatible_cli_arguments');
    assert.equal(error.kind, 'structural');
    assert.equal(dispositionOf(error.kind).retryable, false);
  });

  it('treats a context overflow as repairable rather than fatal', () => {
    // The input is valid; the precondition (prompt must fit) is not. Shrinking the
    // context makes the same call succeed, which is what `contract` encodes.
    assert.equal(fromCliReason('context_window_exceeded').kind, 'contract');
  });

  it('keeps an upstream refusal out of the failure count', () => {
    const error = fromCliReason('upstream_policy_reject');
    assert.equal(error.kind, 'refused');
    assert.equal(countsAsFailure(error.kind), false);
  });

  it('treats a silent completion as absence, not success', () => {
    // Clean exit with no output is a hole in the evidence, not a pass.
    assert.equal(fromCliReason('silent_completion').kind, 'absent');
  });

  it('self-heals a stale session as transient', () => {
    assert.equal(fromCliReason('session_not_found').kind, 'transient');
    assert.equal(dispositionOf('transient').retryable, true);
  });

  it('returns null when there is no reason code', () => {
    assert.equal(fromCliReason(undefined), null);
    assert.equal(fromCliReason(null), null);
  });

  it('carries evidence through when given', () => {
    assert.equal(fromCliReason('spawn_failed', 'codex: ENOENT').evidence, 'codex: ENOENT');
  });
});

describe('agent error kind · queue face', () => {
  it('does not turn a completed entry into an error', () => {
    assert.equal(fromQueueReason('succeeded'), null);
  });

  it('counts a cancelled or superseded entry as a refusal, not a failure', () => {
    assert.equal(fromQueueReason('user_cancel').kind, 'refused');
    assert.equal(fromQueueReason('superseded').kind, 'refused');
    assert.equal(countsAsFailure('refused'), false);
  });

  it('refuses to guess when the queue only knows "it failed"', () => {
    // `system_failure` carries no cause. Calling it transient would authorise a retry
    // nobody justified.
    assert.equal(fromQueueReason('system_failure').kind, 'unknown');
    assert.equal(dispositionOf('unknown').retryable, false);
  });
});

describe('agent error kind · custody face', () => {
  it('does not flag a verified outcome', () => {
    assert.equal(fromCustodyVerdict('verified'), null);
  });

  it('treats a claim/evidence disagreement as a semantic error', () => {
    const error = fromCustodyVerdict('mismatch', 'claimed 3 files, diff shows 0');
    assert.equal(error.kind, 'semantic');
    assert.equal(error.layer, 'peer');
    assert.equal(error.evidence, 'claimed 3 files, diff shows 0');
  });

  it('treats missing evidence as absence', () => {
    assert.equal(fromCustodyVerdict('insufficient').kind, 'absent');
  });
});

describe('agent error kind · tool face', () => {
  it('lets a missing outcome win over every other signal', () => {
    // Even with an exit code present, an intent without an outcome means the call was
    // never confirmed. Acting again without probing may repeat a landed side effect.
    const error = fromToolOutcome({ status: 'error', exitCode: 1, outcomeMissing: true });
    assert.equal(error.kind, 'side_effect_unknown');
    assert.equal(dispositionOf(error.kind).probeRequired, true);
  });

  it('does not pretend to know why a call threw', () => {
    // A dropped connection and a bad argument want opposite treatment, and the status
    // alone cannot tell them apart.
    assert.equal(fromToolOutcome({ status: 'error', threw: true }).kind, 'unknown');
  });

  it('treats a non-zero exit as a semantic failure the caller can act on', () => {
    const error = fromToolOutcome({ status: 'error', exitCode: 2 });
    assert.equal(error.kind, 'semantic');
    assert.equal(error.code, 'exit_2');
  });

  it('does not classify exit 0 as a failure', () => {
    assert.equal(fromToolOutcome({ status: 'ok', exitCode: 0 }), null);
  });

  it('distinguishes an unknown status from a success', () => {
    assert.equal(fromToolOutcome({ status: 'unknown' }).kind, 'absent');
  });

  it('does not mutate its input', () => {
    const frozen = Object.freeze({ status: 'error', exitCode: 1 });
    assert.doesNotThrow(() => fromToolOutcome(frozen));
  });
});

describe('agent error kind · carrier face', () => {
  it('keeps the three existing classes unchanged', () => {
    assert.equal(fromCarrierClass('quota').kind, 'quota');
    assert.equal(fromCarrierClass('structural').kind, 'structural');
    assert.equal(fromCarrierClass('transient').kind, 'transient');
  });
});

describe('agent error kind · absence', () => {
  it('does not call a timeout transient until liveness is known', () => {
    // The work may still be running. Retrying a live task is how one action becomes two.
    const error = fromTimeout('invocation exceeded 600s');
    assert.equal(error.kind, 'absent');
    assert.equal(dispositionOf(error.kind).retryable, false);
    assert.equal(error.evidence, 'invocation exceeded 600s');
  });
});

describe('agent error kind · disposition table', () => {
  it('covers every kind with a complete disposition', () => {
    for (const kind of ERROR_KINDS) {
      const disposition = dispositionOf(kind);
      assert.equal(typeof disposition.retryable, 'boolean', `${kind}.retryable`);
      assert.equal(typeof disposition.probeRequired, 'boolean', `${kind}.probeRequired`);
      assert.equal(typeof disposition.requiresHuman, 'boolean', `${kind}.requiresHuman`);
      assert.equal(typeof disposition.notAFailure, 'boolean', `${kind}.notAFailure`);
      assert.ok(disposition.note.length > 0, `${kind} needs a note`);
    }
  });

  it('never allows a blind retry of an unconfirmed side effect', () => {
    assert.equal(dispositionOf('side_effect_unknown').retryable, false);
    assert.equal(dispositionOf('side_effect_unknown').probeRequired, true);
  });

  it('does not let an absence count as a failure', () => {
    assert.equal(countsAsFailure('absent'), false);
  });

  it('counts the kinds that are genuinely somebody failing', () => {
    for (const kind of ['transient', 'quota', 'structural', 'contract', 'semantic', 'unknown']) {
      assert.equal(countsAsFailure(kind), true, `${kind} must count`);
    }
  });

  it('is stable across repeated reads', () => {
    assert.deepEqual(dispositionOf('semantic'), dispositionOf('semantic'));
  });
});
