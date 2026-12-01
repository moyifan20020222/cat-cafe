/**
 * F302 Phase B — freeze one real invocation into a case.
 *
 * The missing half of every eval setup is not the runner, it is the *supply of
 * cases*. People collect bad cases by hand, in chat, in their head, and lose
 * them. This command turns "that turn went wrong" into a file in the repo:
 *
 *   eval-case:freeze inv_01J... --set agent-run-core --kind bad-case
 *
 * What it deliberately does NOT do: write the expectations. Deriving them from
 * what the run did would produce a case that can only ever pass — the most
 * expensive kind of green. `observed` records the facts, `expectation` stays
 * empty, and the case fails loudly (`EMPTY`) until a human writes down what
 * correct means. That failure is the TODO.
 *
 * Fixtures are archived raw, so a secret scan runs before writing: a transcript
 * is the whole conversation, including anything a user pasted into it.
 */

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { type EvalRunRecord, EvalRunStore } from '../domains/memory/EvalRunStore.js';
import { type EvalCaseKind, type EvalCaseSplit, parseCase } from '../domains/memory/eval-case.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import {
  groupInvocationEvents,
  type RebuiltRun,
  rebuildRun,
  type TranscriptEventLike,
} from './eval-run-backfill/core.js';
import { discoverSessions, readTranscriptEvents } from './eval-run-backfill.js';

interface CliArgs {
  invocationId: string;
  setId: string;
  root: string;
  dbPath: string;
  dataDir: string;
  kind: EvalCaseKind;
  split: EvalCaseSplit;
  title: string | undefined;
  caseId: string | undefined;
  owner: string | undefined;
  noFixture: boolean;
  allowSecrets: boolean;
  force: boolean;
  dryRun: boolean;
  help: boolean;
}

const EXIT_OK = 0;
const EXIT_BAD_INPUT = 1;

export function parseArgs(argv: readonly string[]): CliArgs {
  const root = findMonorepoRoot(process.cwd());
  const out: CliArgs = {
    invocationId: '',
    setId: '',
    root: join(root, 'docs', 'harness-feedback', 'eval-datasets'),
    dbPath: existsSync(join(root, 'event-memory.sqlite'))
      ? join(root, 'event-memory.sqlite')
      : join(root, 'packages', 'api', 'event-memory.sqlite'),
    dataDir: join(root, 'data', 'transcripts'),
    kind: 'bad-case',
    split: 'dev',
    title: undefined,
    caseId: undefined,
    owner: undefined,
    noFixture: false,
    allowSecrets: false,
    force: false,
    dryRun: false,
    help: false,
  };

  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '') continue;
    switch (arg) {
      case '--set':
        out.setId = readValue(argv, i, '--set');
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
      case '--data-dir':
        out.dataDir = resolve(readValue(argv, i, '--data-dir'));
        i++;
        break;
      case '--title':
        out.title = readValue(argv, i, '--title');
        i++;
        break;
      case '--case-id':
        out.caseId = readValue(argv, i, '--case-id');
        i++;
        break;
      case '--owner':
        out.owner = readValue(argv, i, '--owner');
        i++;
        break;
      case '--kind': {
        const kind = readValue(argv, i, '--kind');
        if (kind !== 'bad-case' && kind !== 'baseline') throw new Error('--kind must be bad-case or baseline');
        out.kind = kind;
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
      case '--no-fixture':
        out.noFixture = true;
        break;
      case '--allow-secrets':
        out.allowSecrets = true;
        break;
      case '--force':
        out.force = true;
        break;
      case '--dry-run':
        out.dryRun = true;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(arg);
    }
  }

  const first = positional[0];
  if (first !== undefined) out.invocationId = first;
  if (!out.help && !out.invocationId) throw new Error('an invocation id is required');
  if (!out.help && !out.setId) throw new Error('--set is required (which dataset this case belongs to)');
  return out;
}

function readValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

interface Located {
  threadId: string;
  catId: string;
  sessionId: string;
  events: TranscriptEventLike[];
  run: EvalRunRecord | null;
  rebuilt: RebuiltRun | null;
  via: 'ledger' | 'scan';
}

/**
 * Find the transcript for one invocation.
 *
 * The ledger row knows where to look (thread/cat/session), so the common path is
 * one file read. The scan is the fallback for rows the ledger never wrote — a
 * crash before `finalize`, or a turn older than the ledger itself.
 */
async function locate(args: CliArgs, store: EvalRunStore): Promise<Located | null> {
  // A ledger from before this feature has no run tables; the store reports that
  // as "no row", which is what the transcript scan below exists to handle.
  const run = store.getRun(args.invocationId);

  if (run?.sessionId) {
    const dir = join(args.dataDir, 'threads', run.threadId, run.catId, 'sessions', run.sessionId);
    // Sealed first, live second: a session that is still open (or died without
    // sealing) only has the live copy, and that is often the run worth freezing.
    for (const file of ['events.jsonl', 'events.live.jsonl'] as const) {
      const jsonl = join(dir, file);
      if (!existsSync(jsonl)) continue;
      const read = await readTranscriptEvents(jsonl);
      const found = pickInvocation(read.events, args.invocationId);
      if (found) {
        return {
          threadId: run.threadId,
          catId: run.catId,
          sessionId: run.sessionId,
          events: found.events,
          run,
          rebuilt: found.rebuilt,
          via: 'ledger',
        };
      }
    }
  }

  const { sessions } = await discoverSessions(args.dataDir, { includeLive: true });
  for (const session of sessions) {
    const read = await readTranscriptEvents(join(session.dir, session.file));
    const found = pickInvocation(read.events, args.invocationId);
    if (found) {
      return {
        threadId: session.threadId,
        catId: session.catId,
        sessionId: session.sessionId,
        events: found.events,
        run,
        rebuilt: found.rebuilt,
        via: 'scan',
      };
    }
  }
  return null;
}

function pickInvocation(
  events: readonly TranscriptEventLike[],
  invocationId: string,
): { events: TranscriptEventLike[]; rebuilt: RebuiltRun | null } | null {
  const owned = events.filter((entry) => entry.invocationId === invocationId);
  if (owned.length === 0) return null;
  const slice = groupInvocationEvents(events).find((entry) => entry.runId === invocationId);
  return { events: owned, rebuilt: slice ? rebuildRun(slice) : null };
}

const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'anthropic/openai key', pattern: /sk-[A-Za-z0-9_-]{16,}/ },
  { name: 'aws access key', pattern: /AKIA[0-9A-Z]{16}/ },
  { name: 'github token', pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'bearer token', pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/ },
];

/** Returns the names of secret patterns found, plus how many lines matched. */
export function scanForSecrets(text: string): { hits: string[]; lines: number } {
  const hits = new Set<string>();
  let lines = 0;
  for (const line of text.split('\n')) {
    let matched = false;
    for (const entry of SECRET_PATTERNS) {
      if (entry.pattern.test(line)) {
        hits.add(entry.name);
        matched = true;
      }
    }
    if (matched) lines++;
  }
  return { hits: [...hits], lines };
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function deriveCaseId(args: CliArgs): string {
  if (args.caseId) return args.caseId;
  const fromTitle = args.title ? slugify(args.title) : '';
  if (fromTitle.length > 0) return fromTitle;
  return `run-${args.invocationId
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(-8)
    .toLowerCase()}`;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

/** Hand-built so the comment block survives; the loader round-trips it in tests. */
export function renderCaseYaml(input: {
  caseId: string;
  kind: EvalCaseKind;
  split: EvalCaseSplit;
  title: string;
  invocationId: string;
  frozenAt: string;
  fixture: string | undefined;
  owner: string | undefined;
  observed: {
    status?: string;
    durationMs?: number | null;
    terminalReason?: string | null;
    toolSequence: string[];
    inputTokens?: number | null;
    costUsd?: number | null;
  };
}): string {
  const lines: string[] = [];
  lines.push(`# F302 eval case — frozen evidence, not a specification.`);
  lines.push(`# 观察到的行为记在 observed 里；expectation 必须由人写，不能由观察推导。`);
  lines.push(`# 写完断言后跑：pnpm --filter @cat-cafe/api eval:score --set <setId> --case ${input.caseId}`);
  lines.push(`caseId: ${input.caseId}`);
  lines.push('version: 1');
  lines.push(`kind: ${input.kind}`);
  lines.push(`split: ${input.split}`);
  lines.push(`title: ${quote(input.title)}`);
  lines.push('source:');
  lines.push('  kind: incident');
  lines.push(`  ref: ${quote(input.invocationId)}`);
  lines.push(`  frozenAt: ${quote(input.frozenAt)}`);
  if (input.fixture) lines.push(`  fixture: ${quote(input.fixture)}`);
  if (input.owner) {
    lines.push('authority:');
    lines.push(`  owner: ${quote(input.owner)}`);
  }
  lines.push('observed:');
  lines.push(...renderObserved(input.observed));
  lines.push('expectation:');
  lines.push('  assertions: []');
  lines.push(...renderAssertionHints(input.observed.toolSequence));
  return `${lines.join('\n')}\n`;
}

type ObservedInput = {
  status?: string;
  durationMs?: number | null;
  terminalReason?: string | null;
  toolSequence: string[];
  inputTokens?: number | null;
  costUsd?: number | null;
};

function renderScalar(label: string, value: number | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  return `  ${label}: ${value}`;
}

function renderObserved(observed: ObservedInput): string[] {
  const lines: string[] = [];
  if (observed.status) lines.push(`  status: ${observed.status}`);
  const scalars = [
    renderScalar('durationMs', observed.durationMs),
    observed.terminalReason ? `  terminalReason: ${quote(observed.terminalReason)}` : undefined,
    renderScalar('inputTokens', observed.inputTokens),
    renderScalar('costUsd', observed.costUsd),
  ];
  for (const line of scalars) if (line) lines.push(line);

  if (observed.toolSequence.length === 0) {
    lines.push('  toolSequence: []');
    return lines;
  }
  lines.push('  toolSequence:');
  for (const name of observed.toolSequence) lines.push(`    - ${quote(name)}`);
  return lines;
}

/**
 * Hints, not expectations. They are comments on purpose: copying the observed
 * sequence into assertions produces a test that can only ever pass.
 */
function renderAssertionHints(toolSequence: readonly string[]): string[] {
  const lines = [
    '  # 上面故意是空的：空断言在评分时是 EMPTY（红），不是 PASS。',
    '  # 从下面挑你要固化的意图，改写 observed 时不要照抄工具序列：',
  ];
  for (const name of [...new Set(toolSequence)].slice(0, 4)) {
    lines.push(`  # - { type: tool-called, name: ${quote(name)}, atLeast: 1 }`);
  }
  lines.push('  # - { type: no-tool-errors }');
  lines.push('  # - { type: max-tool-count, value: 12 }');
  lines.push('  # - { type: max-input-tokens, value: 60000 }');
  lines.push('  # - { type: max-duration-ms, value: 30000 }');
  return lines;
}

export async function runFreeze(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`[F302-freeze] ${(err as Error).message}`);
    return EXIT_BAD_INPUT;
  }
  if (args.help) {
    printHelp();
    return EXIT_OK;
  }

  const store = new EvalRunStore(args.dbPath, { readonly: true });
  await store.initialize();

  const located = await locate(args, store);
  if (!located) {
    console.error(`[F302-freeze] no transcript found for ${args.invocationId} under ${args.dataDir}`);
    console.error('[F302-freeze] pass --data-dir if the transcripts live elsewhere.');
    return EXIT_BAD_INPUT;
  }

  const rebuilt = located.rebuilt;
  const ledgerTools = store.getTools(args.invocationId);
  const toolSequence = rebuilt
    ? rebuilt.tools.map((tool) => tool.name)
    : ledgerTools.filter((tool) => tool.phase === 'execution').map((tool) => tool.name);

  const caseId = deriveCaseId(args);
  const title = args.title ?? `Frozen from ${args.invocationId}`;
  const setDir = join(args.root, args.setId);
  const fixtureRel = args.noFixture ? undefined : `fixtures/${caseId}/transcript.jsonl`;
  const casePath = join(setDir, `${caseId}.yaml`);

  if (existsSync(casePath) && !args.force) {
    console.error(`[F302-freeze] ${casePath} already exists; pass --force to overwrite`);
    return EXIT_BAD_INPUT;
  }

  const fixtureText = located.events.map((entry) => JSON.stringify(entry)).join('\n');
  const secretScan = args.noFixture ? { hits: [], lines: 0 } : scanForSecrets(fixtureText);
  if (secretScan.hits.length > 0 && !args.allowSecrets) {
    console.error(
      `[F302-freeze] refusing to archive a fixture: ${secretScan.lines} line(s) look like ${secretScan.hits.join(', ')}`,
    );
    console.error('[F302-freeze] re-run with --no-fixture to keep the case without the transcript,');
    console.error('               或先脱敏，确实要原样存档再加 --allow-secrets。');
    return EXIT_BAD_INPUT;
  }

  const yaml = renderCaseYaml({
    caseId,
    kind: args.kind,
    split: args.split,
    title,
    invocationId: args.invocationId,
    frozenAt: new Date().toISOString(),
    fixture: fixtureRel,
    owner: args.owner,
    observed: {
      ...(rebuilt ? { status: rebuilt.status } : located.run ? { status: located.run.status } : {}),
      durationMs: rebuilt ? rebuilt.durationMs : (located.run?.durationMs ?? null),
      terminalReason: rebuilt ? rebuilt.terminalReason : (located.run?.terminalReason ?? null),
      toolSequence,
      inputTokens: (rebuilt ? rebuilt.usage?.inputTokens : located.run?.usage?.inputTokens) ?? null,
      costUsd: (rebuilt ? rebuilt.usage?.costUsd : located.run?.usage?.costUsd) ?? null,
    },
  });

  // A generator that can emit a file the loader rejects is worse than no
  // generator: the failure surfaces later, in someone else's run.
  const selfCheck = parseCase(parseYaml(yaml));
  if (!selfCheck.ok) {
    console.error('[F302-freeze] internal error: generated YAML does not parse back');
    for (const issue of selfCheck.issues) console.error(`  ${issue}`);
    return EXIT_BAD_INPUT;
  }

  if (args.dryRun) {
    console.log(yaml);
    console.log(`[F302-freeze] dry run: would write ${casePath}${fixtureRel ? ` + ${fixtureRel}` : ''}`);
    return EXIT_OK;
  }

  await mkdir(setDir, { recursive: true });
  await writeFile(casePath, yaml, 'utf-8');
  if (fixtureRel && fixtureText.length > 0) {
    await mkdir(join(setDir, 'fixtures', caseId), { recursive: true });
    await writeFile(join(setDir, fixtureRel), `${fixtureText}\n`, 'utf-8');
  }

  console.log(`[F302-freeze] wrote ${casePath}`);
  if (fixtureRel) console.log(`[F302-freeze] wrote ${join(setDir, fixtureRel)}`);
  console.log(`[F302-freeze] source=${located.via} run=${args.invocationId} tools=${toolSequence.length}`);
  if (!rebuilt) {
    console.log('[F302-freeze] ledger row missing — observed came from the DB only, tool list may be incomplete');
  }
  if (rebuilt && rebuilt.statusBasis === 'incomplete') {
    console.log('[F302-freeze] note: the run never emitted `done`; this is a crashed/incomplete run.');
  }
  console.log('[F302-freeze] expectations are empty on purpose. Edit the YAML, then:');
  console.log(
    `  pnpm --filter @cat-cafe/api build && node packages/api/dist/scripts/eval-score.js ` +
      `--set ${args.setId} --case ${caseId}`,
  );
  return EXIT_OK;
}

function printHelp(): void {
  console.log(`Freeze one invocation into an F302 eval case.

Usage:
  eval-case-freeze.js <invocationId> --set <setId> [options]

Options:
  --set <id>         dataset under docs/harness-feedback/eval-datasets/
  --root <path>      dataset root (default: <repo>/docs/harness-feedback/eval-datasets)
  --db <path>        ledger path (default: <repo>/event-memory.sqlite)
  --data-dir <path>  transcripts root (default: <repo>/data/transcripts)
  --kind <k>         bad-case (default) or baseline
  --split <s>        dev (default) or holdout
  --title <text>     one line describing the behaviour; also used to derive caseId
  --case-id <id>     explicit case id (lowercase, digits, dashes)
  --owner <name>     who owns the expectation
  --no-fixture       do not archive the transcript (case only)
  --allow-secrets    archive the fixture even if it looks like it contains keys
  --force            overwrite an existing case file
  --dry-run          print the YAML without writing
  --help             this text`);
}

async function main(): Promise<void> {
  try {
    const code = await runFreeze(process.argv.slice(2));
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    console.error('[F302-freeze] failed:', err);
    process.exit(1);
  }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath.length > 0 && entryPath === fileURLToPath(import.meta.url)) {
  void main();
}
