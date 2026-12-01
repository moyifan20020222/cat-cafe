/**
 * F302 Phase C — score cases against the run ledger.
 *
 * This is the zero-cost half of evaluation: it reads rows that already exist,
 * applies assertions that are pure functions of those rows, and prints
 * pass / fail / unknown per axis. No provider call, no network, no model.
 *
 * Why it matters more than a dashboard: a dashboard answers "how fast was it",
 * this answers "is it still doing the thing we decided was right". The first
 * never turns red, so nobody acts on it.
 *
 * Honest limits (also printed):
 * - It scores **history**, not the current agent. A case attached to invocation
 *   X tells you whether X behaved; it says nothing about today's code path.
 *   Re-running cases against new behaviour needs the Phase D runner.
 * - A missing run is `MISS`, not a pass. Pruned evidence must not read as
 *   compliance.
 */

import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EvalRunStore } from '../domains/memory/EvalRunStore.js';
import { caseSetHash, type EvalCase, type EvalCaseKind, type EvalCaseSplit } from '../domains/memory/eval-case.js';
import {
  type CaseScore,
  formatCaseScore,
  type ScorableRun,
  type ScoreSummary,
  scoreCase,
  summarize,
} from '../domains/memory/eval-scorers.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { loadCaseSet } from './eval-case-loader.js';

interface CliArgs {
  setId: string | undefined;
  dir: string | undefined;
  root: string;
  dbPath: string;
  cases: string[];
  kinds: EvalCaseKind[];
  split: EvalCaseSplit | undefined;
  strict: boolean;
  allowMissing: boolean;
  json: boolean;
  help: boolean;
}

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_STRICT_UNKNOWN = 2;
const EXIT_BAD_INPUT = 3;

function defaultDbPath(): string {
  const root = findMonorepoRoot(process.cwd());
  const atRoot = join(root, 'event-memory.sqlite');
  if (existsSync(atRoot)) return atRoot;
  return join(root, 'packages', 'api', 'event-memory.sqlite');
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {
    setId: undefined,
    dir: undefined,
    root: join(findMonorepoRoot(process.cwd()), 'docs', 'harness-feedback', 'eval-datasets'),
    dbPath: defaultDbPath(),
    cases: [],
    kinds: [],
    split: undefined,
    strict: false,
    allowMissing: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--set':
        out.setId = readValue(argv, i, '--set');
        i++;
        break;
      case '--dir':
        out.dir = resolve(readValue(argv, i, '--dir'));
        i++;
        break;
      case '--root':
        out.root = resolve(readValue(argv, i, '--root'));
        i++;
        break;
      case '--db':
        out.dbPath = resolve(readValue(argv, i, '--db'));
        i++;
        break;
      case '--case':
        out.cases.push(readValue(argv, i, '--case'));
        i++;
        break;
      case '--kind': {
        const kind = readValue(argv, i, '--kind');
        if (kind !== 'bad-case' && kind !== 'baseline') throw new Error('--kind must be bad-case or baseline');
        out.kinds.push(kind);
        i++;
        break;
      }
      case '--split': {
        const split = readValue(argv, i, '--split');
        if (split !== 'dev' && split !== 'holdout') throw new Error('--split must be dev or holdout');
        out.split = split;
        i++;
        break;
      }
      case '--strict':
        out.strict = true;
        break;
      case '--allow-missing':
        out.allowMissing = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!out.help && !out.setId && !out.dir) throw new Error('one of --set or --dir is required');
  return out;
}

function readValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function selectCases(cases: readonly EvalCase[], args: CliArgs): EvalCase[] {
  return cases.filter((entry) => {
    if (args.cases.length > 0 && !args.cases.includes(entry.caseId)) return false;
    if (args.kinds.length > 0 && !args.kinds.includes(entry.kind)) return false;
    if (args.split !== undefined && entry.split !== args.split) return false;
    return true;
  });
}

/** Build the scorable view: the ledger row plus the tool scan marker. */
function toScorable(store: EvalRunStore, runId: string): ScorableRun | null {
  const run = store.getRun(runId);
  if (!run) return null;
  return {
    run,
    tools: store.getTools(runId),
    toolsScanned: run.derivedFrom.transcript !== undefined,
  };
}

export async function runScore(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`[F302-score] ${(err as Error).message}`);
    return EXIT_BAD_INPUT;
  }

  if (args.help) {
    printHelp();
    return EXIT_OK;
  }

  let loaded: Awaited<ReturnType<typeof loadCaseSet>>;
  try {
    const dir = args.dir ?? join(args.root, args.setId ?? '');
    const setId = args.setId ?? basename(dir);
    loaded = await loadCaseSet(dir, setId);
  } catch (err) {
    console.error(`[F302-score] ${(err as Error).message}`);
    return EXIT_BAD_INPUT;
  }

  if (loaded.issues.length > 0) {
    // All-or-nothing: a half-loaded set changes the denominator without saying so.
    console.error(`[F302-score] ${loaded.issues.length} case file(s) are invalid; refusing to score a partial set`);
    for (const issue of loaded.issues) console.error(`  ${issue.file}: ${issue.issues.join('; ')}`);
    return EXIT_BAD_INPUT;
  }

  const filtered = selectCases(loaded.cases, args);
  if (filtered.length === 0) {
    console.error('[F302-score] no case matched the filters');
    return EXIT_BAD_INPUT;
  }

  const store = new EvalRunStore(args.dbPath, { readonly: true });
  await store.initialize();

  const scores: CaseScore[] = filtered.map((entry) => scoreCase(entry, toScorable(store, entry.source.ref)));
  const summary = summarize(scores);
  // Hash the *filtered* set, so the printed hash always describes the run above.
  const hash = caseSetHash(filtered);

  if (args.json) {
    console.log(
      JSON.stringify({ setId: loaded.setId, caseSetHash: hash, summary, cases: scores, db: args.dbPath }, null, 2),
    );
  } else {
    printReport(scores, summary, loaded.setId, hash, args.dbPath);
  }

  return exitCodeFor(summary, args);
}

function exitCodeFor(summary: ScoreSummary, args: CliArgs): number {
  if (summary.fail > 0) return EXIT_FAIL;
  if (summary.empty > 0) return EXIT_FAIL;
  if (summary.noRun > 0 && !args.allowMissing) return EXIT_FAIL;
  if (summary.unknown > 0 && args.strict) return EXIT_STRICT_UNKNOWN;
  return EXIT_OK;
}

function printReport(
  scores: readonly CaseScore[],
  summary: ScoreSummary,
  setId: string,
  hash: string,
  dbPath: string,
): void {
  for (const score of scores) {
    for (const line of formatCaseScore(score)) console.log(line);
  }
  console.log('');
  console.log(
    `[F302-score] set=${setId} caseSetHash=${hash.slice(0, 12)} ` +
      `cases=${summary.cases} pass=${summary.pass} fail=${summary.fail} ` +
      `unknown=${summary.unknown} miss=${summary.noRun} empty=${summary.empty}`,
  );
  console.log(`[F302-score] ledger=${dbPath}`);
  if (summary.noRun > 0) {
    console.log(
      '[F302-score] MISS means the case points at an invocation the ledger no longer has. ' +
        'Re-point it, archive it, or pass --allow-missing for a local check.',
    );
  }
  if (summary.unknown > 0) {
    console.log(
      '[F302-score] UNKN means the ledger could not prove the answer (never scanned, or the provider ' +
        'reported no numbers). It is not a pass; --strict turns it into a non-zero exit.',
    );
  }
  console.log('[F302-score] note: this scores recorded history, not the current agent build.');
}

function printHelp(): void {
  console.log(`Score eval cases against the F302 run ledger (no model calls).

Usage:
  eval-score.js --set <setId> [options]

Options:
  --set <id>            dataset under docs/harness-feedback/eval-datasets/
  --dir <path>          score an explicit directory instead of --set
  --root <path>         dataset root (default: <repo>/docs/harness-feedback/eval-datasets)
  --db <path>           ledger path (default: <repo>/event-memory.sqlite)
  --case <id>           only this case (repeatable)
  --kind <k>            only bad-case or baseline (repeatable)
  --split <s>           only dev or holdout
  --strict              unknown assertions make the exit code non-zero
  --allow-missing       do not fail when a case's run is absent from the ledger
  --json                machine-readable report
  --help                this text

Exit codes:
  0  every case passed (unknowns allowed unless --strict)
  1  a case failed, had no assertions, or pointed at a missing run
  2  unknowns present and --strict was passed
  3  bad arguments or an invalid dataset`);
}

async function main(): Promise<void> {
  try {
    const code = await runScore(process.argv.slice(2));
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    console.error('[F302-score] failed:', err);
    process.exit(1);
  }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath.length > 0 && entryPath === fileURLToPath(import.meta.url)) {
  void main();
}
