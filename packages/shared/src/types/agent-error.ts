/**
 * Agent error taxonomy — the shared vocabulary across all six failure faces.
 *
 * Why this file exists
 * --------------------
 * Before this, each layer spoke its own dialect: tools returned `ok | error | unknown`,
 * custody returned `verified | mismatch | insufficient`, the CLI emitted 17 reason codes,
 * and the carrier health machine used `quota | structural | transient`. None of them
 * translated into each other, so an error that started as "exit code 1" reached the run
 * ledger as the word `failed` and every piece of attribution was lost on the way up.
 *
 * This is a *dictionary*, not a brain. It carries no logic, opens no connections, and
 * changes no behaviour. Callers map their own vocabulary into `ErrorKind` and keep their
 * original code string alongside it, so nothing is destroyed by translation.
 *
 * Two axes, deliberately orthogonal
 * ---------------------------------
 *   layer — where it happened (admission, model, tool, peer, runtime, outcome)
 *   kind  — what to do about it
 *
 * The second axis is the one that generalises. `quota` means the same thing whether it
 * came from the model gateway or a tool provider; `structural` means the same thing
 * whether a binary is missing or an argv was rejected. If `kind` were split by layer
 * (`tool_error`, `model_error`), the two fields would say the same thing twice and the
 * type would earn nothing.
 */

/**
 * What to do about a failure. Every value maps to exactly one disposition (see
 * `DISPOSITIONS`), and no value is a synonym of another:
 *
 * - `transient`            try again; the same input may succeed
 * - `quota`                wait for a window, or drop to a cheaper carrier tier
 * - `structural`           the same input fails identically every time; retrying is waste
 * - `contract`             a precondition was violated; repair it, then retry once
 * - `side_effect_unknown`  an action may or may not have landed; probe before doing anything
 * - `semantic`             it ran to completion without the expected result
 * - `absent`               no signal at all (timeout, no output, no terminal event)
 * - `refused`              declined on purpose (user cancel, policy, superseded) — not a failure
 * - `unknown`              a signal arrived, but nothing can be concluded from it
 */
export type ErrorKind =
  | 'transient'
  | 'quota'
  | 'structural'
  | 'contract'
  | 'side_effect_unknown'
  | 'semantic'
  | 'absent'
  | 'refused'
  | 'unknown';

/** Which face of the system the failure came from. */
export type ErrorLayer = 'admission' | 'model' | 'tool' | 'peer' | 'runtime' | 'outcome';

/**
 * One classified failure.
 *
 * `code` is the *original* vocabulary of the originating layer, kept verbatim. It is what
 * makes this an index rather than a translation: `cliReasonCode: 'spawn_failed'` survives
 * as `code`, so a later investigation can still ask the precise question. Dropping it would
 * make the taxonomy lossy and would hide drift in the underlying layers.
 */
export interface AgentError {
  kind: ErrorKind;
  layer: ErrorLayer;
  /** Originating layer's own word for this failure. Never normalised away. */
  code: string;
  /** What was observed, in one line. Optional because not every caller has one. */
  evidence?: string;
}

/**
 * What a classifier is allowed to decide. Note there is no `retry` action here: deciding
 * *how many* times and *with what backoff* is the caller's policy, not the taxonomy's.
 * Keeping it out is what lets the retry policy evolve without touching this table.
 */
export interface ErrorDisposition {
  readonly retryable: boolean;
  /** Must confirm the side effect before any further action. */
  readonly probeRequired: boolean;
  /** Automatic handling cannot settle this; a human has to look. */
  readonly requiresHuman: boolean;
  /** Declined on purpose. Must stay out of success-rate denominators or they lie. */
  readonly notAFailure: boolean;
  /** One line, for logs and the attribution dashboard. */
  readonly note: string;
}

const DISPOSITIONS: Record<ErrorKind, ErrorDisposition> = {
  transient: {
    retryable: true,
    probeRequired: false,
    requiresHuman: false,
    notAFailure: false,
    note: 'same input may succeed; back off and retry',
  },
  quota: {
    retryable: false,
    probeRequired: false,
    requiresHuman: false,
    notAFailure: false,
    note: 'wait for the window to reset, or degrade to another tier',
  },
  structural: {
    retryable: false,
    probeRequired: false,
    requiresHuman: false,
    notAFailure: false,
    note: 'deterministic; retrying burns budget and proves nothing',
  },
  contract: {
    retryable: false,
    probeRequired: false,
    requiresHuman: false,
    notAFailure: false,
    note: 'a precondition was violated; repair the state, then retry once',
  },
  side_effect_unknown: {
    retryable: false,
    probeRequired: true,
    requiresHuman: false,
    notAFailure: false,
    note: 'the action may already have landed; probe before acting again',
  },
  semantic: {
    retryable: false,
    probeRequired: false,
    requiresHuman: false,
    notAFailure: false,
    note: 'ran to completion without the expected result; hand the evidence to the decision maker',
  },
  absent: {
    retryable: false,
    probeRequired: false,
    requiresHuman: true,
    notAFailure: false,
    note: 'no signal was received; cannot be read as success or failure',
  },
  refused: {
    retryable: false,
    probeRequired: false,
    requiresHuman: false,
    notAFailure: true,
    note: 'declined on purpose; keep it out of failure statistics',
  },
  unknown: {
    retryable: false,
    probeRequired: false,
    requiresHuman: true,
    notAFailure: false,
    note: 'a signal arrived but nothing follows from it',
  },
};

export function dispositionOf(kind: ErrorKind): ErrorDisposition {
  return DISPOSITIONS[kind];
}

/** Every kind, in the order they should be tried when reading a report. */
export const ERROR_KINDS: readonly ErrorKind[] = [
  'side_effect_unknown',
  'structural',
  'contract',
  'semantic',
  'quota',
  'transient',
  'absent',
  'refused',
  'unknown',
];

/**
 * True when a failure should count against the success rate.
 *
 * `refused` and `absent` both return false, for different reasons: a refusal is a decision
 * (the system did what it was told), and an absence is a hole in the evidence (there is
 * nothing to count yet). Folding either into "failed" is how dashboards start lying.
 */
export function countsAsFailure(kind: ErrorKind): boolean {
  const disposition = DISPOSITIONS[kind];
  return !disposition.notAFailure && kind !== 'absent';
}
