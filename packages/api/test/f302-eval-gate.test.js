// @ts-check

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { axisKeys, buildBaseline, diffBaseline, isRed, renderMarkdown } from '../dist/scripts/eval-gate/core.js';
import { runGate } from '../dist/scripts/eval-gate.js';

const T0 = 1_770_000_000_000;
const RUN = 'inv_gate_1';

// ---------------------------------------------------------------------------
// dataset builders
// ---------------------------------------------------------------------------

function event(eventNo, offset, body) {
  return {
    v: 1,
    threadId: 'thr_1',
    catId: 'opus',
    sessionId: 'sess_1',
    invocationId: RUN,
    eventNo,
    t: T0 + offset,
    event: body,
  };
}

function transcript({ tools = 1, usage = true } = {}) {
  const entries = [event(0, 0, { type: 'text', content: 'hi' })];
  let cursor = 1;
  for (let i = 0; i < tools; i++) {
    entries.push(
      event(cursor++, 100 + i * 100, { type: 'tool_use', toolName: 'Read', toolUseId: `u${i}` }),
      event(cursor++, 150 + i * 100, { type: 'tool_result', toolUseId: `u${i}`, content: 'x' }),
    );
  }
  const metadata = usage ? { usage: { inputTokens: 850, outputTokens: 30, costUsd: 0.004 } } : {};
  entries.push(event(cursor, 400, { type: 'done', metadata }));
  return entries.map((entry) => JSON.stringify(entry)).join('\n');
}

function caseYaml({ caseId, assertions, fixture = 'fixtures/c1/transcript.jsonl', version = 1, ref = RUN }) {
  const lines = [
    `caseId: ${caseId}`,
    `version: ${version}`,
    'kind: bad-case',
    'split: dev',
    `title: ${caseId} title`,
    'source:',
    '  kind: incident',
    `  ref: "${ref}"`,
  ];
  if (fixture) lines.push(`  fixture: "${fixture}"`);
  lines.push('expectation:');
  lines.push('  assertions:');
  if (assertions.length === 0) lines.push('    []');
  for (const assertion of assertions) {
    lines.push(`    - ${JSON.stringify(assertion).replace(/"([a-zA-Z]+)":/g, '$1: ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function world({
  assertions = [{ type: 'max-tool-count', value: 1, phase: 'execution' }],
  tools = 1,
  fixture = true,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'F302-gate-'));
  const setDir = join(root, 's1');
  mkdirSync(join(setDir, 'fixtures', 'c1'), { recursive: true });
  writeFileSync(join(setDir, 'dataset.yaml'), 'setId: s1\ntitle: test set\n', 'utf-8');
  writeFileSync(
    join(setDir, 'c1.yaml'),
    caseYaml({ caseId: 'c1', assertions, fixture: fixture ? 'fixtures/c1/transcript.jsonl' : null }),
    'utf-8',
  );
  const fixturePath = join(setDir, 'fixtures', 'c1', 'transcript.jsonl');
  writeFileSync(fixturePath, `${transcript({ tools })}\n`, 'utf-8');
  return { root, setDir, fixturePath };
}

/** Run the CLI with stdout/stderr captured, so the test output stays readable. */
async function gate(argv) {
  const out = [];
  const log = console.log;
  const error = console.error;
  console.log = (...parts) => out.push(parts.join(' '));
  console.error = (...parts) => out.push(parts.join(' '));
  try {
    const code = await runGate(argv);
    return { code, out: out.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

// ---------------------------------------------------------------------------
// core: verdicts, axes, diffs
// ---------------------------------------------------------------------------

function named(axis, status) {
  return { axis, value: status === 'pass' ? 1 : 0, status };
}

function result(caseId, verdict, scores = []) {
  return {
    caseId,
    kind: 'bad-case',
    split: 'dev',
    title: caseId,
    state: verdict === 'unbacked' ? 'unbacked' : verdict === 'broken' ? 'broken' : 'scored',
    verdict,
    score:
      verdict === 'unbacked' || verdict === 'broken'
        ? null
        : {
            caseId,
            version: 1,
            kind: 'bad-case',
            split: 'dev',
            title: caseId,
            runId: RUN,
            verdict,
            scores,
            counts: { pass: 0, fail: 0, unknown: 0 },
          },
    problems: [],
  };
}

/** A baseline that says "everything passed", the normal state of main. */
function passingBaseline() {
  return buildBaseline(
    's1',
    'hash-A',
    [result('c1', 'pass', [named('max-tool-count', 'pass')])],
    '2026-01-01T00:00:00.000Z',
  );
}

describe('f302 eval gate core', () => {
  it('treats empty and no-run as red, unbacked as a warning', () => {
    assert.equal(isRed('fail'), true);
    assert.equal(isRed('empty'), true);
    assert.equal(isRed('no-run'), true);
    assert.equal(isRed('broken'), true);
    assert.equal(isRed('unknown'), false);
    assert.equal(isRed('pass'), false);
    assert.equal(isRed('unbacked'), false);
  });

  it('suffixes duplicate axes so a second assertion cannot hide', () => {
    const keys = axisKeys([
      named('max-repeats:Bash', 'pass'),
      named('max-repeats:Bash', 'fail'),
      named('status', 'pass'),
    ]);
    assert.deepEqual(keys, ['max-repeats:Bash', 'max-repeats:Bash#2', 'status']);
  });

  it('records one baseline entry per case, keyed by axis', () => {
    const baseline = buildBaseline(
      's1',
      'hash-A',
      [result('c1', 'pass', [named('status', 'pass'), named('max-tool-count', 'pass')])],
      '2026-01-01T00:00:00.000Z',
    );
    assert.equal(baseline.version, 1);
    assert.equal(baseline.caseSetHash, 'hash-A');
    assert.deepEqual(baseline.cases.c1, {
      verdict: 'pass',
      axes: { status: 'pass', 'max-tool-count': 'pass' },
    });
  });

  it('classifies pass -> fail as a regression and names the axis', () => {
    const diff = diffBaseline(passingBaseline(), [result('c1', 'fail', [named('max-tool-count', 'fail')])]);
    assert.equal(diff.summary.regressed, 1);
    assert.deepEqual(diff.failing, ['c1']);
    assert.equal(diff.changes[0].kind, 'regressed');
    assert.equal(diff.changes[0].worse.length, 1);
    assert.equal(diff.changes[0].worse[0].axis, 'max-tool-count');
  });

  it('classifies pass -> unknown as a regression (a lost pass, not noise)', () => {
    const diff = diffBaseline(passingBaseline(), [result('c1', 'unknown', [named('max-tool-count', 'unknown')])]);
    assert.equal(diff.changes[0].kind, 'regressed');
    assert.deepEqual(diff.failing, ['c1']);
  });

  it('classifies fail -> pass as fixed, without hiding it', () => {
    const baseline = buildBaseline('s1', 'hash-A', [result('c1', 'fail', [named('max-tool-count', 'fail')])], 'now');
    const diff = diffBaseline(baseline, [result('c1', 'pass', [named('max-tool-count', 'pass')])]);
    assert.equal(diff.changes[0].kind, 'fixed');
    assert.deepEqual(diff.failing, []);
  });

  it('does not let a deleted fixture read as a fix when the case was red', () => {
    const baseline = buildBaseline('s1', 'hash-A', [result('c1', 'fail', [named('status', 'fail')])], 'now');
    const diff = diffBaseline(baseline, [result('c1', 'unbacked')]);
    assert.equal(diff.changes[0].kind, 'unchecked');
    assert.deepEqual(diff.failing, ['c1']);
  });

  it('reports a case that disappears from the dataset', () => {
    const diff = diffBaseline(passingBaseline(), []);
    assert.equal(diff.changes[0].kind, 'removed');
    assert.deepEqual(diff.failing, ['c1']);
  });

  it('keeps a same-state run out of the change list', () => {
    const diff = diffBaseline(passingBaseline(), [result('c1', 'pass', [named('max-tool-count', 'pass')])]);
    assert.deepEqual(diff.changes, []);
    assert.equal(diff.summary.same, 1);
  });

  it('treats a case that was already red in the baseline as debt, not a new failure', () => {
    // A bad case is frozen from a real failure, so it is red by construction.
    // If that broke the build on every run, the first real case would make the
    // gate permanently red and therefore ignorable.
    const baseline = buildBaseline('s1', 'hash-A', [result('c1', 'fail', [named('max-tool-count', 'fail')])], 'now');
    const diff = diffBaseline(baseline, [result('c1', 'fail', [named('max-tool-count', 'fail')])]);
    assert.deepEqual(diff.changes, []);
    assert.deepEqual(diff.failing, []);
    assert.equal(diff.summary.red, 1);
    assert.equal(diff.summary.knownRed, 1);
  });

  it('still fails when a known-red case loses its evidence', () => {
    // The debt exemption must not become the cheapest way to delete a fixture.
    const baseline = buildBaseline('s1', 'hash-A', [result('c1', 'fail', [named('status', 'fail')])], 'now');
    const diff = diffBaseline(baseline, [result('c1', 'unbacked')]);
    assert.deepEqual(diff.failing, ['c1']);
  });

  it('renders a markdown table with the paired diff and no total score', () => {
    const baseline = passingBaseline();
    const results = [result('c1', 'fail', [named('max-tool-count', 'fail')])];
    const body = renderMarkdown([
      {
        setId: 's1',
        caseSetHash: 'hash-A',
        baseline,
        results,
        diff: diffBaseline(baseline, results),
        vacuous: false,
        allowed: [],
      },
    ]);
    assert.match(body, /\| set \| cases \| pass \| fail \|/);
    assert.match(body, /\| c1 \| pass \| fail \| \*\*regressed\*\* \|/);
    assert.match(body, /max-tool-count: pass → fail/);
    assert.match(body, /does not prove/);
    assert.doesNotMatch(body, /score:\s*\d/);
  });

  it('labels an empty dataset as vacuous, never as a pass', () => {
    const body = renderMarkdown([
      { setId: 's1', caseSetHash: 'e', baseline: null, results: [], diff: null, vacuous: true, allowed: [] },
    ]);
    assert.match(body, /vacuous/);
    assert.match(body, /green because it checks nothing/);
  });
});

// ---------------------------------------------------------------------------
// CLI end to end
// ---------------------------------------------------------------------------

describe('f302 eval gate cli', () => {
  it('writes a baseline, then reports no change on a clean re-run', async () => {
    const { root, setDir } = world();

    const first = await gate(['--set', 's1', '--root', root, '--update']);
    assert.equal(first.code, 0);
    assert.ok(existsSync(join(setDir, 'baseline.json')));
    const baseline = JSON.parse(readFileSync(join(setDir, 'baseline.json'), 'utf-8'));
    assert.equal(baseline.cases.c1.verdict, 'pass');
    assert.equal(typeof baseline.caseSetHash, 'string');

    const second = await gate(['--set', 's1', '--root', root]);
    assert.equal(second.code, 0);
    assert.match(second.out, /delta regressed=0/);
  });

  it('does not re-break the build for a case that was red when the baseline was written', async () => {
    // The realistic first case: frozen from a run that was actually wrong.
    const { root } = world({ assertions: [{ type: 'max-tool-count', value: 0, phase: 'execution' }] });

    const updated = await gate(['--set', 's1', '--root', root, '--update']);
    assert.equal(updated.code, 0);
    assert.match(updated.out, /WARNING: the baseline recorded 1 red case/);

    const second = await gate(['--set', 's1', '--root', root]);
    assert.equal(second.code, 0);
    assert.match(second.out, /red=1 knownRed=1/);
    assert.match(second.out, /recorded debt/);
  });

  it('fails when the frozen evidence no longer satisfies the assertion', async () => {
    const { root, fixturePath } = world();
    await gate(['--set', 's1', '--root', root, '--update']);

    // Same case, same hash — only the archived run changed. This is the diff
    // that a "just re-run it" habit would never produce.
    writeFileSync(fixturePath, `${transcript({ tools: 3 })}\n`, 'utf-8');

    const { code, out } = await gate(['--set', 's1', '--root', root]);
    assert.equal(code, 1);
    assert.match(out, /REGRESSED c1: pass -> fail/);
    assert.match(out, /max-tool-count: pass -> fail/);
  });

  it('fails on a missing fixture instead of reporting a clean run', async () => {
    const { root, fixturePath } = world();
    await gate(['--set', 's1', '--root', root, '--update']);
    unlinkSync(fixturePath);

    const { code, out } = await gate(['--set', 's1', '--root', root]);
    assert.equal(code, 1);
    assert.match(out, /BROKEN c1 — fixture missing/);
  });

  it('treats a case without a fixture as a documented gap, not a failure', async () => {
    const { root } = world({ fixture: false });
    const updated = await gate(['--set', 's1', '--root', root, '--update']);
    assert.equal(updated.code, 0);

    const { code, out } = await gate(['--set', 's1', '--root', root]);
    assert.equal(code, 0);
    assert.match(out, /UNBACKED c1/);
    assert.match(out, /unbacked=1/);
  });

  it('refuses to diff against a baseline of a different dataset', async () => {
    const { root, setDir } = world();
    await gate(['--set', 's1', '--root', root, '--update']);
    const path = join(setDir, 'c1.yaml');
    writeFileSync(path, readFileSync(path, 'utf-8').replace('version: 1', 'version: 2'), 'utf-8');

    const { code, out } = await gate(['--set', 's1', '--root', root]);
    assert.equal(code, 3);
    assert.match(out, /dataset changed since the baseline/);
  });

  it('refuses to run without a baseline', async () => {
    const { root } = world();
    const { code, out } = await gate(['--set', 's1', '--root', root]);
    assert.equal(code, 3);
    assert.match(out, /no baseline.json/);
  });

  it('still prints an allowed regression, but does not fail on it', async () => {
    const { root, fixturePath } = world();
    await gate(['--set', 's1', '--root', root, '--update']);
    writeFileSync(fixturePath, `${transcript({ tools: 3 })}\n`, 'utf-8');

    const { code, out } = await gate(['--set', 's1', '--root', root, '--allow-regression', 'c1']);
    assert.equal(code, 0);
    assert.match(out, /REGRESSED c1.*\(allowed\)/);
  });

  it('exits 2 on unknown only when --strict-unknown is passed', async () => {
    const { root, fixturePath } = world({ assertions: [{ type: 'max-cost-usd', value: 1 }] });
    writeFileSync(fixturePath, `${transcript({ usage: false })}\n`, 'utf-8');
    await gate(['--set', 's1', '--root', root, '--update']);

    assert.equal((await gate(['--set', 's1', '--root', root])).code, 0);
    assert.equal((await gate(['--set', 's1', '--root', root, '--strict-unknown'])).code, 2);
  });

  it('refuses to freeze a baseline over zero cases', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-gate-empty-'));
    mkdirSync(join(root, 's1'), { recursive: true });
    writeFileSync(join(root, 's1', 'dataset.yaml'), 'setId: s1\n', 'utf-8');

    const vacuous = await gate(['--set', 's1', '--root', root]);
    assert.equal(vacuous.code, 0);
    assert.match(vacuous.out, /VACUOUS/);

    assert.equal((await gate(['--set', 's1', '--root', root, '--require-nonempty'])).code, 3);
    assert.equal((await gate(['--set', 's1', '--root', root, '--update'])).code, 3);
    assert.equal(existsSync(join(root, 's1', 'baseline.json')), false);
  });

  it('rejects an invalid case file instead of scoring a partial set', async () => {
    const { root, setDir } = world();
    writeFileSync(join(setDir, 'c2.yaml'), 'caseId: c2\nversion: 1\n', 'utf-8');
    const { code, out } = await gate(['--set', 's1', '--root', root, '--update']);
    assert.equal(code, 3);
    assert.match(out, /invalid/);
  });

  it('rejects missing arguments', async () => {
    const { code } = await gate([]);
    assert.equal(code, 3);
  });

  it('writes a PR-ready markdown report', async () => {
    const { root, fixturePath } = world();
    await gate(['--set', 's1', '--root', root, '--update']);
    writeFileSync(fixturePath, `${transcript({ tools: 3 })}\n`, 'utf-8');

    const reportPath = join(root, 'report.md');
    const { code } = await gate(['--set', 's1', '--root', root, '--markdown', reportPath]);
    assert.equal(code, 1);
    const body = readFileSync(reportPath, 'utf-8');
    assert.match(body, /## F302 eval gate/);
    assert.match(body, /\*\*regressed\*\*/);
  });

  it('emits machine-readable json', async () => {
    const { root } = world();
    await gate(['--set', 's1', '--root', root, '--update']);
    const { code, out } = await gate(['--set', 's1', '--root', root, '--json']);
    assert.equal(code, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.sets[0].setId, 's1');
    assert.equal(parsed.sets[0].results[0].verdict, 'pass');
    assert.deepEqual(parsed.fatals, []);
  });
});
