/**
 * Layer-specific vocabularies → shared `ErrorKind`.
 *
 * This module is a mapping table, nothing more. Every function here is pure: same input,
 * same output, no I/O, no mutation of the caller's object. Nothing in the codebase changes
 * behaviour because this file exists — it only lets a failure that originated as
 * `cliReasonCode: 'spawn_failed'` still be recognisable as `structural` three layers up,
 * while the original code string survives in `AgentError.code`.
 *
 * Every table below is typed as a full `Record<Source, ErrorKind>` on purpose. When a new
 * CLI reason code is added to the shared union, TypeScript refuses to compile until someone
 * decides which disposition it deserves. That is the whole anti-drift mechanism: the
 * compiler asks the question, not a code reviewer six months later.
 */

import type {
  AgentError,
  CliErrorReasonCode,
  ErrorKind,
  ToolDeclineReason,
  ToolExecutionState,
  ToolReceiptBudget,
  ToolReceiptLiveness,
} from '@cat-cafe/shared';
import type { QueueEntryTerminalReason } from '../domains/cats/services/agents/invocation/queue-entry-settlement.js';
import type { FailureClass } from '../domains/cats/services/agents/providers/carrier-health.js';

// ---------------------------------------------------------------------------
// CLI / model face
// ---------------------------------------------------------------------------

/**
 * Notes on the non-obvious rows:
 *
 * - `session_not_found` is `transient`, not `structural`: the CLI's session store was
 *   rebuilt but our registry still holds the old id. Dropping the id and re-running works,
 *   and that is exactly what the Path A self-heal already does.
 * - `context_window_exceeded` is `contract`, not `structural`: the input is fine, the
 *   *precondition* (the prompt must fit) is violated. Shrink the context and the same call
 *   succeeds — which is what `contract` means everywhere else in this file.
 * - `active_writer_recovery` is `contract`: two writers contend for the same session and one
 *   has to yield. Repair the ownership state, then retry.
 * - `upstream_policy_reject` is `refused`, not a failure: the provider declined on purpose.
 *   Retrying cannot help and folding it into "failed" inflates the error rate with something
 *   nobody can fix.
 * - `incompatible_cli_arguments` is `structural` and the code comment on the union says so
 *   explicitly — the same argv is rejected identically every time.
 */
const CLI_KIND: Record<CliErrorReasonCode, ErrorKind> = {
  invalid_thinking_signature: 'structural',
  missing_rollout: 'structural',
  session_not_found: 'transient',
  model_not_found: 'structural',
  auth_failed: 'structural',
  quota_exceeded: 'quota',
  network_error: 'transient',
  invalid_config: 'structural',
  spawn_failed: 'structural',
  context_window_exceeded: 'contract',
  tool_call_parse_failed: 'transient',
  server_overloaded: 'transient',
  cli_response_timeout: 'transient',
  cli_stall_timeout: 'transient',
  silent_completion: 'absent',
  active_writer_recovery: 'contract',
  upstream_policy_reject: 'refused',
  incompatible_cli_arguments: 'structural',
};

export function fromCliReason(code: CliErrorReasonCode | undefined | null, evidence?: string): AgentError | null {
  if (!code) return null;
  return { kind: CLI_KIND[code], layer: 'model', code, ...(evidence ? { evidence } : {}) };
}

// ---------------------------------------------------------------------------
// Queue / invocation face
// ---------------------------------------------------------------------------

/**
 * `system_failure` maps to `unknown` rather than a guess. The queue only knows that the
 * attempt failed; the reason lives one layer down and has not been carried up. Calling it
 * `transient` would silently authorise a retry that nobody justified.
 *
 * `superseded` and `user_cancel` are `refused`: work that was called off is not work that
 * failed, and counting it as such is how a success rate drifts below reality.
 */
const QUEUE_KIND: Record<QueueEntryTerminalReason, ErrorKind | null> = {
  succeeded: null,
  user_cancel: 'refused',
  superseded: 'refused',
  system_failure: 'unknown',
};

export function fromQueueReason(reason: QueueEntryTerminalReason, evidence?: string): AgentError | null {
  const kind = QUEUE_KIND[reason];
  if (!kind) return null;
  return { kind, layer: 'peer', code: reason, ...(evidence ? { evidence } : {}) };
}

// ---------------------------------------------------------------------------
// Custody / collaboration face
// ---------------------------------------------------------------------------

/**
 * The verdict vocabulary that custody already emits. It appears on several state machines
 * (`ActionCompletionTruthVerdict`, `LocalReviewEvidenceResolution`, …) with the same three
 * values and the same meaning, so one mapping covers all of them.
 *
 * - `mismatch`    the claim and the evidence disagree → `semantic`
 * - `insufficient` there is not enough evidence to decide → `absent`
 *
 * Neither is `contract`: the precondition was met, the *proof* was not.
 */
export type CustodyVerdict = 'verified' | 'mismatch' | 'insufficient';

const CUSTODY_KIND: Record<CustodyVerdict, ErrorKind | null> = {
  verified: null,
  mismatch: 'semantic',
  insufficient: 'absent',
};

export function fromCustodyVerdict(verdict: CustodyVerdict, evidence?: string): AgentError | null {
  const kind = CUSTODY_KIND[verdict];
  if (!kind) return null;
  return { kind, layer: 'peer', code: verdict, ...(evidence ? { evidence } : {}) };
}

// ---------------------------------------------------------------------------
// Tool face
// ---------------------------------------------------------------------------

export interface ToolOutcomeInput {
  status: 'ok' | 'error' | 'unknown';
  /** Present when the process exited. Absent when it was killed or never started. */
  exitCode?: number | null;
  /** The call threw before producing any result. */
  threw?: boolean;
  /**
   * An intent row exists but no outcome row does — the call started and never came back.
   * This is the state that must never be treated as a plain failure: the side effect may
   * already have landed.
   */
  outcomeMissing?: boolean;
}

/**
 * Tool failures are the least classifiable inputs in the system, and this function is
 * deliberately conservative about it.
 *
 * `threw` maps to `unknown`, not `transient`: an exception could be a dropped connection or
 * a bad argument, and those want opposite treatment. A caller that knows which one it was
 * should pass the precise kind instead of relying on this guess.
 *
 * A non-zero exit code maps to `semantic` — the command ran and did not succeed, and the
 * stderr is evidence the caller can act on. It is not `structural`, because re-running after
 * a fix usually works.
 */
export function fromToolOutcome(input: ToolOutcomeInput, evidence?: string): AgentError | null {
  if (input.outcomeMissing) {
    return {
      kind: 'side_effect_unknown',
      layer: 'tool',
      code: 'outcome_missing',
      evidence: evidence ?? 'an intent was recorded but no outcome followed',
    };
  }
  if (input.threw) {
    return { kind: 'unknown', layer: 'tool', code: 'threw', ...(evidence ? { evidence } : {}) };
  }
  if (input.status === 'ok') return null;
  if (input.status === 'unknown') {
    return { kind: 'absent', layer: 'tool', code: 'unknown', ...(evidence ? { evidence } : {}) };
  }
  if (typeof input.exitCode === 'number' && input.exitCode !== 0) {
    return {
      kind: 'semantic',
      layer: 'tool',
      code: `exit_${input.exitCode}`,
      ...(evidence ? { evidence } : {}),
    };
  }
  return { kind: 'unknown', layer: 'tool', code: 'error', ...(evidence ? { evidence } : {}) };
}

/**
 * F303: the receipt's states, reduced to a disposition.
 *
 * This is the finer-grained sibling of `fromToolOutcome`. The older function
 * takes whatever a single event happened to say; this one takes the state that
 * survived pairing intent with outcome, which is the only point at which
 * "orphaned" is knowable at all.
 *
 * `pending` maps to null on purpose. A call that is still running is not a
 * failure, and giving it a kind would let a retry policy act on work in flight.
 * The one exception is a call that has outlived its own per-tool budget: that
 * is `absent`, because liveness is now unknown and the next move is a probe,
 * not another wait. Note the budget changes the *disposition*, never the state —
 * "slower than its peers" is not the same claim as "did not return".
 *
 * A stalled call is the stronger version of that exception and is checked
 * first. The budget says "slower than its peers"; a stall says "it stopped
 * talking", which is a fact about this call rather than a comparison. Both
 * land on `absent`, because neither proves the side effect did not land.
 *
 * `declined` is not one thing. A person saying no is `refused` — a decision,
 * which must stay out of failure denominators. A host with no confirmation
 * surface is `contract` — nobody decided anything, a precondition is missing,
 * and the same call works once the host can ask. That split lives in
 * `DECLINE_KIND` rather than in the state name, because both are the same fact
 * about execution ("it never ran") and the difference is provenance.
 */
const RECEIPT_STATE_KIND: Record<ToolExecutionState, ErrorKind | null> = {
  pending: null,
  succeeded: null,
  failed: 'semantic',
  declined: 'refused',
  indeterminate: 'unknown',
  orphaned: 'side_effect_unknown',
};

const DECLINE_KIND: Record<ToolDeclineReason, ErrorKind> = {
  user_rejected: 'refused',
  confirmation_unavailable: 'contract',
};

/**
 * Two observations reach `stalled`, and they are not the same news: a call that
 * spoke and then stopped, and a tool known to speak that never did. The next
 * move is identical, but whoever reads the receipt needs to know which one they
 * are looking at.
 */
function stallEvidence(liveness: ToolReceiptLiveness, quiet: number | null): string {
  return liveness.silenceMs !== null
    ? `no progress for ${quiet}ms from a channel that reports progress`
    : `no progress in ${quiet}ms from a tool seen to report progress before`;
}

export function fromToolReceiptState(
  state: ToolExecutionState,
  evidence?: string,
  declineReason?: ToolDeclineReason | null,
  budget?: ToolReceiptBudget | null,
  liveness?: ToolReceiptLiveness | null,
): AgentError | null {
  if (state === 'pending' && liveness?.stalled) {
    // The channel promises progress and stopped speaking. This outranks the
    // budget: an overrun on a tool that is still talking is a slow tool, an
    // overrun on one that has gone silent is a hang. Both are `absent` — the
    // work may still be running — but only this one justifies stopping the wait
    // to go look.
    //
    // Two shapes reach here, and they are different observations: a call that
    // spoke and then stopped, and a trusted tool that never spoke at all. The
    // evidence says which, because the next move differs.
    const quiet = liveness.silenceMs ?? liveness.sinceStartMs;
    return {
      kind: 'absent',
      layer: 'tool',
      code: 'stalled',
      evidence: evidence ?? stallEvidence(liveness, quiet),
    };
  }
  if (state === 'pending' && budget?.exceeded) {
    // Still open, but no longer within anything this tool has ever needed.
    // `absent` and not `transient`: nothing says a retry would work, and the
    // work may still be running. Probing first is the only safe move.
    return {
      kind: 'absent',
      layer: 'tool',
      code: 'budget_exceeded',
      evidence: evidence ?? `open for ${budget.elapsedMs}ms against a ${budget.limitMs}ms budget`,
    };
  }
  if (state === 'declined') {
    // Without provenance, "on purpose" is a guess — and guessing here would
    // either excuse a blocked write as a decision or blame a person who was
    // never asked. Report the hole instead.
    if (!declineReason) {
      return {
        kind: 'unknown',
        layer: 'tool',
        code: 'declined',
        evidence: evidence ?? 'a decline was recorded with no provenance code',
      };
    }
    return {
      kind: DECLINE_KIND[declineReason],
      layer: 'tool',
      code: declineReason,
      ...(evidence ? { evidence } : {}),
    };
  }
  const kind = RECEIPT_STATE_KIND[state];
  if (!kind) return null;
  return { kind, layer: 'tool', code: state, ...(evidence ? { evidence } : {}) };
}

// ---------------------------------------------------------------------------
// Carrier face
// ---------------------------------------------------------------------------

/**
 * The one layer that already got this right (F198 D1). Its three classes are a strict subset
 * of `ErrorKind`, so the mapping is an identity and is kept only so callers never have to
 * remember that.
 */
const CARRIER_KIND: Record<FailureClass, ErrorKind> = {
  quota: 'quota',
  structural: 'structural',
  transient: 'transient',
};

export function fromCarrierClass(cls: FailureClass, evidence?: string): AgentError {
  return { kind: CARRIER_KIND[cls], layer: 'model', code: cls, ...(evidence ? { evidence } : {}) };
}

// ---------------------------------------------------------------------------
// Absence
// ---------------------------------------------------------------------------

/**
 * A timeout is not `transient` by default. `transient` asserts that the same input may
 * succeed, but a timeout says nothing about the input — the work might still be running, or
 * it might have finished without writing an outcome. Until liveness is known, `absent` is
 * the only honest answer, and it is the one that keeps the caller from retrying a live task.
 */
export function fromTimeout(what: string): AgentError {
  return { kind: 'absent', layer: 'runtime', code: 'timeout', evidence: what };
}
