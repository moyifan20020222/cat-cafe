/**
 * F302 — the CI gate.
 *
 * Three jobs, one exit code:
 *
 *   integrity   the dataset still means what it says (every case parses, every
 *               declared fixture exists, contains the run it claims, and carries
 *               no secrets)
 *   scoring     replay each fixture offline and apply the structural assertions
 *   pairing     diff the result against a committed baseline, so a regression
 *               arrives with a "before -> after" instead of a bare red
 *
 * It runs with no database, no network and no provider, which is the only way a
 * gate survives contact with CI: anything needing history would be `MISS` on
 * every fresh checkout and people would learn to ignore it.
 *
 * Two honest limits, printed on every run:
 * - It replays **archived transcripts**, not the current agent. A code change
 *   that alters live behaviour is invisible here until the case is re-executed.
 * - A stale baseline is an error, not a warning. Comparing today's dataset
 *   against a snapshot of a different one produces a diff about the edit, not
 *   about the code.
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { caseSetHash, type EvalCase } from '../domains/memory/eval-case.js';
import { formatCaseScore, scoreCase } from '../domains/memory/eval-scorers.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { scanForSecrets } from './eval-case-freeze.js';
import { loadCaseSet } from './eval-case-loader.js';
import { replayFixture } from './eval-fixture-replay.js';
import {
  buildBaseline,
  diffBaseline,
  type GateBaseline,
  type GateCaseResult,
  type GateSetReport,
  isRed,
  renderMarkdown,
  summarizeResults,
} from './eval-gate/core.js';

interface CliArgs {
  sets: string[];
  all: boolean;
  root: string;
  update: boolean;
  markdown: string | undefined;
  json: boolean;
  strictUnknown: boolean;
  requireNonEmpty: boolean;
  allowRegressions: string[];
  help: boolean;
}

const EXIT_OK = 0;
const EXIT_RED = 1;
const EXIT_STRICT_UNKNOWN = 2;
const EXIT_CANNOT_RUN = 3;

const BASELINE_FILE = 'baseline.json';

export function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {
    sets: [],
    all: false,
    root: join(findMonorepoRoot(process.cwd()), 'docs', 'harness-feedback', 'eval-datasets'),
    update: false,
    markdown: undefined,
    json: false,
    strictUnknown: false,
    requireNonEmpty: false,
    allowRegressions: [],
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--set':
        out.sets.push(readValue(argv, i, '--set'));
        i++;
        break;
      case '--all':
        out.all = true;
        break;
      case '--root':
        out.root = resolve(readValue(argv, i, '--root'));
        i++;
        break;
      case '--update':
        out.update = true;
        break;
      case '--markdown':
        out.markdown = readValue(argv, i, '--markdown');
        i++;
        break;
      case '--json':
        out.json = true;
        break;
      case '--strict-unknown':
        out.strictUnknown = true;
        break;
      case '--require-nonempty':
        out.requireNonEmpty = true;
        break;
      case '--allow-regression':
        out.allowRegressions.push(readValue(argv, i, '--allow-regression'));
        i++;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!out.help && !out.all && out.sets.length === 0) throw new Error('pass --set <id> (repeatable) or --all');
  return out;
}

function readValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

/** A set is any immediate subdirectory holding at least one YAML. */
async function discoverSets(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const files = await readdir(join(root, entry.name));
    if (files.some((name) => /\.ya?ml$/.test(name))) out.push(entry.name);
  }
  return out.sort();
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

interface SetEvaluation {
  report: GateSetReport;
  /** Set when the gate could not be trusted to compare anything. */
  fatal?: string;
  /** Info lines the caller prints after the table. */
  notes: string[];
}

async function readBaseline(setDir: string): Promise<GateBaseline | null> {
  const path = join(setDir, BASELINE_FILE);
  if (!existsSync(path)) return null;
  const raw = JSON.parse(await readFile(path, 'utf-8')) as GateBaseline;
  if (raw.version !== 1) throw new Error(`baseline version ${String(raw.version)} is not supported`);
  if (typeof raw.caseSetHash !== 'string') throw new Error('baseline has no caseSetHash');
  return raw;
}

/**
 * Replay one case.
 *
 * A declared fixture that cannot be read is `broken` (red): the dataset promised
 * evidence and the evidence is gone. A case with no fixture at all is
 * `unbacked` (warning) — it was frozen that way on purpose and cannot be
 * checked offline, which is a coverage gap, not a lie.
 */
async function evaluateCase(setDir: string, entry: EvalCase): Promise<GateCaseResult> {
  const base = { caseId: entry.caseId, kind: entry.kind, split: entry.split, title: entry.title };
  const declared = entry.source.fixture;

  if (declared === undefined) {
    return {
      ...base,
      state: 'unbacked',
      verdict: 'unbacked',
      score: null,
      problems: ['no fixture archived; this case cannot be checked offline'],
    };
  }

  const abs = resolve(setDir, declared);
  if (!isInside(setDir, abs)) {
    return {
      ...base,
      state: 'broken',
      verdict: 'broken',
      score: null,
      problems: [`fixture path escapes the dataset directory: ${declared}`],
    };
  }
  if (!existsSync(abs)) {
    return { ...base, state: 'broken', verdict: 'broken', score: null, problems: [`fixture missing: ${declared}`] };
  }

  const text = await readFile(abs, 'utf-8');
  const secrets = scanForSecrets(text);
  if (secrets.hits.length > 0) {
    return {
      ...base,
      state: 'broken',
      verdict: 'broken',
      score: null,
      problems: [
        `fixture looks like it contains ${secrets.hits.join(', ')} (${secrets.lines} line(s)); ` +
          'archived evidence must not carry keys',
      ],
    };
  }

  const replay = replayFixture(text, entry.source.ref);
  if (replay.problems.length > 0 || replay.scorable === null) {
    return {
      ...base,
      state: 'broken',
      verdict: 'broken',
      score: null,
      problems: replay.problems.map((problem) => problem.detail),
    };
  }

  const score = scoreCase(entry, replay.scorable);
  return { ...base, state: 'scored', verdict: score.verdict, score, problems: [] };
}

async function evaluateSet(setId: string, setDir: string, args: CliArgs): Promise<SetEvaluation> {
  const notes: string[] = [];
  const loaded = await loadCaseSet(setDir, setId, { allowEmpty: true });

  if (loaded.issues.length > 0) {
    const report: GateSetReport = {
      setId,
      caseSetHash: '',
      baseline: null,
      results: [],
      diff: null,
      vacuous: false,
      allowed: [],
    };
    const detail = loaded.issues.map((issue) => `${issue.file}: ${issue.issues.join('; ')}`).join('\n  ');
    return { report, fatal: `${loaded.issues.length} case file(s) are invalid\n  ${detail}`, notes };
  }

  const results: GateCaseResult[] = [];
  for (const entry of loaded.cases) results.push(await evaluateCase(setDir, entry));

  // Recompute over *all* cases (no filters exist here), so the hash always
  // describes the set the report is about.
  const hash = caseSetHash(loaded.cases);
  const vacuous = results.length === 0;
  const report: GateSetReport = {
    setId,
    caseSetHash: hash,
    baseline: null,
    results,
    diff: null,
    vacuous,
    allowed: [],
  };

  if (args.update) {
    if (vacuous) {
      return { report, fatal: 'refusing to write a baseline over zero cases (it would be a green light)', notes };
    }
    const baseline = buildBaseline(setId, hash, results, new Date().toISOString());
    await mkdir(setDir, { recursive: true });
    await writeFile(join(setDir, BASELINE_FILE), `${JSON.stringify(baseline, null, 2)}\n`, 'utf-8');
    notes.push(`baseline written to ${join(setDir, BASELINE_FILE)}`);
    const counts = summarizeResults(results);
    if (counts.red > 0) {
      notes.push(
        `WARNING: the baseline recorded ${counts.red} red case(s). They are now the status quo — the gate ` +
          'will only flag them again if they change.',
      );
    }
    return { report: { ...report, baseline }, notes };
  }

  if (vacuous) return { report, notes };

  const baseline = await readBaseline(setDir);
  if (!baseline) {
    return {
      report,
      fatal:
        `no ${BASELINE_FILE} in ${setDir}. A gate without a snapshot would have to treat every run as ` +
        `its own baseline, which turns every regression into "expected". Run:\n` +
        `  pnpm --filter @cat-cafe/api eval:gate --set ${setId} --update`,
      notes,
    };
  }
  if (baseline.caseSetHash !== hash) {
    return {
      report: { ...report, baseline },
      fatal:
        `dataset changed since the baseline (caseSetHash ${baseline.caseSetHash.slice(0, 12)} -> ${hash.slice(0, 12)}).\n` +
        '  Re-run with --update and commit baseline.json: the diff is the review. A changed hash is how a\n' +
        '  deleted case tries to look invisible.',
      notes,
    };
  }

  const diff = diffBaseline(baseline, results);
  return {
    report: { ...report, baseline, diff, allowed: args.allowRegressions.filter((id) => diff.failing.includes(id)) },
    notes,
  };
}

export async function runGate(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`[F302-gate] ${(err as Error).message}`);
    return EXIT_CANNOT_RUN;
  }
  if (args.help) {
    printHelp();
    return EXIT_OK;
  }

  let setIds: string[];
  try {
    setIds = args.all ? await discoverSets(args.root) : args.sets;
  } catch (err) {
    console.error(`[F302-gate] cannot read dataset root ${args.root}: ${(err as Error).message}`);
    return EXIT_CANNOT_RUN;
  }
  if (setIds.length === 0) {
    console.error(`[F302-gate] no dataset found under ${args.root}`);
    return EXIT_CANNOT_RUN;
  }

  const evaluations: SetEvaluation[] = [];
  let fatal = false;
  for (const setId of setIds) {
    try {
      evaluations.push(await evaluateSet(setId, join(args.root, setId), args));
    } catch (err) {
      evaluations.push({
        report: {
          setId,
          caseSetHash: '',
          baseline: null,
          results: [],
          diff: null,
          vacuous: false,
          allowed: [],
        },
        fatal: (err as Error).message,
        notes: [],
      });
    }
  }
  for (const evaluation of evaluations) if (evaluation.fatal) fatal = true;

  const reports = evaluations.map((evaluation) => evaluation.report);

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          sets: reports.map((report) => ({
            ...report,
            results: report.results.map((result) => ({
              caseId: result.caseId,
              state: result.state,
              verdict: result.verdict,
              problems: result.problems,
              scores: result.score?.scores ?? [],
            })),
          })),
          fatals: evaluations
            .filter((entry) => entry.fatal)
            .map((entry) => ({ setId: entry.report.setId, fatal: entry.fatal })),
        },
        null,
        2,
      ),
    );
  } else {
    printHuman(evaluations, args);
  }

  if (args.markdown !== undefined) {
    const body = renderMarkdown(reports);
    if (args.markdown === '-') console.log(body);
    else {
      await writeFile(args.markdown, `${body}\n`, 'utf-8');
      if (!args.json) console.log(`[F302-gate] markdown report -> ${args.markdown}`);
    }
  }

  if (fatal) return EXIT_CANNOT_RUN;
  if (args.requireNonEmpty && reports.every((report) => report.vacuous)) {
    console.error('[F302-gate] --require-nonempty: every set is empty, so this gate proves nothing');
    return EXIT_CANNOT_RUN;
  }

  const reds = redCases(evaluations, args);
  if (reds.length > 0) return EXIT_RED;

  const unknowns = reports.reduce((total, report) => total + summarizeResults(report.results).unknown, 0);
  if (unknowns > 0 && args.strictUnknown) return EXIT_STRICT_UNKNOWN;
  return EXIT_OK;
}

/** Newly red, or worse than the baseline. One list, used for the exit code. */
function redCases(evaluations: readonly SetEvaluation[], args: CliArgs): string[] {
  // `--update` writes the baseline, and that write *is* the act of accepting the
  // current state. Judging it red at the same time would make the only command
  // that can clear a red set fail on it.
  if (args.update) return [];

  const out: string[] = [];
  for (const evaluation of evaluations) {
    const { report } = evaluation;
    // `diff.failing` already excludes cases that were red in the baseline, so
    // the terminal, the markdown and the exit code agree on "newly red".
    const ids = report.diff ? report.diff.failing : report.results.filter((r) => isRed(r.verdict)).map((r) => r.caseId);
    for (const caseId of ids) {
      if (!args.allowRegressions.includes(caseId)) out.push(`${report.setId}/${caseId}`);
    }
  }
  return out;
}

function printHuman(evaluations: readonly SetEvaluation[], args: CliArgs): void {
  for (const evaluation of evaluations) {
    const { report, fatal, notes } = evaluation;
    const counts = summarizeResults(report.results);
    console.log('');
    console.log(`=== ${report.setId} ===`);
    console.log(
      `[F302-gate] cases=${counts.cases} hash=${report.caseSetHash.slice(0, 12) || '-'} ` +
        `baseline=${report.baseline ? report.baseline.generatedAt : 'none'}`,
    );

    if (report.vacuous) {
      console.log('[F302-gate] VACUOUS: this set has no cases. Green here means "nothing was checked".');
    }

    for (const result of report.results) {
      if (result.state === 'scored' && result.score) {
        for (const line of formatCaseScore(result.score)) console.log(line);
      } else {
        const mark = result.state === 'unbacked' ? 'UNBACKED' : 'BROKEN';
        console.log(`${mark} ${result.caseId} — ${result.problems.join('; ')}`);
      }
    }

    const knownRed = report.diff?.summary.knownRed ?? 0;
    console.log(
      `[F302-gate] pass=${counts.pass} fail=${counts.fail} unscored=${counts.empty + counts.noRun} ` +
        `unknown=${counts.unknown} unbacked=${counts.unbacked} broken=${counts.broken} ` +
        `red=${counts.red} knownRed=${knownRed}`,
    );
    if (knownRed > 0) {
      console.log('[F302-gate] known red is recorded debt: printed every run, does not break the build.');
    }

    if (report.diff) {
      const d = report.diff.summary;
      console.log(
        `[F302-gate] delta regressed=${d.regressed} unchecked=${d.unchecked} fixed=${d.fixed} ` +
          `changed=${d.changed} added=${d.added} removed=${d.removed} same=${d.same}`,
      );
      for (const delta of report.diff.changes) {
        const allowed = args.allowRegressions.includes(delta.caseId);
        console.log(
          `  ${delta.kind.toUpperCase()} ${delta.caseId}: ${delta.before ?? 'absent'} -> ${delta.after ?? 'absent'}` +
            (allowed ? '  (allowed)' : ''),
        );
        for (const axis of [...delta.worse, ...delta.moved]) {
          console.log(`      ${axis.axis}: ${axis.before ?? 'absent'} -> ${axis.after ?? 'absent'}`);
        }
      }
    }

    for (const note of notes) console.log(`[F302-gate] ${note}`);
    if (fatal) {
      console.error(`[F302-gate] CANNOT RUN: ${fatal}`);
    }
  }

  const unknownTotal = evaluations.reduce((total, entry) => total + summarizeResults(entry.report.results).unknown, 0);
  if (unknownTotal > 0) {
    console.log(
      '[F302-gate] UNKNOWN is not a pass: the fixture could not prove the answer (provider reported no ' +
        'numbers). --strict-unknown turns it into a non-zero exit.',
    );
  }
  console.log('[F302-gate] note: this replays archived transcripts; it does not re-run the agent.');
}

function printHelp(): void {
  console.log(`F302 CI gate: integrity + offline scoring + paired diff (no database, no model).

Usage:
  eval-gate.js --all [options]
  eval-gate.js --set <setId> [--set <setId> ...] [options]

Options:
  --set <id>              dataset under docs/harness-feedback/eval-datasets/ (repeatable)
  --all                   every dataset directory in --root
  --root <path>           dataset root (default: <repo>/docs/harness-feedback/eval-datasets)
  --update                rewrite baseline.json from the current result, then exit 0
  --markdown <path|->     write the PR-comment body ('-' prints it)
  --json                  machine-readable report
  --strict-unknown        UNKNOWN makes the exit code non-zero
  --require-nonempty      an empty dataset is an error, not a vacuous pass
  --allow-regression <id> do not fail on this case (still printed as allowed)
  --help                  this text

Exit codes:
  0  nothing red, no regressions
  1  a case is red, or a case regressed since the baseline
  2  unknowns present and --strict-unknown was passed
  3  cannot run (bad arguments, invalid dataset, missing or stale baseline)`);
}

async function main(): Promise<void> {
  try {
    const code = await runGate(process.argv.slice(2));
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    console.error('[F302-gate] failed:', err);
    process.exit(1);
  }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath.length > 0 && entryPath === fileURLToPath(import.meta.url)) {
  void main();
}
