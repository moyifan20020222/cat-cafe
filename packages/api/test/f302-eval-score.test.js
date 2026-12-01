// @ts-check

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { EvalRunStore } from '../dist/domains/memory/EvalRunStore.js';
import { runScore } from '../dist/scripts/eval-score.js';

const T0 = 1_770_000_000_000;

function caseYaml({ caseId, ref, assertions }) {
  const body =
    assertions.length === 0
      ? ['    []']
      : assertions.map((entry) => `      - ${JSON.stringify(entry).replace(/"([a-zA-Z]+)":/g, '$1: ')}`);
  return [
    `caseId: ${caseId}`,
    'version: 1',
    'kind: bad-case',
    'split: dev',
    `title: ${caseId}`,
    'source:',
    '  kind: incident',
    `  ref: ${ref}`,
    'expectation:',
    '  assertions:',
    ...body,
    '',
  ].join('\n');
}

async function seedLedger(dbPath) {
  const store = new EvalRunStore(dbPath);
  await store.initialize();

  store.startRun({
    runId: 'inv_pass',
    threadId: 'thr_1',
    catId: 'opus',
    provider: 'anthropic',
    model: 'claude-opus-4-6',
    startedAt: T0,
    derivedFrom: { invocationRecord: 'rec_1' },
  });
  store.finalizeRun({
    runId: 'inv_pass',
    status: 'succeeded',
    endedAt: T0 + 1200,
    durationMs: 1200,
    usage: { inputTokens: 900, outputTokens: 40, costUsd: 0.01 },
    toolCallCount: 1,
    toolErrorCount: 0,
    derivedFrom: { transcript: { sessionId: 'sess_1' } },
  });
  store.recordTools('inv_pass', [{ index: 0, name: 'Read', ms: 12, ok: true }]);

  store.startRun({ runId: 'inv_nousage', threadId: 'thr_1', catId: 'opus', startedAt: T0 });
  store.finalizeRun({ runId: 'inv_nousage', status: 'succeeded', endedAt: T0 + 50, durationMs: 50 });
}

async function makeFixtureSet() {
  const dir = mkdtempSync(join(tmpdir(), 'F302-score-set-'));
  const dbPath = join(dir, 'event-memory.sqlite');
  await seedLedger(dbPath);

  const casesDir = join(dir, 'set');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(casesDir, { recursive: true });

  writeFileSync(
    join(casesDir, 'pass.yaml'),
    caseYaml({
      caseId: 'pass-case',
      ref: 'inv_pass',
      assertions: [
        { type: 'status', in: ['succeeded'] },
        { type: 'tool-called', name: 'Read', atLeast: 1 },
        { type: 'no-tool-errors' },
      ],
    }),
    'utf-8',
  );
  writeFileSync(
    join(casesDir, 'fail.yaml'),
    caseYaml({ caseId: 'fail-case', ref: 'inv_pass', assertions: [{ type: 'no-tool', name: 'Read' }] }),
    'utf-8',
  );
  writeFileSync(
    join(casesDir, 'empty.yaml'),
    caseYaml({ caseId: 'empty-case', ref: 'inv_pass', assertions: [] }),
    'utf-8',
  );
  writeFileSync(
    join(casesDir, 'miss.yaml'),
    caseYaml({
      caseId: 'miss-case',
      ref: 'inv_deleted',
      assertions: [{ type: 'status', in: ['succeeded'] }],
    }),
    'utf-8',
  );
  writeFileSync(
    join(casesDir, 'unknown.yaml'),
    caseYaml({ caseId: 'unknown-case', ref: 'inv_nousage', assertions: [{ type: 'max-cost-usd', value: 1 }] }),
    'utf-8',
  );

  return { dir, dbPath, casesDir };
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

describe('eval-score CLI', () => {
  let fixture;

  before(async () => {
    fixture = await makeFixtureSet();
  });

  const base = () => ['--dir', fixture.casesDir, '--db', fixture.dbPath];

  it('exits 0 when every selected case passes', async () => {
    const result = await score([...base(), '--case', 'pass-case']);
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /PASS pass-case@1/);
    assert.match(result.out, /pass=1 fail=0/);
  });

  it('exits 1 on a failing case and names the axis', async () => {
    const result = await score([...base(), '--case', 'fail-case']);
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL fail-case@1/);
    assert.match(result.out, /no-tool:Read/);
  });

  it('exits 1 on a case with no assertions, because empty is not green', async () => {
    const result = await score([...base(), '--case', 'empty-case']);
    assert.equal(result.code, 1);
    assert.match(result.out, /EMPTY empty-case@1/);
  });

  it('exits 1 when the case points at a pruned run, unless --allow-missing', async () => {
    const strict = await score([...base(), '--case', 'miss-case']);
    assert.equal(strict.code, 1);
    assert.match(strict.out, /MISS miss-case@1/);

    const lenient = await score([...base(), '--case', 'miss-case', '--allow-missing']);
    assert.equal(lenient.code, 0);
  });

  it('unknown is 0 by default and 2 under --strict', async () => {
    const lenient = await score([...base(), '--case', 'unknown-case']);
    assert.equal(lenient.code, 0, lenient.out + lenient.err);
    assert.match(lenient.out, /UNKN unknown-case@1/);

    const strict = await score([...base(), '--case', 'unknown-case', '--strict']);
    assert.equal(strict.code, 2);
  });

  it('prints a caseSetHash that describes the filtered set', async () => {
    const one = await score([...base(), '--case', 'pass-case', '--json']);
    const two = await score([...base(), '--case', 'pass-case', '--case', 'fail-case', '--json']);
    const a = JSON.parse(one.out);
    const b = JSON.parse(two.out);
    assert.match(a.caseSetHash, /^[a-f0-9]{64}$/);
    assert.notEqual(a.caseSetHash, b.caseSetHash);
    assert.equal(a.cases.length, 1);
    assert.equal(b.cases.length, 2);
  });

  it('json output carries no aggregate score', async () => {
    const result = await score([...base(), '--case', 'pass-case', '--json']);
    const payload = JSON.parse(result.out);
    assert.equal('score' in payload, false);
    assert.equal('score' in payload.summary, false);
    assert.equal('score' in payload.cases[0], false);
  });

  it('refuses a dataset with an invalid case instead of scoring a partial set', async () => {
    const { mkdirSync } = await import('node:fs');
    const broken = join(fixture.dir, 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'ok.yaml'), caseYaml({ caseId: 'ok-case', ref: 'inv_pass', assertions: [] }), 'utf-8');
    writeFileSync(join(broken, 'bad.yaml'), 'caseId: [unclosed\n', 'utf-8');

    const result = await score(['--dir', broken, '--db', fixture.dbPath]);
    assert.equal(result.code, 3);
    assert.match(result.err, /refusing to score a partial set/);
  });

  it('rejects a missing --set/--dir', async () => {
    const result = await score(['--db', fixture.dbPath]);
    assert.equal(result.code, 3);
    assert.match(result.err, /--set or --dir/);
  });
});
