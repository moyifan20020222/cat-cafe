/**
 * F302 Phase B — eval cases: the "what should have happened" half of the plane.
 *
 * The run ledger answers *what happened*. A case adds the one thing a ledger can
 * never contain: the expectation. Without it, `status = 'succeeded'` is the only
 * verdict available, and a run that silently returned the wrong thing scores
 * exactly the same as one that did its job.
 *
 * Two rules this module enforces by construction:
 *
 * 1. **A case is frozen from a real incident, never invented.** `source.ref`
 *    points at the invocation it came from, so every case can be walked back to
 *    a transcript. A hand-written hypothetical has no provenance and quietly
 *    drifts away from what the agent actually does.
 *
 * 2. **Expectations are intent, not observation.** `observed` records what the
 *    frozen run did; scorers must never read it. Freezing a case from its own
 *    output would produce a test that can only ever pass — the single most
 *    expensive kind of green.
 *
 * `kind` separates the two things people actually collect:
 * - `bad-case` — a regression guard. It went wrong once; it must not again.
 * - `baseline` — a normal run whose behaviour we do not want to disturb.
 * Keeping them apart lets a report say "the regression is red" instead of
 * drowning it in ordinary samples.
 */

import { createHash } from 'node:crypto';
import type { EvalRunStatus, EvalRunToolPhase } from './EvalRunStore.js';

export type EvalCaseKind = 'bad-case' | 'baseline';
export type EvalCaseSplit = 'dev' | 'holdout';

/** All assertions are structural: numbers the ledger already holds, no LLM involved. */
export type EvalAssertion =
  | { type: 'status'; in: readonly EvalRunStatus[] }
  | { type: 'tool-called'; name: string; atLeast: number; phase: EvalRunToolPhase }
  | { type: 'no-tool'; name: string; phase: EvalRunToolPhase; reason?: string }
  | { type: 'max-tool-count'; value: number; phase: EvalRunToolPhase }
  | { type: 'max-repeats'; name: string; value: number }
  | { type: 'no-tool-errors' }
  | { type: 'tool-order'; before: string; after: string; phase: EvalRunToolPhase }
  | { type: 'max-input-tokens'; value: number }
  | { type: 'max-cost-usd'; value: number }
  | { type: 'max-duration-ms'; value: number };

export type EvalAssertionType = EvalAssertion['type'];

export const ASSERTION_TYPES: readonly EvalAssertionType[] = [
  'status',
  'tool-called',
  'no-tool',
  'max-tool-count',
  'max-repeats',
  'no-tool-errors',
  'tool-order',
  'max-input-tokens',
  'max-cost-usd',
  'max-duration-ms',
];

export interface EvalCaseSource {
  kind: 'incident' | 'sample';
  /** Invocation id the case was frozen from. Unprovable cases are refused. */
  ref: string;
  frozenAt?: string;
  /** Fixture path relative to the dataset directory; absent when nothing was archived. */
  fixture?: string;
}

/**
 * What the frozen run actually did. Documentation only — `scoreCase` must ignore
 * it. It exists so a reviewer can see whether the expectation is plausible
 * without opening the transcript.
 */
export interface EvalCaseObserved {
  status?: EvalRunStatus;
  durationMs?: number | null;
  toolSequence?: readonly string[];
  inputTokens?: number | null;
  costUsd?: number | null;
  terminalReason?: string | null;
}

/** Optional human owner + a link back to the issue/SOP the expectation encodes. */
export interface EvalCaseAuthority {
  owner?: string;
  rationale?: string;
}

export interface EvalCase {
  caseId: string;
  version: number;
  kind: EvalCaseKind;
  split: EvalCaseSplit;
  title: string;
  source: EvalCaseSource;
  observed?: EvalCaseObserved;
  authority?: EvalCaseAuthority;
  expectation: { assertions: readonly EvalAssertion[] };
}

export class EvalCaseError extends Error {
  readonly issues: readonly string[];
  constructor(message: string, issues: readonly string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join('; ')}` : message);
    this.name = 'EvalCaseError';
    this.issues = issues;
  }
}

const CASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Stable identity of a case *set*.
 *
 * Version participates: editing an assertion list without bumping `version`
 * would otherwise leave two different tests sharing one hash, and two
 * experiments would look comparable when they are not.
 */
export function caseSetHash(cases: readonly EvalCase[]): string {
  const keys = cases.map((entry) => `${entry.caseId}@${entry.version}`).sort();
  return createHash('sha256').update(keys.join('\n')).digest('hex');
}

export function caseKey(entry: EvalCase): string {
  return `${entry.caseId}@${entry.version}`;
}

export interface ParseCaseResult {
  ok: boolean;
  case?: EvalCase;
  issues: string[];
}

/**
 * Normalize + validate one parsed YAML document.
 *
 * Returns issues instead of throwing so the loader can report *every* broken
 * case in one pass — fixing a dataset one error per run is how people stop
 * maintaining it.
 */
export function parseCase(raw: unknown): ParseCaseResult {
  const issues: string[] = [];
  if (!isRecord(raw)) return { ok: false, issues: ['case must be a mapping'] };

  const caseId = typeof raw.caseId === 'string' ? raw.caseId.trim() : '';
  if (!caseId) issues.push('caseId is required');
  else if (!CASE_ID_PATTERN.test(caseId)) issues.push(`caseId "${caseId}" must match ${CASE_ID_PATTERN}`);

  const version = typeof raw.version === 'number' ? raw.version : Number.NaN;
  if (!Number.isInteger(version) || version < 1) issues.push('version must be an integer >= 1');

  const kind = raw.kind === undefined ? 'bad-case' : raw.kind;
  if (kind !== 'bad-case' && kind !== 'baseline') issues.push('kind must be bad-case or baseline');

  const split = raw.split === undefined ? 'dev' : raw.split;
  if (split !== 'dev' && split !== 'holdout') issues.push('split must be dev or holdout');

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) issues.push('title is required (one line describing the behaviour under test)');

  const source = parseSource(raw.source, issues);
  const authority = parseAuthority(raw.authority, issues);
  const observed = parseObserved(raw.observed, issues);
  const assertions = parseAssertions(raw.expectation, issues);

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    issues: [],
    case: {
      caseId,
      version,
      kind: kind as EvalCaseKind,
      split: split as EvalCaseSplit,
      title,
      source: source as EvalCaseSource,
      ...(authority !== undefined ? { authority } : {}),
      ...(observed !== undefined ? { observed } : {}),
      expectation: { assertions },
    },
  };
}

/** Optional human owner + a link back to the issue/SOP the expectation encodes. */
function parseAuthority(raw: unknown, issues: string[]): EvalCaseAuthority | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    issues.push('authority must be a mapping');
    return undefined;
  }
  const out: EvalCaseAuthority = {};
  if (raw.owner !== undefined) {
    if (typeof raw.owner !== 'string' || raw.owner.trim() === '') issues.push('authority.owner must be a string');
    else out.owner = raw.owner.trim();
  }
  if (raw.rationale !== undefined) {
    if (typeof raw.rationale !== 'string') issues.push('authority.rationale must be a string');
    else out.rationale = raw.rationale.trim();
  }
  return out;
}

function parseSource(raw: unknown, issues: string[]): EvalCaseSource | undefined {
  if (!isRecord(raw)) {
    issues.push('source is required (a case without provenance cannot be audited)');
    return undefined;
  }
  const kind = raw.kind ?? 'incident';
  if (kind !== 'incident' && kind !== 'sample') issues.push('source.kind must be incident or sample');
  const ref = typeof raw.ref === 'string' ? raw.ref.trim() : '';
  if (!ref) issues.push('source.ref is required (the invocation this case was frozen from)');
  const out: EvalCaseSource = { kind: kind as 'incident' | 'sample', ref };
  if (typeof raw.frozenAt === 'string') out.frozenAt = raw.frozenAt;
  if (typeof raw.fixture === 'string' && raw.fixture.trim() !== '') out.fixture = raw.fixture.trim();
  return out;
}

function parseObserved(raw: unknown, issues: string[]): EvalCaseObserved | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    issues.push('observed must be a mapping');
    return undefined;
  }
  const out: EvalCaseObserved = {};
  if (raw.status !== undefined) {
    if (!STATUSES.includes(raw.status as EvalRunStatus)) issues.push('observed.status is not a known run status');
    else out.status = raw.status as EvalRunStatus;
  }
  copyNullableNumber(raw.durationMs, 'observed.durationMs', issues, (v) => (out.durationMs = v));
  copyNullableNumber(raw.inputTokens, 'observed.inputTokens', issues, (v) => (out.inputTokens = v));
  copyNullableNumber(raw.costUsd, 'observed.costUsd', issues, (v) => (out.costUsd = v));
  if (raw.toolSequence !== undefined) {
    if (!Array.isArray(raw.toolSequence) || raw.toolSequence.some((n) => typeof n !== 'string')) {
      issues.push('observed.toolSequence must be an array of tool names');
    } else {
      out.toolSequence = raw.toolSequence as string[];
    }
  }
  if (raw.terminalReason !== undefined) {
    if (raw.terminalReason !== null && typeof raw.terminalReason !== 'string') {
      issues.push('observed.terminalReason must be a string or null');
    } else {
      out.terminalReason = raw.terminalReason as string | null;
    }
  }
  return out;
}

const STATUSES: readonly EvalRunStatus[] = ['running', 'succeeded', 'failed', 'canceled', 'canceled_by_user'];

function copyNullableNumber(
  raw: unknown,
  field: string,
  issues: string[],
  assign: (value: number | null) => void,
): void {
  if (raw === undefined) return;
  if (raw === null) {
    assign(null);
    return;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    issues.push(`${field} must be a number or null`);
    return;
  }
  assign(raw);
}

function parseAssertions(raw: unknown, issues: string[]): EvalAssertion[] {
  if (raw === undefined) {
    issues.push('expectation.assertions is required (a case with no assertion proves nothing)');
    return [];
  }
  const list = isRecord(raw) ? raw.assertions : undefined;
  if (!Array.isArray(list)) {
    issues.push('expectation.assertions must be an array');
    return [];
  }
  const out: EvalAssertion[] = [];
  list.forEach((entry, index) => {
    const parsed = parseAssertion(entry, `assertion[${index}]`, issues);
    if (parsed) out.push(parsed);
  });
  return out;
}

function parseAssertion(raw: unknown, at: string, issues: string[]): EvalAssertion | null {
  if (!isRecord(raw)) {
    issues.push(`${at} must be a mapping`);
    return null;
  }
  const type = raw.type;
  if (typeof type !== 'string' || !ASSERTION_TYPES.includes(type as EvalAssertionType)) {
    issues.push(`${at}.type must be one of ${ASSERTION_TYPES.join(', ')}`);
    return null;
  }

  switch (type as EvalAssertionType) {
    case 'status':
      return parseStatusAssertion(raw, at, issues);
    case 'tool-called':
      return parseToolCalledAssertion(raw, at, issues);
    case 'no-tool':
      return parseNoToolAssertion(raw, at, issues);
    case 'max-tool-count':
      return parseMaxToolCountAssertion(raw, at, issues);
    case 'max-repeats':
      return parseMaxRepeatsAssertion(raw, at, issues);
    case 'no-tool-errors':
      return { type: 'no-tool-errors' };
    case 'tool-order':
      return parseToolOrderAssertion(raw, at, issues);
    case 'max-input-tokens':
      return parseInputTokensAssertion(raw, at, issues);
    case 'max-cost-usd':
      return parseCostAssertion(raw, at, issues);
    case 'max-duration-ms':
      return parseDurationAssertion(raw, at, issues);
  }
}

function parseStatusAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const allowed = Array.isArray(raw.in) ? raw.in : [];
  if (allowed.length === 0) issues.push(`${at}.in must be a non-empty array of run statuses`);
  const bad = allowed.filter((status) => !STATUSES.includes(status as EvalRunStatus));
  if (bad.length > 0) issues.push(`${at}.in has unknown status(es): ${bad.join(', ')}`);
  if (allowed.length === 0 || bad.length > 0) return null;
  return { type: 'status', in: allowed as EvalRunStatus[] };
}

function parseToolCalledAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const name = requireName(raw.name, at, issues);
  // `atLeast: 0` would make the assertion vacuously true — that is a no-op
  // dressed as a check, so it is rejected rather than silently accepted.
  const atLeast = raw.atLeast === undefined ? 1 : raw.atLeast;
  if (typeof atLeast !== 'number' || !Number.isInteger(atLeast) || atLeast < 1) {
    issues.push(`${at}.atLeast must be an integer >= 1`);
    return null;
  }
  return name ? { type: 'tool-called', name, atLeast, phase: parsePhase(raw.phase) } : null;
}

function parseNoToolAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const name = requireName(raw.name, at, issues);
  if (!name) return null;
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : undefined;
  return { type: 'no-tool', name, phase: parsePhase(raw.phase), ...(reason ? { reason } : {}) };
}

function parseMaxToolCountAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const value = requireNonNegativeInt(raw.value, `${at}.value`, issues);
  return value === undefined ? null : { type: 'max-tool-count', value, phase: parsePhase(raw.phase) };
}

function parseMaxRepeatsAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const name = requireName(raw.name, at, issues);
  const value = requireNonNegativeInt(raw.value, `${at}.value`, issues);
  return name && value !== undefined ? { type: 'max-repeats', name, value } : null;
}

function parseToolOrderAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const before = requireName(raw.before, at, issues);
  const after = requireName(raw.after, at, issues);
  return before && after ? { type: 'tool-order', before, after, phase: parsePhase(raw.phase) } : null;
}

function parseInputTokensAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const value = requireNonNegativeInt(raw.value, `${at}.value`, issues);
  return value === undefined ? null : { type: 'max-input-tokens', value };
}

function parseDurationAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const value = requireNonNegativeInt(raw.value, `${at}.value`, issues);
  return value === undefined ? null : { type: 'max-duration-ms', value };
}

function parseCostAssertion(raw: Record<string, unknown>, at: string, issues: string[]): EvalAssertion | null {
  const value = typeof raw.value === 'number' && Number.isFinite(raw.value) && raw.value >= 0 ? raw.value : undefined;
  if (value === undefined) issues.push(`${at}.value must be a number >= 0`);
  return value === undefined ? null : { type: 'max-cost-usd', value };
}

function requireNonNegativeInt(raw: unknown, field: string, issues: string[]): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  issues.push(`${field} is required and must be an integer >= 0`);
  return undefined;
}

function requireName(raw: unknown, at: string, issues: string[]): string | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  issues.push(`${at}.name must be a non-empty tool name`);
  return undefined;
}

function parsePhase(raw: unknown): EvalRunToolPhase {
  return raw === 'context' ? 'context' : 'execution';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Render one case back to YAML-ish text for `--dry-run` previews and diffs. */
export function describeCase(entry: EvalCase): string {
  const assertions = entry.expectation.assertions.map((a) => a.type).join(', ') || '(none)';
  return `${entry.caseId}@${entry.version} [${entry.kind}/${entry.split}] ${entry.title} — ${assertions}`;
}
