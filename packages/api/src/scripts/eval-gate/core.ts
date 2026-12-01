/**
 * F302 Phase C/D — the CI gate's pure core.
 *
 * A gate is not a report. A report says "here are the numbers"; a gate says
 * "this number changed, and that is not allowed to happen quietly". So this
 * module carries three things and nothing else:
 *
 * 1. **A committed baseline.** Per case: the verdict and the status of every
 *    named axis. Stored as JSON next to the dataset, so the diff shows up in
 *    review like any other change.
 *
 * 2. **Paired diffs.** `before -> after` per case and per axis. A verdict flip
 *    is the headline; the axis is the reason. Without the axis a reviewer
 *    staring at "pass -> fail" has to re-run the thing to learn anything.
 *
 * 3. **An explicit list of what is red.** Computed once, printed once, and
 *    reused for the exit code — so the terminal, the markdown and the process
 *    status can never disagree.
 *
 * Deliberately absent: any total score, any weighting, any percentage. The
 * scorers refuse to sum axes; the gate refuses to average cases. "82% good" is
 * an argument about weights, "this case regressed" is a fact.
 */

import type { EvalCaseKind, EvalCaseSplit } from '../../domains/memory/eval-case.js';
import type { CaseScore, CaseVerdict, NamedScore, ScoreStatus } from '../../domains/memory/eval-scorers.js';

/**
 * `unbacked` = no fixture was archived, so the case cannot be checked offline.
 * `broken`   = a fixture was archived but cannot be replayed.
 * Both exist because "no evidence was ever collected" and "the evidence is
 * corrupt" need different fixes, and collapsing either into `no-run` would make
 * a deleted fixture look like a pruned ledger row.
 */
export type BaselineVerdict = CaseVerdict | 'unbacked' | 'broken';

export type GateCaseState = 'scored' | 'unbacked' | 'broken';

export interface GateCaseResult {
  caseId: string;
  kind: EvalCaseKind;
  split: EvalCaseSplit;
  title: string;
  state: GateCaseState;
  verdict: BaselineVerdict;
  /** Null unless `state === 'scored'`. */
  score: CaseScore | null;
  /** Why it is not scored. Also populated for `unbacked` (as an explanation). */
  problems: string[];
}

/** Red = "a human must look". `unbacked` is a warning, not a claim. */
export function isRed(verdict: BaselineVerdict): boolean {
  return verdict === 'fail' || verdict === 'empty' || verdict === 'no-run' || verdict === 'broken';
}

export interface BaselineCase {
  verdict: BaselineVerdict;
  /** `axisKey -> status`. Empty when the case had nothing to score. */
  axes: Record<string, ScoreStatus>;
}

export interface GateBaseline {
  version: 1;
  setId: string;
  /** `caseSetHash` of the dataset this snapshot describes. */
  caseSetHash: string;
  generatedAt: string;
  cases: Record<string, BaselineCase>;
}

/**
 * Axis identity for diffing.
 *
 * `axis` is already `assertionType:subject`, which is stable across reordering.
 * Duplicates get an occurrence suffix (`max-repeats:Bash#2`) so two assertions
 * on the same subject cannot overwrite each other in the baseline — the second
 * one silently disappearing from the diff is exactly how a weakened test looks
 * green.
 */
export function axisKeys(scores: readonly NamedScore[]): string[] {
  const seen = new Map<string, number>();
  return scores.map((score) => {
    const n = (seen.get(score.axis) ?? 0) + 1;
    seen.set(score.axis, n);
    return n === 1 ? score.axis : `${score.axis}#${n}`;
  });
}

export function toBaselineEntry(result: GateCaseResult): BaselineCase {
  const axes: Record<string, ScoreStatus> = {};
  const scores = result.score?.scores ?? [];
  const keys = axisKeys(scores);
  scores.forEach((score, i) => {
    const key = keys[i];
    if (key !== undefined) axes[key] = score.status;
  });
  return { verdict: result.verdict, axes };
}

export function buildBaseline(
  setId: string,
  caseSetHash: string,
  results: readonly GateCaseResult[],
  generatedAt: string,
): GateBaseline {
  const cases: Record<string, BaselineCase> = {};
  for (const result of results) cases[result.caseId] = toBaselineEntry(result);
  return {
    version: 1,
    setId,
    caseSetHash,
    generatedAt,
    cases: sortRecord(cases),
  };
}

/** Stable key order: a baseline diff must show the change, not the write order. */
function sortRecord<T>(input: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(input).sort()) {
    const value = input[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export type ChangeKind = 'regressed' | 'fixed' | 'unchecked' | 'checked' | 'changed' | 'added' | 'removed';

export interface AxisDelta {
  axis: string;
  before: ScoreStatus | undefined;
  after: ScoreStatus | undefined;
  /** `true` when an assertion that used to pass no longer does. */
  worse: boolean;
}

export interface CaseDelta {
  caseId: string;
  before: BaselineVerdict | undefined;
  after: BaselineVerdict | undefined;
  kind: ChangeKind;
  /** Axes that went `pass -> not pass`. The reason behind a red verdict. */
  worse: AxisDelta[];
  better: AxisDelta[];
  /** Axes whose status changed but not from/to `pass` (fail -> unknown, say). */
  moved: AxisDelta[];
  note?: string;
}

export interface GateSummary {
  cases: number;
  pass: number;
  fail: number;
  unknown: number;
  empty: number;
  noRun: number;
  unbacked: number;
  broken: number;
  /** Cases a human must look at: fail + empty + no-run + broken. */
  red: number;
  /**
   * Subset of `red` that was already red in the baseline.
   *
   * A bad case is frozen from a real failure, so it is red by construction and
   * stays red until the agent is fixed. Counting it as a failure on every run
   * would make the first real case turn the gate permanently red, and a gate
   * that is always red is a gate everyone learns to ignore. Known red is debt:
   * printed every run, but only *becoming* red breaks the build.
   */
  knownRed: number;
  added: number;
  removed: number;
  regressed: number;
  fixed: number;
  unchecked: number;
  checked: number;
  changed: number;
  same: number;
}

/** The counts a run can produce on its own, with no baseline involved. */
export type ResultCounts = Omit<
  GateSummary,
  'knownRed' | 'added' | 'removed' | 'regressed' | 'fixed' | 'unchecked' | 'checked' | 'changed' | 'same'
>;

export interface GateDiff {
  changes: CaseDelta[];
  /** Case ids that make the gate red. Sorted. */
  failing: string[];
  summary: GateSummary;
}

interface AxisDiff {
  worse: AxisDelta[];
  better: AxisDelta[];
  moved: AxisDelta[];
}

function compareAxes(before: BaselineCase, after: BaselineCase): AxisDiff {
  const worse: AxisDelta[] = [];
  const better: AxisDelta[] = [];
  const moved: AxisDelta[] = [];
  const axes = [...new Set([...Object.keys(before.axes), ...Object.keys(after.axes)])].sort();

  for (const axis of axes) {
    const left = before.axes[axis];
    const right = after.axes[axis];
    if (left === right) continue;
    if (left === 'pass' && right !== 'pass') {
      worse.push({ axis, before: left, after: right, worse: true });
    } else if (left !== 'pass' && right === 'pass') {
      better.push({ axis, before: left, after: right, worse: false });
    } else {
      moved.push({ axis, before: left, after: right, worse: false });
    }
  }
  return { worse, better, moved };
}

/**
 * Classify one verdict transition.
 *
 * The two `unbacked` branches come first on purpose: without them, losing a
 * fixture while a case was red would read as "fixed" (`red -> not red`), and
 * deleting the evidence would become the cheapest way to turn the gate green.
 */
function classify(before: BaselineVerdict, after: BaselineVerdict): ChangeKind | 'same' {
  if (after === 'unbacked' && before !== 'unbacked') return 'unchecked';
  if (before === 'unbacked' && after !== 'unbacked') return 'checked';

  const redBefore = isRed(before);
  const redAfter = isRed(after);
  if (!redBefore && redAfter) return 'regressed';
  if (redBefore && !redAfter) return 'fixed';

  // pass -> unknown is not a red verdict, but it is a lost pass: the ledger can
  // no longer prove what it proved before. Treating it as noise is how an
  // unmeasured suite starts looking stable.
  if (before === 'pass' && after === 'unknown') return 'regressed';
  if (before === 'unknown' && after === 'pass') return 'fixed';

  return before === after ? 'same' : 'changed';
}

function emptySummary(cases: number): GateSummary {
  const summary: GateSummary = {
    cases,
    pass: 0,
    fail: 0,
    unknown: 0,
    empty: 0,
    noRun: 0,
    unbacked: 0,
    broken: 0,
    red: 0,
    knownRed: 0,
    added: 0,
    removed: 0,
    regressed: 0,
    fixed: 0,
    unchecked: 0,
    checked: 0,
    changed: 0,
    same: 0,
  };
  return summary;
}

function countVerdict(summary: GateSummary, verdict: BaselineVerdict): void {
  if (verdict === 'pass') summary.pass++;
  else if (verdict === 'fail') summary.fail++;
  else if (verdict === 'unknown') summary.unknown++;
  else if (verdict === 'empty') summary.empty++;
  else if (verdict === 'no-run') summary.noRun++;
  else if (verdict === 'unbacked') summary.unbacked++;
  else summary.broken++;
  if (isRed(verdict)) summary.red++;
}

/** One case's change, or `null` when nothing about it moved. */
function caseDelta(before: BaselineCase | undefined, result: GateCaseResult): CaseDelta | null {
  if (!before) {
    return {
      caseId: result.caseId,
      before: undefined,
      after: result.verdict,
      kind: 'added',
      worse: [],
      better: [],
      moved: [],
      note: 'not in the baseline',
    };
  }

  const verdictKind = classify(before.verdict, result.verdict);
  const axes = compareAxes(before, toBaselineEntry(result));
  const hasAxisChange = axes.worse.length > 0 || axes.better.length > 0 || axes.moved.length > 0;
  // A verdict that held still can still hide a real change: one axis broke while
  // another recovered. Reporting it as "same" would lose the swap.
  const kind: ChangeKind | 'same' = verdictKind === 'same' && hasAxisChange ? 'changed' : verdictKind;
  if (kind === 'same') return null;

  return {
    caseId: result.caseId,
    before: before.verdict,
    after: result.verdict,
    kind,
    worse: axes.worse,
    better: axes.better,
    moved: axes.moved,
  };
}

export function diffBaseline(baseline: GateBaseline, results: readonly GateCaseResult[]): GateDiff {
  const summary = emptySummary(results.length);
  const changes: CaseDelta[] = [];
  const current = new Map<string, GateCaseResult>();

  for (const result of results) {
    current.set(result.caseId, result);
    countVerdict(summary, result.verdict);
  }

  for (const [caseId, entry] of Object.entries(baseline.cases)) {
    if (current.has(caseId)) continue;
    // The caseSetHash check normally catches this first; reporting it here keeps
    // the diff honest if the baseline was hand-edited.
    changes.push({
      caseId,
      before: entry.verdict,
      after: undefined,
      kind: 'removed',
      worse: [],
      better: [],
      moved: [],
      note: 'in the baseline, missing from the dataset',
    });
    summary.removed++;
  }

  for (const result of results) {
    const delta = caseDelta(baseline.cases[result.caseId], result);
    if (!delta) {
      summary.same++;
      continue;
    }
    changes.push(delta);
    if (delta.kind !== 'added') summary[delta.kind]++;
  }

  for (const result of results) {
    const before = baseline.cases[result.caseId];
    if (isRed(result.verdict) && before !== undefined && isRed(before.verdict)) summary.knownRed++;
  }

  changes.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.caseId.localeCompare(b.caseId));
  return { changes, failing: collectFailing(results, changes, baseline), summary };
}

/**
 * Red now *and* newly red. One list, used for the exit code.
 *
 * The `knownRed` exclusion is the whole point of a baseline: it records what
 * "red" already meant so that only a change can break the build. Deleting a
 * fixture is still caught, because `unchecked`/`removed` are added below.
 */
function collectFailing(
  results: readonly GateCaseResult[],
  changes: readonly CaseDelta[],
  baseline: GateBaseline,
): string[] {
  const failing = new Set<string>();
  for (const result of results) {
    if (!isRed(result.verdict)) continue;
    const before = baseline.cases[result.caseId];
    if (before !== undefined && isRed(before.verdict)) continue;
    failing.add(result.caseId);
  }
  for (const delta of changes) {
    if (delta.kind === 'regressed' || delta.kind === 'unchecked' || delta.kind === 'removed') {
      failing.add(delta.caseId);
    }
  }
  return [...failing].sort();
}

/** Display order: the things that must be fixed, first. */
function kindRank(kind: ChangeKind): number {
  if (kind === 'regressed' || kind === 'unchecked' || kind === 'removed') return 0;
  if (kind === 'added' || kind === 'changed') return 1;
  return 2;
}

export function summarizeResults(results: readonly GateCaseResult[]): ResultCounts {
  const out: ResultCounts = {
    cases: results.length,
    pass: 0,
    fail: 0,
    unknown: 0,
    empty: 0,
    noRun: 0,
    unbacked: 0,
    broken: 0,
    red: 0,
  };
  for (const result of results) {
    if (result.verdict === 'pass') out.pass++;
    else if (result.verdict === 'fail') out.fail++;
    else if (result.verdict === 'unknown') out.unknown++;
    else if (result.verdict === 'empty') out.empty++;
    else if (result.verdict === 'no-run') out.noRun++;
    else if (result.verdict === 'unbacked') out.unbacked++;
    else out.broken++;
    if (isRed(result.verdict)) out.red++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Markdown (PR comment body)
// ---------------------------------------------------------------------------

export interface GateSetReport {
  setId: string;
  caseSetHash: string;
  baseline: GateBaseline | null;
  results: GateCaseResult[];
  diff: GateDiff | null;
  /** No cases at all: green because it checks nothing. Never sold as a pass. */
  vacuous: boolean;
  /** Cases exempted by `--allow-regression`. Still printed. */
  allowed: string[];
}

function cell(value: string | undefined): string {
  if (value === undefined) return '—';
  return value.replace(/\|/g, '\\|');
}

function changeLabel(delta: CaseDelta): string {
  if (delta.kind === 'regressed') return '**regressed**';
  if (delta.kind === 'unchecked') return '**unchecked**';
  if (delta.kind === 'removed') return '**removed**';
  if (delta.kind === 'fixed') return 'fixed';
  if (delta.kind === 'checked') return 'now checked';
  if (delta.kind === 'added') return 'added';
  if (delta.kind === 'changed') return 'changed';
  return delta.kind;
}

function detailLabel(delta: CaseDelta): string {
  const parts: string[] = [];
  for (const axis of delta.worse) {
    parts.push(`${axis.axis}: ${axis.before ?? 'absent'} → ${axis.after ?? 'absent'}`);
  }
  for (const axis of delta.moved) {
    parts.push(`${axis.axis}: ${axis.before ?? 'absent'} → ${axis.after ?? 'absent'}`);
  }
  for (const axis of delta.better.slice(0, 3)) {
    parts.push(`${axis.axis}: ${axis.before ?? 'absent'} → ${axis.after ?? 'absent'}`);
  }
  return parts.slice(0, 4).join('<br>');
}

/**
 * The PR comment.
 *
 * A reviewer reads the first table and knows three things: what ran, what is
 * red, and what changed. The "does not prove" block is not boilerplate — it is
 * the difference between a gate people trust and one they learn to ignore.
 */
export function renderMarkdown(reports: readonly GateSetReport[], options: { title?: string } = {}): string {
  if (reports.length === 0) return `## ${options.title ?? 'F302 eval gate'}\n\n_No dataset was evaluated._`;

  const lines: string[] = [`## ${options.title ?? 'F302 eval gate'}`, ''];
  lines.push(...summaryTable(reports));
  lines.push('');

  for (const report of reports) {
    lines.push(...setSection(report));
    lines.push('');
  }

  lines.push(...footer());
  return lines.join('\n');
}

function summaryTable(reports: readonly GateSetReport[]): string[] {
  const lines = [
    '| set | cases | pass | fail | unscored | unknown | unbacked | broken | known red | gate |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const report of reports) {
    const s = summarizeResults(report.results);
    const knownRed = report.diff?.summary.knownRed ?? 0;
    const gate = report.vacuous ? 'vacuous' : s.red === knownRed ? 'ok' : `red (${s.red - knownRed})`;
    lines.push(
      `| ${cell(report.setId)} | ${s.cases} | ${s.pass} | ${s.fail} | ${s.empty + s.noRun} | ` +
        `${s.unknown} | ${s.unbacked} | ${s.broken} | ${knownRed} | ${gate} |`,
    );
  }
  return lines;
}

function setSection(report: GateSetReport): string[] {
  const s = summarizeResults(report.results);
  const lines = [
    `### ${report.setId}`,
    '',
    `\`caseSetHash ${report.caseSetHash.slice(0, 12)}\`` +
      (report.baseline ? ` · baseline \`${report.baseline.generatedAt}\`` : ' · no baseline'),
    '',
  ];

  if (report.vacuous) {
    lines.push('**This set contains no cases.** The job is green because it checks nothing, not because');
    lines.push('the agent is correct. Freeze a case before trusting this line.');
    return lines;
  }

  const rows = (report.diff?.changes ?? []).map((delta) => {
    const allowed = report.allowed.includes(delta.caseId);
    return (
      `| ${cell(delta.caseId)} | ${cell(delta.before)} | ${cell(delta.after)} | ` +
      `${changeLabel(delta)}${allowed ? ' _(allowed)_' : ''} | ${cell(detailLabel(delta))} |`
    );
  });

  if (rows.length > 0) {
    lines.push('| case | before | after | change | why |', '| --- | --- | --- | --- | --- |', ...rows);
  } else if (report.diff) {
    lines.push('_No change since the baseline._');
  }

  const notScored = report.results.filter((result) => result.state !== 'scored');
  if (notScored.length > 0) {
    lines.push('', '| case | state | reason |', '| --- | --- | --- |');
    for (const result of notScored) {
      lines.push(`| ${cell(result.caseId)} | ${result.state} | ${cell(result.problems.join('; '))} |`);
    }
  }

  const knownRed = report.diff?.summary.knownRed ?? 0;
  if (knownRed > 0) {
    const ids = report.results
      .filter(
        (result) => isRed(result.verdict) && report.diff?.changes.every((delta) => delta.caseId !== result.caseId),
      )
      .map((result) => result.caseId);
    lines.push(
      '',
      `**${knownRed} case(s) known red** — red in the baseline too, so not a new failure. ` +
        'This is recorded debt, not a pass.',
    );
    if (ids.length > 0) lines.push('', ids.map((id) => `\`${id}\``).join(', '));
  }

  const newlyRed = s.red - knownRed;
  if (newlyRed > 0 && report.allowed.length === 0) {
    lines.push(
      '',
      `**${newlyRed} case(s) newly red.** Fix them, or pass \`--allow-regression\` with a reason in review.`,
    );
  }
  return lines;
}

/**
 * The footer is the part that keeps the gate honest. Without it a green check
 * reads as "the agent is fine", and nobody re-reads the workflow to find out it
 * only replayed last week's transcripts.
 */
function footer(): string[] {
  return [
    '<details><summary>What this gate does not prove</summary>',
    '',
    'It replays **archived transcripts**, so it catches: broken evidence, corrupt fixtures,',
    'assertions that no longer hold against the frozen run, and regressions in the extraction or',
    'scoring code itself. It does **not** re-run the agent: a code change that alters live',
    'behaviour will not turn this red until the case is re-executed (Phase D runner).',
    '',
    'A `MISS`/`broken` row means the evidence is gone, not that the behaviour improved.',
    '</details>',
  ];
}
