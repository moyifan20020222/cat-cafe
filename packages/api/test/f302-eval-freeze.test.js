// @ts-check

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';
import { EvalRunStore } from '../dist/domains/memory/EvalRunStore.js';
import { parseCase } from '../dist/domains/memory/eval-case.js';
import { runFreeze } from '../dist/scripts/eval-case-freeze.js';
import { loadCaseSet } from '../dist/scripts/eval-case-loader.js';
import { runScore } from '../dist/scripts/eval-score.js';

const T0 = 1_770_000_000_000;
const INV = 'inv_01JBADCASE';
const THREAD = 'thr_1';
const CAT = 'opus';
const SESSION = 'sess_1';

function events(invocationId, { secret = false } = {}) {
  const base = { v: 1, threadId: THREAD, catId: CAT, sessionId: SESSION, invocationId };
  const entries = [
    {
      ...base,
      eventNo: 0,
      t: T0,
      event: { type: 'text', content: secret ? 'key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA' : 'hi' },
    },
    {
      ...base,
      eventNo: 1,
      t: T0 + 100,
      event: { type: 'tool_use', toolName: 'Read', toolUseId: 'u1', toolInput: { p: 'a' } },
    },
    { ...base, eventNo: 2, t: T0 + 180, event: { type: 'tool_result', toolUseId: 'u1', content: 'abc' } },
    {
      ...base,
      eventNo: 3,
      t: T0 + 300,
      event: { type: 'done', metadata: { usage: { inputTokens: 850, outputTokens: 30, costUsd: 0.004 } } },
    },
  ];
  return entries;
}

async function makeWorld({ secret = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'F302-freeze-'));
  const dataDir = join(root, 'data');
  const sessionDir = join(dataDir, 'threads', THREAD, CAT, 'sessions', SESSION);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'events.jsonl'),
    `${events(INV, { secret })
      .map((entry) => JSON.stringify(entry))
      .join('\n')}\n`,
    'utf-8',
  );

  const dbPath = join(root, 'event-memory.sqlite');
  const store = new EvalRunStore(dbPath);
  await store.initialize();
  store.startRun({
    runId: INV,
    threadId: THREAD,
    catId: CAT,
    startedAt: T0,
    derivedFrom: { invocationRecord: 'rec_1' },
  });
  store.finalizeRun({
    runId: INV,
    status: 'succeeded',
    endedAt: T0 + 300,
    durationMs: 300,
    usage: { inputTokens: 850, costUsd: 0.004 },
    toolCallCount: 1,
    sessionId: SESSION,
    derivedFrom: { transcript: { sessionId: SESSION, fromEventNo: 0, toEventNo: 3 } },
  });
  store.recordTools(INV, [{ index: 0, name: 'Read', ms: 80, ok: true }]);

  return { root, dataDir, dbPath, datasetRoot: join(root, 'datasets') };
}

async function freeze(args) {
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts) => logs.push(parts.join(' '));
  console.error = (...parts) => errors.push(parts.join(' '));
  try {
    const code = await runFreeze(args);
    return { code, out: logs.join('\n'), err: errors.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

async function score(args) {
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts) => logs.push(parts.join(' '));
  console.error = (...parts) => errors.push(parts.join(' '));
  try {
    const code = await runScore(args);
    return { code, out: logs.join('\n'), err: errors.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe('eval-case-freeze → eval-score', () => {
  let world;

  before(async () => {
    world = await makeWorld();
  });

  const freezeArgs = (extra = []) => [
    INV,
    '--set',
    'demo',
    '--root',
    world.datasetRoot,
    '--db',
    world.dbPath,
    '--data-dir',
    world.dataDir,
    '--title',
    'read before answering',
    '--case-id',
    'read-before-answer',
    ...extra,
  ];

  it('freezes the invocation into a case plus a fixture', async () => {
    const result = await freeze(freezeArgs());
    assert.equal(result.code, 0, result.out + result.err);

    const casePath = join(world.datasetRoot, 'demo', 'read-before-answer.yaml');
    const fixturePath = join(world.datasetRoot, 'demo', 'fixtures', 'read-before-answer', 'transcript.jsonl');
    assert.equal(existsSync(casePath), true, 'case file must exist');
    assert.equal(existsSync(fixturePath), true, 'fixture must be archived');

    const parsed = parseCase(parseYaml(readFileSync(casePath, 'utf-8')));
    assert.equal(parsed.ok, true, parsed.issues.join('; '));
    assert.equal(parsed.case.source.ref, INV);
    assert.deepEqual(parsed.case.observed.toolSequence, ['Read']);
    assert.equal(parsed.case.observed.inputTokens, 850);
    assert.deepEqual(parsed.case.expectation.assertions, [], 'freeze must not turn observation into expectation');

    const set = await loadCaseSet(join(world.datasetRoot, 'demo'), 'demo');
    assert.equal(set.issues.length, 0);
    assert.equal(set.cases.length, 1);
  });

  it('scores the frozen case as EMPTY, so the missing expectation is visible', async () => {
    const result = await score([
      '--dir',
      join(world.datasetRoot, 'demo'),
      '--db',
      world.dbPath,
      '--case',
      'read-before-answer',
    ]);
    assert.equal(result.code, 1, 'an unwritten case must not be green');
    assert.match(result.out, /EMPTY read-before-answer@1/);
  });

  it('turns green once a human writes the expectation', async () => {
    const casePath = join(world.datasetRoot, 'demo', 'read-before-answer.yaml');
    const filled = readFileSync(casePath, 'utf-8').replace(
      '  assertions: []',
      '  assertions:\n    - { type: tool-called, name: Read, atLeast: 1 }\n    - { type: no-tool-errors }',
    );
    writeFileSync(casePath, filled, 'utf-8');

    const result = await score([
      '--dir',
      join(world.datasetRoot, 'demo'),
      '--db',
      world.dbPath,
      '--case',
      'read-before-answer',
    ]);
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /PASS read-before-answer@1/);
  });

  it('goes red when the expectation is not met', async () => {
    const casePath = join(world.datasetRoot, 'demo', 'read-before-answer.yaml');
    const broken = readFileSync(casePath, 'utf-8').replace(
      '{ type: tool-called, name: Read, atLeast: 1 }',
      '{ type: no-tool, name: Read }',
    );
    writeFileSync(casePath, broken, 'utf-8');

    const result = await score([
      '--dir',
      join(world.datasetRoot, 'demo'),
      '--db',
      world.dbPath,
      '--case',
      'read-before-answer',
    ]);
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL read-before-answer@1/);

    writeFileSync(
      casePath,
      readFileSync(casePath, 'utf-8').replace(
        '{ type: no-tool, name: Read }',
        '{ type: tool-called, name: Read, atLeast: 1 }',
      ),
      'utf-8',
    );
  });

  it('refuses to overwrite an existing case without --force', async () => {
    const result = await freeze(freezeArgs());
    assert.equal(result.code, 1);
    assert.match(result.err, /already exists/);
  });

  it('dry run prints the YAML and writes nothing', async () => {
    const result = await freeze(freezeArgs(['--case-id', 'not-written', '--dry-run']));
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /caseId: not-written/);
    assert.equal(existsSync(join(world.datasetRoot, 'demo', 'not-written.yaml')), false);
  });

  it('refuses to archive a fixture that looks like it contains a key', async () => {
    const dirty = await makeWorld({ secret: true });
    const result = await freeze([
      INV,
      '--set',
      'demo',
      '--root',
      dirty.datasetRoot,
      '--db',
      dirty.dbPath,
      '--data-dir',
      dirty.dataDir,
      '--case-id',
      'dirty',
    ]);
    assert.equal(result.code, 1);
    assert.match(result.err, /refusing to archive/);
    assert.equal(existsSync(join(dirty.datasetRoot, 'demo', 'dirty.yaml')), false);

    const allowed = await freeze([
      INV,
      '--set',
      'demo',
      '--root',
      dirty.datasetRoot,
      '--db',
      dirty.dbPath,
      '--data-dir',
      dirty.dataDir,
      '--case-id',
      'dirty',
      '--allow-secrets',
    ]);
    assert.equal(allowed.code, 0, allowed.out + allowed.err);
  });
});

// ---------------------------------------------------------------------------
// The two shapes a real machine has and a clean fixture does not
// ---------------------------------------------------------------------------

describe('eval-case-freeze on a pre-F302 ledger and an unsealed session', () => {
  it('freezes a live-only transcript from a ledger that has no run tables', async () => {
    // Exactly the state of a checkout that ran before eval_runs existed, and of
    // a session killed before it could seal. Before this fix the CLI threw
    // "no such table: eval_runs" and, had it got past that, looked for an
    // events.jsonl that was never written.
    const root = mkdtempSync(join(tmpdir(), 'F302-freeze-legacy-'));
    const dataDir = join(root, 'data');
    const sessionDir = join(dataDir, 'threads', THREAD, CAT, 'sessions', SESSION);
    mkdirSync(sessionDir, { recursive: true });
    const body = events(INV)
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    writeFileSync(join(sessionDir, 'events.live.jsonl'), `${body}\n`, 'utf-8');

    const dbPath = join(root, 'event-memory.sqlite');
    const legacy = new Database(dbPath);
    legacy.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, body TEXT)');
    legacy.close();

    const result = await freeze([
      INV,
      '--set',
      'demo',
      '--root',
      join(root, 'datasets'),
      '--db',
      dbPath,
      '--data-dir',
      dataDir,
      '--title',
      'unsealed run',
      '--case-id',
      'unsealed-run',
    ]);
    assert.equal(result.code, 0, result.out + result.err);

    const casePath = join(root, 'datasets', 'demo', 'unsealed-run.yaml');
    assert.equal(existsSync(casePath), true, 'case file must exist');
    const frozen = parseCase(parseYaml(readFileSync(casePath, 'utf-8')));
    assert.equal(frozen.ok, true, frozen.issues.join('; '));
    assert.equal(frozen.case.source.ref, INV);
    assert.equal(frozen.case.observed.status, 'succeeded');
  });
});
