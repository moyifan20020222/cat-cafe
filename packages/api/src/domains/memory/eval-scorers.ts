/**
 * F302 Phase C — structural scorers.
 *
 * These judge one run against one case using only numbers the ledger already
 * holds: counts, durations, tokens, tool names, tool outcomes. No model is
 * called, so scoring a quarter of history costs nothing and can run in CI.
 *
 * Three rules, all of them learned from watching metrics lie:
 *
 * 1. **No total score.** `NamedScore[]` per axis, never summed. A weighted
 *    total lets one bad axis hide behind nine good ones, and turns "did it get
 *    worse" into an argument about weights instead of a diff.
 *
 * 2. **Unknown is not pass.** If the tool list was never scanned, every tool
 *    assertion returns `unknown`, because `0 calls observed` and `nobody
 *    looked` are different facts. A green built on missing data is worse than
 *    a red, since nobody investigates a green.
 *
 * 3. **`observed` is ignored.** The expectation is intent. Reading what the
 *    frozen run did and calling it the expectation would make every case pass
 *    by construction.
 */

import type { EvalRunRecord, EvalRunToolPhase, EvalRunToolRecord } from './EvalRunStore.js';
import type { EvalAssertion, EvalCase, EvalCaseKind, EvalCaseSplit } from './eval-case.js';

export interface ScorableRun {
  run: EvalRunRecord;
  tools: readonly EvalRunToolRecord[];
  /**
   * Whether the tool list was actually recovered. Derived from the transcript
   * pointer rather than `tools.length > 0`: a run that used no tools and a run
   * that was never scanned both have zero rows.
   */
  toolsScanned: boolean;
}

export type ScoreStatus = 'pass' | 'fail' | 'unknown';

export interface NamedScore {
  /** `assertionType:subject` — stable enough to diff across experiments. */
  axis: string;
  /** The observed quantity. `null` when it could not be measured. */
  value: number | boolean | null;
  status: ScoreStatus;
  note?: string;
}

export type CaseVerdict = 'pass' | 'fail' | 'unknown' | 'no-run' | 'empty';

export interface CaseScore {
  caseId: string;
  version: number;
  kind: EvalCaseKind;
  split: EvalCaseSplit;
  title: string;
  runId: string | null;
  verdict: CaseVerdict;
  scores: NamedScore[];
  counts: { pass: number; fail: number; unknown: number };
}

export interface ScoreSummary {
  cases: number;
  pass: number;
  fail: number;
  unknown: number;
  noRun: number;
  empty: number;
  /** Cases that were actually evaluated. `unknown` cases are included. */
  evaluated: number;
}

/**
 * Score one case against one run.
 *
 * `run` may be null: a case whose invocation has been pruned is `no-run`, not a
 * pass. Deleting the evidence must never look like the behaviour held.
 */
export function scoreCase(evalCase: EvalCase, run: ScorableRun | null, options: { runId?: string } = {}): CaseScore {
  const base = {
    caseId: evalCase.caseId,
    version: evalCase.version,
    kind: evalCase.kind,
    split: evalCase.split,
    title: evalCase.title,
  };

  if (!run) {
    return {
      ...base,
      runId: options.runId ?? null,
      verdict: 'no-run',
      scores: [],
      counts: { pass: 0, fail: 0, unknown: 0 },
    };
  }

  const scores = evalCase.expectation.assertions.map((assertion) => scoreAssertion(assertion, run));
  const counts = { pass: 0, fail: 0, unknown: 0 };
  for (const score of scores) {
    if (score.status === 'pass') counts.pass++;
    else if (score.status === 'fail') counts.fail++;
    else counts.unknown++;
  }

  return { ...base, runId: run.run.runId, verdict: verdictOf(scores, counts), scores, counts };
}

/**
 * A case with no assertions is `empty`, never `pass`.
 *
 * This is the same rule the backfill applies to an empty verify window: "there
 * was nothing to check" must not print as "everything is fine". Newly frozen
 * cases start empty on purpose — they fail loudly until someone writes down
 * what correct looks like.
 */
function verdictOf(scores: readonly NamedScore[], counts: CaseScore['counts']): CaseVerdict {
  if (scores.length === 0) return 'empty';
  if (counts.fail > 0) return 'fail';
  if (counts.unknown > 0) return 'unknown';
  return 'pass';
}

export function summarize(scores: readonly CaseScore[]): ScoreSummary {
  const summary: ScoreSummary = { cases: 0, pass: 0, fail: 0, unknown: 0, noRun: 0, empty: 0, evaluated: 0 };
  for (const score of scores) {
    summary.cases++;
    if (score.verdict === 'pass') summary.pass++;
    else if (score.verdict === 'fail') summary.fail++;
    else if (score.verdict === 'unknown') summary.unknown++;
    else if (score.verdict === 'no-run') summary.noRun++;
    else summary.empty++;
    if (score.verdict !== 'no-run' && score.verdict !== 'empty') summary.evaluated++;
  }
  return summary;
}

function scoreAssertion(assertion: EvalAssertion, run: ScorableRun): NamedScore {
  switch (assertion.type) {
    case 'status':
      return scoreStatus(assertion, run);
    case 'tool-called':
      return scoreToolCalled(assertion, run);
    case 'no-tool':
      return scoreNoTool(assertion, run);
    case 'max-tool-count':
      return scoreMaxToolCount(assertion, run);
    case 'max-repeats':
      return scoreMaxRepeats(assertion, run);
    case 'no-tool-errors':
      return scoreNoToolErrors(run);
    case 'tool-order':
      return scoreToolOrder(assertion, run);
    case 'max-input-tokens':
      return scoreMaxInputTokens(assertion, run);
    case 'max-cost-usd':
      return scoreMaxCost(assertion, run);
    case 'max-duration-ms':
      return scoreMaxDuration(assertion, run);
  }
}

function scoreStatus(assertion: Extract<EvalAssertion, { type: 'status' }>, run: ScorableRun): NamedScore {
  const axis = 'status';
  if (run.run.status === 'running') {
    // An open run has not answered yet. Calling it a failure would punish a
    // turn that is still working; calling it a pass would be a lie.
    return { axis, value: null, status: 'unknown', note: 'run is still open' };
  }
  const ok = assertion.in.includes(run.run.status);
  return { axis, value: ok, status: ok ? 'pass' : 'fail', note: `status=${run.run.status}` };
}

function scoreToolCalled(assertion: Extract<EvalAssertion, { type: 'tool-called' }>, run: ScorableRun): NamedScore {
  const axis = `tool-called:${assertion.name}`;
  if (!run.toolsScanned) return notScanned(axis);
  const count = countTool(run.tools, assertion.name, phaseOf(assertion));
  const ok = count >= assertion.atLeast;
  return {
    axis,
    value: count,
    status: ok ? 'pass' : 'fail',
    note: `called ${count}x, expected >= ${assertion.atLeast}`,
  };
}

function scoreNoTool(assertion: Extract<EvalAssertion, { type: 'no-tool' }>, run: ScorableRun): NamedScore {
  const axis = `no-tool:${assertion.name}`;
  if (!run.toolsScanned) return notScanned(axis);
  const count = countTool(run.tools, assertion.name, phaseOf(assertion));
  const ok = count === 0;
  return {
    axis,
    value: count,
    status: ok ? 'pass' : 'fail',
    note: ok ? 'not called' : `${assertion.reason ?? 'should not have been called'}: called ${count}x`,
  };
}

function scoreMaxToolCount(
  assertion: Extract<EvalAssertion, { type: 'max-tool-count' }>,
  run: ScorableRun,
): NamedScore {
  const axis = 'max-tool-count';
  if (!run.toolsScanned) return notScanned(axis);
  const count = run.tools.filter((tool) => tool.phase === phaseOf(assertion)).length;
  const ok = count <= assertion.value;
  return { axis, value: count, status: ok ? 'pass' : 'fail', note: `used ${count}, budget ${assertion.value}` };
}

function scoreMaxRepeats(assertion: Extract<EvalAssertion, { type: 'max-repeats' }>, run: ScorableRun): NamedScore {
  const axis = `max-repeats:${assertion.name}`;
  if (!run.toolsScanned) return notScanned(axis);
  // Phase is deliberately unrestricted here: repeating the same tool across
  // both phases (look it up, then call it again) is exactly the loop this guards.
  const count = run.tools.filter((tool) => tool.name === assertion.name).length;
  const ok = count <= assertion.value;
  return { axis, value: count, status: ok ? 'pass' : 'fail', note: `called ${count}x, limit ${assertion.value}` };
}

function scoreNoToolErrors(run: ScorableRun): NamedScore {
  const axis = 'no-tool-errors';
  if (!run.toolsScanned) return notScanned(axis);
  // Counted from the tool rows rather than `run.toolErrorCount`: a tool that
  // never returned a result is `ok = false` here but absent from the error
  // counter, and a hung tool must not read as a healthy one.
  const failed = run.tools.filter((tool) => !tool.ok);
  const ok = failed.length === 0;
  const names = failed
    .map((tool) => tool.name)
    .slice(0, 3)
    .join(', ');
  return {
    axis,
    value: failed.length,
    status: ok ? 'pass' : 'fail',
    note: ok ? 'all tool calls returned' : `${failed.length} tool call(s) failed or never returned: ${names}`,
  };
}

function scoreToolOrder(assertion: Extract<EvalAssertion, { type: 'tool-order' }>, run: ScorableRun): NamedScore {
  const axis = `tool-order:${assertion.before}->${assertion.after}`;
  if (!run.toolsScanned) return notScanned(axis);
  const sequence = run.tools.filter((tool) => tool.phase === phaseOf(assertion));
  const before = sequence.findIndex((tool) => tool.name === assertion.before);
  const after = sequence.findIndex((tool) => tool.name === assertion.after);
  // Both must exist: "X then Y" is not satisfied by never doing Y. Reporting a
  // vacuous pass here is how an ordering guard silently stops guarding.
  if (before < 0) {
    return { axis, value: false, status: 'fail', note: `${assertion.before} was never called` };
  }
  if (after < 0) {
    return { axis, value: false, status: 'fail', note: `${assertion.after} was never called` };
  }
  const ok = before < after;
  return {
    axis,
    value: ok,
    status: ok ? 'pass' : 'fail',
    note: ok ? 'order respected' : `${assertion.after} ran before ${assertion.before}`,
  };
}

function scoreMaxInputTokens(
  assertion: Extract<EvalAssertion, { type: 'max-input-tokens' }>,
  run: ScorableRun,
): NamedScore {
  const axis = 'max-input-tokens';
  const value = run.run.usage?.inputTokens;
  if (value === undefined) {
    return { axis, value: null, status: 'unknown', note: 'provider reported no input tokens' };
  }
  const ok = value <= assertion.value;
  return { axis, value, status: ok ? 'pass' : 'fail', note: `${value} / ${assertion.value} tokens` };
}

function scoreMaxCost(assertion: Extract<EvalAssertion, { type: 'max-cost-usd' }>, run: ScorableRun): NamedScore {
  const axis = 'max-cost-usd';
  const value = run.run.usage?.costUsd;
  if (value === undefined) {
    return { axis, value: null, status: 'unknown', note: 'provider reported no cost' };
  }
  const ok = value <= assertion.value;
  return { axis, value, status: ok ? 'pass' : 'fail', note: `$${value} / $${assertion.value}` };
}

function scoreMaxDuration(
  assertion: Extract<EvalAssertion, { type: 'max-duration-ms' }>,
  run: ScorableRun,
): NamedScore {
  const axis = 'max-duration-ms';
  const value = run.run.durationMs;
  if (value === null) {
    return { axis, value: null, status: 'unknown', note: 'run has no recorded duration' };
  }
  const ok = value <= assertion.value;
  return { axis, value, status: ok ? 'pass' : 'fail', note: `${value}ms / ${assertion.value}ms` };
}

function phaseOf(assertion: { phase?: EvalRunToolPhase }): EvalRunToolPhase {
  return assertion.phase ?? 'execution';
}

function countTool(tools: readonly EvalRunToolRecord[], name: string, phase: EvalRunToolPhase): number {
  return tools.filter((tool) => tool.name === name && tool.phase === phase).length;
}

function notScanned(axis: string): NamedScore {
  return {
    axis,
    value: null,
    status: 'unknown',
    note: 'tools were never scanned for this run (no transcript pointer)',
  };
}

/** Format one case for humans. No aggregate, by design. */
export function formatCaseScore(score: CaseScore): string[] {
  const lines: string[] = [];
  const head = `${verdictMark(score.verdict)} ${score.caseId}@${score.version} [${score.kind}/${score.split}] ${score.title}`;
  lines.push(head);
  if (score.verdict === 'no-run') {
    lines.push('    run not found in the ledger — re-point the case or archive it');
    return lines;
  }
  if (score.verdict === 'empty') {
    lines.push('    no assertions — a case that checks nothing cannot pass');
    return lines;
  }
  for (const entry of score.scores) {
    lines.push(`    ${statusMark(entry.status)} ${entry.axis}${entry.note ? ` — ${entry.note}` : ''}`);
  }
  return lines;
}

function verdictMark(verdict: CaseVerdict): string {
  if (verdict === 'pass') return 'PASS';
  if (verdict === 'fail') return 'FAIL';
  if (verdict === 'unknown') return 'UNKN';
  if (verdict === 'no-run') return 'MISS';
  return 'EMPTY';
}

function statusMark(status: ScoreStatus): string {
  if (status === 'pass') return 'ok  ';
  if (status === 'fail') return 'FAIL';
  return '????';
}
