#!/usr/bin/env node

/**
 * Regression corpus: replayable assets for agent-authored verification.
 *
 * Problem
 *   An agent writes a throwaway test, runs it, sees green, and later claims
 *   "I already verified this". The file may survive, but the claim carries no
 *   evidence: nothing records what it asserted, when it last ran, or which
 *   source files it protects. The next agent inherits the memory and not the
 *   proof, so a later change can silently break an earlier guarantee.
 *
 * Shape
 *   A test file opts in with markers near the top:
 *
 *     // @invariant refund total must never go negative
 *     // @tier smoke
 *     // @covers packages/api/src/domains/memory/tool-receipt.ts
 *
 *   Markers are the source of truth. The manifest under data/regression/ is a
 *   rebuildable cache and data/ is gitignored, so this never becomes a second
 *   source of truth that drifts away from the tests themselves.
 *
 *   Only marked files enter the corpus. Everything else stays under the normal
 *   `pnpm test` umbrella. That filter is deliberate: an unmarked test is a
 *   one-off exploration, and hoarding those turns the corpus into noise.
 *
 * Commands
 *   scan      discover marked test files, rewrite the manifest
 *   status    corpus state, drift since last green run (human | --brief | --json)
 *   run       execute cases (--all, or --changed to pick by diff)
 *   probe     negate each declared @mutation; a green test under a broken
 *             implementation is reported as survived, not as a pass
 *
 * Exit codes
 *   0 success, 1 some case failed / survived a probe, 2 usage or environment error.
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');

const CORPUS_DIR = join('data', 'regression');
const MANIFEST_NAME = 'manifest.json';
const RUNS_NAME = 'runs.jsonl';

const MARK_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 180_000;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.workbuddy',
  'data',
  'tmp',
]);

const TEST_FILE_RE = /\.test\.(?:mjs|cjs|js|ts|tsx)$/;

/** Files worth reporting as "changed but unprotected". */
const SOURCE_FILE_RE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const IGNORED_CHANGE_RE = /(?:^|\/)(?:docs|data|\.workbuddy)\/|\.test\.|\.spec\.|\.d\.ts$/;

function toPosix(p) {
  return p.split(sep).join('/');
}

function readHead(absPath, bytes = MARK_BYTES) {
  const fd = openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const read = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Extract corpus markers from the head of a test file.
 * Returns null when the file never opted in.
 *
 * Only comment lines count. A marker that appears inside a string literal is
 * data, not an opt-in -- and this file's own test suite contains exactly that
 * shape, so a loose regex would make the scanner opt itself in.
 */
function readMarkLine(line) {
  const match = line.match(/^\s*(?:\/\/+|\*)\s*(@[A-Za-z][A-Za-z-]*:?)(?:\s+(.*))?$/);
  if (!match) return null;
  return { key: match[1].replace(/:$/, ''), value: (match[2] ?? '').trim() };
}

function collectMark(marks, key, value) {
  if (!value) return;
  if (key === '@invariant' && !marks.invariant) marks.invariant = value;
  else if (key === '@tier' && !marks.tierRaw) marks.tierRaw = value.toLowerCase();
  else if (key === '@covers') marks.covers.push(value.split(sep).join('/'));
  else if (key === '@mutation') {
    const parsed = parseMutation(value);
    if (parsed) marks.mutations.push(parsed);
  }
}

export function parseMarks(head) {
  const marks = { invariant: null, tierRaw: null, covers: [], mutations: [] };

  for (const line of head.split(/\r?\n/)) {
    const read = readMarkLine(line);
    if (read) collectMark(marks, read.key, read.value);
  }

  if (!marks.invariant) return null;

  return {
    invariant: marks.invariant,
    tier: marks.tierRaw === 'smoke' ? 'smoke' : 'full',
    covers: marks.covers,
    mutations: marks.mutations,
  };
}

/**
 * A mutation is data, not code: `file :: find :: replace`.
 *
 * `find` must occur exactly once, so a rename or refactor turns the probe into
 * an explicit `find-ambiguous` instead of mutating the wrong line and reporting
 * a confident, meaningless result.
 */
export function parseMutation(spec) {
  const parts = spec.split('::').map((part) => part.trim());
  if (parts.length !== 3) return null;
  const [file, find, replace] = parts;
  if (!file || !find || !replace) return null;
  if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(file)) return null;
  return { file: file.replace(/\\/g, '/'), find, replace };
}

export function applyMutation(source, mutation) {
  const occurrences = source.split(mutation.find).length - 1;
  if (occurrences === 0) return { ok: false, reason: 'find-not-found' };
  if (occurrences > 1) return { ok: false, reason: 'find-ambiguous', occurrences };

  const content = source.replace(mutation.find, () => mutation.replace);
  if (content === source) return { ok: false, reason: 'no-change' };
  return { ok: true, content };
}

export function derivePackage(relPath) {
  const parts = relPath.split('/');
  if (parts[0] !== 'packages' || parts.length < 3) return null;
  return parts[1];
}

export function deriveRunner(relPath, pkg) {
  if (!pkg) return 'node-test';
  if (pkg === 'shared') return 'vitest';
  if (pkg === 'web') return relPath.startsWith('packages/web/src/') ? 'vitest' : 'node-test';
  if (pkg === 'mcp-server') return 'node-test-tsx';
  return 'node-test';
}

export function deriveCovers(_relPath, pkg) {
  if (pkg) return [`packages/${pkg}/src`];
  return ['scripts'];
}

export function makeCaseId(relPath) {
  return relPath
    .replace(/^packages\//, '')
    .replace(/^scripts\//, 'scripts/')
    .replace(TEST_FILE_RE, '');
}

function walkTestFiles(repoRoot) {
  const found = [];
  const roots = ['packages', 'scripts'];

  const walk = (absDir) => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(absDir, entry.name));
        continue;
      }
      if (!entry.isFile() || !TEST_FILE_RE.test(entry.name)) continue;
      found.push(toPosix(relative(repoRoot, join(absDir, entry.name))));
    }
  };

  for (const root of roots) walk(join(repoRoot, root));
  return found.sort();
}

export function discoverCases(repoRoot) {
  const cases = [];
  for (const relPath of walkTestFiles(repoRoot)) {
    const marks = parseMarks(readHead(join(repoRoot, relPath)));
    if (!marks) continue;

    const pkg = derivePackage(relPath);
    const covers = marks.covers.length > 0 ? marks.covers : deriveCovers(relPath, pkg);
    cases.push({
      id: makeCaseId(relPath),
      file: relPath,
      package: pkg,
      runner: deriveRunner(relPath, pkg),
      invariant: marks.invariant,
      tier: marks.tier,
      covers,
      mutations: marks.mutations,
    });
  }
  return cases;
}

function corpusDir(repoRoot) {
  return join(repoRoot, CORPUS_DIR);
}

function manifestPath(repoRoot) {
  return join(corpusDir(repoRoot), MANIFEST_NAME);
}

function runsPath(repoRoot) {
  return join(corpusDir(repoRoot), RUNS_NAME);
}

function writeManifest(repoRoot, cases) {
  const dir = corpusDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    count: cases.length,
    cases,
  };
  writeFileSync(manifestPath(repoRoot), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

function loadManifest(repoRoot) {
  const path = manifestPath(repoRoot);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function loadRuns(repoRoot) {
  const path = runsPath(repoRoot);
  if (!existsSync(path)) return [];
  const runs = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      runs.push(JSON.parse(line));
    } catch {
      // A torn line from an interrupted run must not poison the ledger.
    }
  }
  return runs;
}

function git(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function readGitState(repoRoot) {
  const head = git(repoRoot, ['rev-parse', '--short', 'HEAD']);
  const porcelain = git(repoRoot, ['status', '--porcelain']);
  const dirty = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : [];
  return {
    head: head || null,
    dirtyFiles: dirty.map(parsePorcelainPath).filter(Boolean),
  };
}

function parsePorcelainPath(line) {
  const raw = line.slice(3).trim();
  if (!raw) return null;
  const arrow = raw.indexOf(' -> ');
  return toPosix(arrow === -1 ? raw.replace(/^"|"$/g, '') : raw.slice(arrow + 4).replace(/^"|"$/g, ''));
}

function changedSince(repoRoot, baseHead) {
  if (!baseHead) return [];
  const diff = git(repoRoot, ['diff', '--name-only', `${baseHead}..HEAD`]);
  return diff ? diff.split(/\r?\n/).filter(Boolean).map(toPosix) : [];
}

/**
 * A change to a leaf dependency invalidates every case downstream, so it
 * forces a full replay instead of a filtered one. Narrow filtering that misses
 * cross-package breakage is worse than a slow honest run.
 *
 * Test and doc edits are excluded from that decision: touching a case's own
 * file must not escalate the whole corpus.
 */
export function selectAffected(cases, changedFiles) {
  if (changedFiles.length === 0) return { cases: [], forced: false, reason: 'no changes' };

  const meaningful = changedFiles.filter((f) => !IGNORED_CHANGE_RE.test(f));
  if (meaningful.some((f) => f.startsWith('packages/shared/src/'))) {
    return { cases: [...cases], forced: true, reason: 'shared package changed' };
  }

  const hit = cases.filter((c) =>
    c.covers.some((cover) => {
      const prefix = cover.endsWith('/') ? cover : `${cover}/`;
      return changedFiles.some((f) => f === cover || f.startsWith(prefix));
    }),
  );
  return { cases: hit, forced: false, reason: `${hit.length} case(s) match the diff` };
}

export function uncoveredChanges(cases, changedFiles) {
  return changedFiles.filter((f) => {
    if (!SOURCE_FILE_RE.test(f) || IGNORED_CHANGE_RE.test(f)) return false;
    return !cases.some((c) =>
      c.covers.some((cover) => {
        const prefix = cover.endsWith('/') ? cover : `${cover}/`;
        return f === cover || f.startsWith(prefix);
      }),
    );
  });
}

function lastGreenRun(runs, cases) {
  const currentIds = new Set(cases.map((c) => c.id));
  if (currentIds.size === 0) return null;

  const byRun = new Map();
  for (const record of runs) {
    if (!record?.runId) continue;
    if (!byRun.has(record.runId)) byRun.set(record.runId, []);
    byRun.get(record.runId).push(record);
  }

  let best = null;
  for (const [runId, records] of byRun) {
    const covered = new Set(records.map((r) => r.caseId));
    const allGreen = records.every((r) => r.result === 'pass');
    const complete = [...currentIds].every((id) => covered.has(id));
    if (!allGreen || !complete) continue;
    const ts = Math.max(...records.map((r) => r.ts ?? 0));
    if (!best || ts > best.ts) best = { runId, ts, head: records[0]?.head ?? null };
  }
  return best;
}

function humanAge(ts) {
  if (!ts) return 'never';
  const delta = Date.now() - ts;
  if (delta < 60_000) return 'just now';
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function summarize(repoRoot, cases, runs, gitState) {
  const green = lastGreenRun(runs, cases);
  const sinceGreen = changedSince(repoRoot, green?.head);
  const changed = [...new Set([...gitState.dirtyFiles, ...sinceGreen])].sort();
  const affected = selectAffected(cases, changed);
  const uncovered = uncoveredChanges(cases, changed);

  return {
    count: cases.length,
    tiers: {
      smoke: cases.filter((c) => c.tier === 'smoke').length,
      full: cases.filter((c) => c.tier === 'full').length,
    },
    head: gitState.head,
    dirtyCount: gitState.dirtyFiles.length,
    lastGreen: green ? { head: green.head, at: green.ts, age: humanAge(green.ts) } : null,
    changedCount: changed.length,
    affected: affected.cases.map((c) => ({ id: c.id, tier: c.tier })),
    forced: affected.forced,
    forcedReason: affected.forced ? affected.reason : null,
    uncovered,
  };
}

function formatStatus(summary) {
  const lines = [];
  lines.push(
    `Regression corpus   ${summary.count} case(s)  (smoke ${summary.tiers.smoke}, full ${summary.tiers.full})`,
  );
  lines.push(
    `Head                ${summary.head ?? 'unknown'}${summary.dirtyCount > 0 ? `  (+${summary.dirtyCount} dirty)` : '  (clean)'}`,
  );
  lines.push(
    `Last full green     ${summary.lastGreen ? `${summary.lastGreen.age} @ ${summary.lastGreen.head}` : 'never'}`,
  );
  lines.push(`Changed since green ${summary.changedCount} file(s)`);

  if (summary.forced) {
    lines.push(`Affected cases      all (${summary.forcedReason})`);
  } else {
    lines.push(`Affected cases      ${summary.affected.length} of ${summary.count}`);
    for (const c of summary.affected) lines.push(`  - ${c.id} (${c.tier})`);
  }

  if (summary.uncovered.length > 0) {
    lines.push(`Uncovered changes   ${summary.uncovered.length} file(s)`);
    for (const f of summary.uncovered.slice(0, 10)) lines.push(`  - ${f}`);
    if (summary.uncovered.length > 10) lines.push(`  ... ${summary.uncovered.length - 10} more`);
  }

  return lines.join('\n');
}

function formatBrief(summary) {
  const green = summary.lastGreen ? `${summary.lastGreen.age} @${summary.lastGreen.head}` : 'never green';
  const dirty = summary.dirtyCount > 0 ? `+${summary.dirtyCount} dirty` : 'clean';
  const scope = summary.forced ? 'all' : `${summary.affected.length}/${summary.count}`;
  return `regression: ${summary.count} cases | green ${green} | head ${summary.head ?? 'unknown'} (${dirty}) | affected ${scope}`;
}

function buildRunEnv() {
  const home = mkdtempSync(join(tmpdir(), 'cat-cafe-regression-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, NODE_ENV: 'test' };
  // Mirrors packages/api/scripts/with-test-home.sh: tests must not inherit the
  // invoking runtime's data dirs, carriers, bind address, or default cat.
  const strip = [
    'CAT_CAFE_DATA_DIR',
    'TTS_CACHE_DIR',
    'LISTEN_MODE_DB',
    'CAT_CAFE_RUNTIME_ROOT',
    'CAT_CAFE_MCP_SERVER_PATH',
    'CAT_CAFE_WORKSPACE_ROOT',
    'CAT_CAFE_CODEX_CARRIER',
    'CAT_CAFE_CLAUDE_CARRIER',
    'API_SERVER_HOST',
    'DEFAULT_CAT_ID',
  ];
  for (const key of strip) delete env[key];
  return { env, home };
}

export function buildInvocation(testCase, repoRoot) {
  const pkgDir = testCase.package ? join(repoRoot, 'packages', testCase.package) : repoRoot;
  const relFile = toPosix(relative(pkgDir, join(repoRoot, testCase.file)));

  if (testCase.runner === 'vitest') {
    // Call vitest's entry with the current node instead of going through the
    // pnpm shim: the shim may bind a different node major than the one running
    // this script, and shell:true trips DEP0190 on Node 24.
    const vitestEntry = join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs');
    if (existsSync(vitestEntry)) {
      return { cmd: process.execPath, args: [vitestEntry, 'run', relFile], cwd: pkgDir, shell: false };
    }
    return {
      cmd: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
      args: ['exec', 'vitest', 'run', relFile],
      cwd: pkgDir,
      shell: false,
    };
  }

  const args = [];
  if (testCase.package === 'api') {
    // A bare Windows path (D:\...) is parsed as a URL scheme by --import, so
    // hand Node a file URL instead.
    args.push('--import', pathToFileURL(join(pkgDir, 'test', 'helpers', 'setup-cat-registry.js')).href);
  }
  if (testCase.runner === 'node-test-tsx') {
    args.push('--import', 'tsx');
  }
  args.push('--test', '--test-timeout=60000', relFile);

  return { cmd: process.execPath, args, cwd: pkgDir, shell: false };
}

function tail(text, lines = 25) {
  if (!text) return '';
  const all = String(text).split(/\r?\n/).filter(Boolean);
  return all.slice(-lines).join('\n');
}

function runCase(testCase, context) {
  const startedAt = Date.now();
  const invocation = buildInvocation(testCase, context.repoRoot);
  try {
    execFileSync(invocation.cmd, invocation.args, {
      cwd: invocation.cwd,
      env: context.env,
      encoding: 'utf8',
      timeout: context.timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: invocation.shell,
    });
    return { result: 'pass', durationMs: Date.now() - startedAt, detail: '' };
  } catch (error) {
    const timedOut = error?.killed || error?.signal;
    return {
      result: timedOut ? 'timeout' : 'fail',
      durationMs: Date.now() - startedAt,
      detail: tail(`${error?.stdout ?? ''}\n${error?.stderr ?? ''}`),
    };
  }
}

function recordRun(repoRoot, rows) {
  const dir = corpusDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  appendFileSync(runsPath(repoRoot), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

const PROBES_NAME = 'probes.jsonl';
const PROBE_JOURNAL = 'probe-journal.json';
const PROBE_UNREACHED = "throw new Error('regression-probe-unreached');";

const PROBE_LABEL = {
  killed: 'killed  ',
  survived: 'SURVIVED',
  unreached: 'unreached',
  invalid: 'invalid ',
  'baseline-red': 'red-base',
};

function probesPath(repoRoot) {
  return join(corpusDir(repoRoot), PROBES_NAME);
}

function journalPath(repoRoot) {
  return join(corpusDir(repoRoot), PROBE_JOURNAL);
}

/**
 * A probe rewrites a real source file, so an interrupted run must not leave the
 * tree mutated. The journal holds the exact bytes before the first write and is
 * removed only after they are back on disk; the next run replays it first.
 */
export function recoverInterruptedProbe(repoRoot) {
  const path = journalPath(repoRoot);
  if (!existsSync(path)) return null;

  let record;
  try {
    record = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    rmSync(path, { force: true });
    return null;
  }
  if (!record?.file || typeof record.original !== 'string') {
    rmSync(path, { force: true });
    return null;
  }

  writeFileSync(record.file, record.original, 'utf8');
  rmSync(path, { force: true });
  return record.file;
}

function withMutatedFile(repoRoot, absPath, content, fn) {
  const original = readFileSync(absPath, 'utf8');
  const journal = journalPath(repoRoot);
  mkdirSync(corpusDir(repoRoot), { recursive: true });
  writeFileSync(journal, JSON.stringify({ file: absPath, original }), 'utf8');
  try {
    writeFileSync(absPath, content, 'utf8');
    return fn();
  } finally {
    writeFileSync(absPath, original, 'utf8');
    rmSync(journal, { force: true });
  }
}

/**
 * `survived` means the test ran against a broken implementation and stayed
 * green. `unreached` means the test never loaded the mutated file at all --
 * a wrong target, not a weak assertion. Collapsing them would blame the test
 * for a path mistake, which is the usual failure mode when a package compiles
 * to dist and the mutation lands in src.
 */
export function classifyProbe(mutatedRun, reachRun) {
  if (mutatedRun.result !== 'pass') return 'killed';
  if (!reachRun || reachRun.result === 'pass') return 'unreached';
  return 'survived';
}

function probeMutation(testCase, mutation, context) {
  const absPath = join(context.repoRoot, mutation.file);
  const base = { caseId: testCase.id, target: mutation.file, find: mutation.find };

  if (!existsSync(absPath)) {
    return { ...base, outcome: 'invalid', reason: 'target-missing', durationMs: 0 };
  }

  const source = readFileSync(absPath, 'utf8');
  const applied = applyMutation(source, mutation);
  if (!applied.ok) {
    return { ...base, outcome: 'invalid', reason: applied.reason, durationMs: 0 };
  }

  const startedAt = Date.now();
  const baseline = runCase(testCase, context);
  if (baseline.result !== 'pass') {
    return {
      ...base,
      outcome: 'baseline-red',
      reason: baseline.result,
      durationMs: Date.now() - startedAt,
      detail: baseline.detail,
    };
  }

  let mutated;
  try {
    mutated = withMutatedFile(context.repoRoot, absPath, applied.content, () => runCase(testCase, context));
  } catch (error) {
    return {
      ...base,
      outcome: 'invalid',
      reason: `restore-failed: ${error?.message ?? error}`,
      durationMs: Date.now() - startedAt,
    };
  }

  if (mutated.result !== 'pass') {
    return { ...base, outcome: 'killed', reason: mutated.result, durationMs: Date.now() - startedAt };
  }

  // Still green: decide whether that is a weak test or a missed target.
  const poisoned = `${PROBE_UNREACHED}\n${source}`;
  const reach = withMutatedFile(context.repoRoot, absPath, poisoned, () => runCase(testCase, context));

  return {
    ...base,
    outcome: classifyProbe(mutated, reach),
    reason: reach.result === 'pass' ? 'target-not-loaded' : 'assertions-too-weak',
    durationMs: Date.now() - startedAt,
  };
}

function recordProbes(repoRoot, rows) {
  const dir = corpusDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  appendFileSync(probesPath(repoRoot), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function reportProbe(testCase, outcome) {
  const seconds = (outcome.durationMs / 1000).toFixed(1);
  console.log(`  [${PROBE_LABEL[outcome.outcome]}] ${testCase.id}  ${seconds}s  ${outcome.target}`);
  if (outcome.outcome === 'killed') return;

  console.log(`             ${outcome.reason}`);
  if (!outcome.detail) return;
  console.log(
    outcome.detail
      .split('\n')
      .map((line) => `             ${line}`)
      .join('\n'),
  );
}

function newProbeTally() {
  return { killed: 0, survived: 0, unreached: 0, invalid: 0, 'baseline-red': 0 };
}

function executeProbes(selected, context, head, rows, tally) {
  for (const testCase of selected) {
    for (const mutation of testCase.mutations) {
      const outcome = probeMutation(testCase, mutation, context);
      tally[outcome.outcome] += 1;
      reportProbe(testCase, outcome);
      rows.push({ ts: Date.now(), head, ...outcome });
    }
  }
}

function reportProbeTally(tally) {
  console.log(
    `Probe summary: ${tally.killed} killed, ${tally.survived} survived, ` +
      `${tally.unreached} unreached, ${tally.invalid} invalid, ${tally['baseline-red']} baseline-red.`,
  );
  if (tally.survived > 0) console.log('  survived  = the test ran against broken code and stayed green.');
  if (tally.unreached > 0) console.log('  unreached = the test never loaded the mutated file (wrong target).');

  return tally.survived + tally.unreached + tally.invalid + tally['baseline-red'];
}

function selectProbeCases(armed, flags) {
  const onlyCase = typeof flags.get('case') === 'string' ? flags.get('case') : null;
  const tier = typeof flags.get('tier') === 'string' ? flags.get('tier') : null;
  const pool = onlyCase ? armed.filter((c) => c.id === onlyCase) : armed;
  return { selected: applyTier(pool, tier), onlyCase, tier };
}

function cmdProbe(repoRoot, flags) {
  const recovered = recoverInterruptedProbe(repoRoot);
  if (recovered) console.log(`Recovered an interrupted probe: ${recovered}`);

  // Rebuild from the files rather than trusting the manifest: an added or
  // edited @mutation must arm immediately, not after someone remembers to scan.
  const cases = discoverCases(repoRoot);
  writeManifest(repoRoot, cases);
  const armed = cases.filter((c) => Array.isArray(c.mutations) && c.mutations.length > 0);

  if (armed.length === 0) {
    console.log(
      'No case declares a @mutation, so nothing can be negated.\n' +
        'Add one line to a marked test file:\n' +
        '  // @mutation <file> :: <find> :: <replace>',
    );
    return 0;
  }

  const { selected, onlyCase, tier } = selectProbeCases(armed, flags);
  if (selected.length === 0) {
    console.log(`No armed case matched (case=${onlyCase ?? 'any'}, tier=${tier ?? 'any'}).`);
    return 2;
  }

  const pending = cases.length - armed.length;
  if (pending > 0) console.log(`${pending} case(s) have no @mutation and cannot be negated yet.`);

  const total = selected.reduce((sum, c) => sum + c.mutations.length, 0);
  const timeoutMs = Number(flags.get('timeout') ?? DEFAULT_TIMEOUT_MS);
  const { env, home } = buildRunEnv();
  const head = readGitState(repoRoot).head;
  console.log(`Probing ${selected.length} case(s) with ${total} mutation(s) on ${head ?? 'unknown'}`);

  const rows = [];
  const tally = newProbeTally();
  try {
    executeProbes(selected, { repoRoot, env, timeoutMs }, head, rows, tally);
  } finally {
    rmSync(home, { recursive: true, force: true });
    if (rows.length > 0) recordProbes(repoRoot, rows);
  }

  return reportProbeTally(tally) === 0 ? 0 : 1;
}

function parseArgs(argv) {
  const flags = new Map();
  const rest = [];
  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq === -1) flags.set(body, true);
    else flags.set(body.slice(0, eq), body.slice(eq + 1));
  }
  return { flags, rest };
}

function repoRootFrom(flags) {
  const override = flags.get('repo');
  return typeof override === 'string' ? resolve(override) : DEFAULT_REPO_ROOT;
}

function requireCases(repoRoot) {
  const manifest = loadManifest(repoRoot);
  if (manifest?.cases?.length) return manifest.cases;
  const cases = discoverCases(repoRoot);
  if (cases.length === 0) {
    console.log(
      'No marked cases found. Add markers to a test file:\n' +
        '  // @invariant <what must stay true>\n' +
        '  // @tier smoke\n' +
        '  // @covers packages/<pkg>/src/<area>',
    );
    return [];
  }
  writeManifest(repoRoot, cases);
  return cases;
}

function cmdScan(repoRoot) {
  const cases = discoverCases(repoRoot);
  writeManifest(repoRoot, cases);
  console.log(`Scanned: ${cases.length} case(s) -> ${toPosix(relative(repoRoot, manifestPath(repoRoot)))}`);
  for (const c of cases) console.log(`  ${c.id}  [${c.tier}]  covers ${c.covers.join(', ')}`);
  return 0;
}

function cmdStatus(repoRoot, flags) {
  const cases = requireCases(repoRoot);
  if (cases.length === 0) return 0;

  const summary = summarize(repoRoot, cases, loadRuns(repoRoot), readGitState(repoRoot));
  if (flags.get('json')) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (flags.get('brief')) {
    console.log(formatBrief(summary));
  } else {
    console.log(formatStatus(summary));
  }
  return 0;
}

function collectChanged(repoRoot, gitState, green) {
  const sinceGreen = changedSince(repoRoot, green?.head);
  return [...new Set([...gitState.dirtyFiles, ...sinceGreen])].sort();
}

function resolveSelection(cases, flags, repoRoot, gitState) {
  const onlyCase = typeof flags.get('case') === 'string' ? flags.get('case') : null;
  if (onlyCase) {
    return { selected: cases.filter((c) => c.id === onlyCase), scope: 'single', notice: null };
  }
  if (flags.get('all')) {
    return { selected: [...cases], scope: 'all', notice: null };
  }

  const green = lastGreenRun(loadRuns(repoRoot), cases);
  const affected = selectAffected(cases, collectChanged(repoRoot, gitState, green));
  return {
    selected: affected.cases,
    scope: affected.forced ? 'all' : 'changed',
    notice: affected.forced ? `Scope forced to all: ${affected.reason}` : null,
  };
}

function reportOutcome(testCase, outcome) {
  const seconds = (outcome.durationMs / 1000).toFixed(1);
  const mark = outcome.result === 'pass' ? 'pass' : 'FAIL';
  console.log(`  [${mark}] ${testCase.id}  ${seconds}s`);
  if (outcome.result === 'pass' || !outcome.detail) return;
  console.log(
    outcome.detail
      .split('\n')
      .map((line) => `         ${line}`)
      .join('\n'),
  );
}

function executeCases(selected, rows, options) {
  let failures = 0;
  for (const testCase of selected) {
    const outcome = runCase(testCase, options.context);
    reportOutcome(testCase, outcome);
    if (outcome.result !== 'pass') failures += 1;
    rows.push({
      runId: options.runId,
      ts: Date.now(),
      head: options.gitState.head,
      dirty: options.gitState.dirtyFiles.length > 0,
      scope: options.scope,
      caseId: testCase.id,
      tier: testCase.tier,
      result: outcome.result,
      durationMs: outcome.durationMs,
    });
  }
  return failures;
}

function emptySelectionMessage(selection, tier) {
  return selection.scope === 'changed'
    ? 'Nothing to replay: no case covers the current diff. Use --all to force.'
    : `No cases matched (tier=${tier ?? 'any'}).`;
}

function printPlan(selected, scope) {
  console.log(`Would run ${selected.length} case(s) [scope=${scope}]:`);
  for (const c of selected) console.log(`  ${c.id} (${c.tier}) from ${c.file}`);
}

function applyTier(cases, tier) {
  return tier ? cases.filter((c) => c.tier === tier) : cases;
}

function runSummary(failures, total) {
  return failures === 0 ? `All ${total} case(s) passed.` : `${failures} of ${total} case(s) failed.`;
}

function cmdRun(repoRoot, flags) {
  const cases = requireCases(repoRoot);
  if (cases.length === 0) return 0;

  const gitState = readGitState(repoRoot);
  const selection = resolveSelection(cases, flags, repoRoot, gitState);
  if (selection.notice) console.log(selection.notice);

  const tier = typeof flags.get('tier') === 'string' ? flags.get('tier') : null;
  const selected = applyTier(selection.selected, tier);

  if (selected.length === 0) {
    console.log(emptySelectionMessage(selection, tier));
    return 0;
  }
  if (flags.get('dry-run')) {
    printPlan(selected, selection.scope);
    return 0;
  }

  const timeoutMs = Number(flags.get('timeout') ?? DEFAULT_TIMEOUT_MS);
  const { env, home } = buildRunEnv();
  const runId = `${gitState.head ?? 'nogit'}-${Date.now()}`;
  const rows = [];
  let failures = 0;

  console.log(`Running ${selected.length} case(s) [scope=${selection.scope}] on ${gitState.head ?? 'unknown'}`);

  try {
    failures = executeCases(selected, rows, {
      context: { repoRoot, env, timeoutMs },
      runId,
      gitState,
      scope: selection.scope,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    if (rows.length > 0) recordRun(repoRoot, rows);
  }

  console.log(runSummary(failures, selected.length));
  return failures === 0 ? 0 : 1;
}

function usage() {
  console.log(
    [
      'Usage: node scripts/regression-corpus.mjs <command> [options]',
      '',
      'Commands',
      '  scan                          discover marked cases, rewrite manifest',
      '  status [--json|--brief]       corpus state and drift since last green',
      '  run [--changed|--all]         execute cases',
      '  probe [--case=<id>]           negate @mutations and expect red',
      '',
      'Run options',
      '  --changed        only cases a diff can affect (default)',
      '  --all            every case',
      '  --case=<id>      a single case',
      '  --tier=smoke     restrict to a tier',
      '  --dry-run        print the plan without executing',
      '  --timeout=<ms>   per-case timeout (default 180000)',
      '',
      'Probe note',
      '  A probe temporarily rewrites the file named in @mutation and restores it.',
      '  Do not edit that file while a probe is running.',
    ].join('\n'),
  );
}

export function main(argv = process.argv.slice(2)) {
  const { flags, rest } = parseArgs(argv);
  const command = rest[0] ?? 'status';
  const repoRoot = repoRootFrom(flags);

  switch (command) {
    case 'scan':
      return cmdScan(repoRoot);
    case 'status':
      return cmdStatus(repoRoot, flags);
    case 'run':
      return cmdRun(repoRoot, flags);
    case 'probe':
      return cmdProbe(repoRoot, flags);
    case 'help':
    case '--help':
      usage();
      return 0;
    default:
      usage();
      return 2;
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main();
}
