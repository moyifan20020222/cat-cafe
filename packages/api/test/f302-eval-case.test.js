// @ts-check

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { caseSetHash, describeCase, parseCase } from '../dist/domains/memory/eval-case.js';
import { deriveCaseId, renderCaseYaml, scanForSecrets } from '../dist/scripts/eval-case-freeze.js';
import { loadCaseSet } from '../dist/scripts/eval-case-loader.js';

function rawCase(overrides = {}) {
  return {
    caseId: 'ctx-recall-after-spill',
    version: 1,
    kind: 'bad-case',
    split: 'dev',
    title: 'Spill 之后应复用已有区间而不是逐条捞',
    source: { kind: 'incident', ref: 'inv_01JABC', frozenAt: '2026-11-09T00:00:00.000Z' },
    expectation: {
      assertions: [
        { type: 'tool-called', name: 'read_thread_context' },
        { type: 'no-tool', name: 'get_message', reason: '已有精确区间' },
        { type: 'max-input-tokens', value: 60000 },
      ],
    },
    ...overrides,
  };
}

describe('parseCase', () => {
  it('fills defaults instead of demanding ceremony', () => {
    const parsed = parseCase(rawCase());
    assert.equal(parsed.ok, true, parsed.issues.join('; '));
    const first = parsed.case.expectation.assertions[0];
    assert.equal(first.atLeast, 1, 'tool-called defaults to atLeast=1');
    assert.equal(first.phase, 'execution', 'phase defaults to execution');
  });

  it('refuses a case with no provenance', () => {
    const parsed = parseCase(rawCase({ source: { kind: 'incident' } }));
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.some((issue) => issue.includes('source.ref')));
  });

  it('refuses a case with no assertion, because it would prove nothing', () => {
    const parsed = parseCase(rawCase({ expectation: { assertions: [] } }));
    // An empty array is legal to *parse*; the scorer turns it into EMPTY.
    assert.equal(parsed.ok, true);
    assert.equal(parsed.case.expectation.assertions.length, 0);

    const missing = parseCase(rawCase({ expectation: {} }));
    assert.equal(missing.ok, false);
    assert.ok(missing.issues.some((issue) => issue.includes('expectation.assertions')));
  });

  it('rejects atLeast: 0, which would make the assertion vacuously true', () => {
    const parsed = parseCase(
      rawCase({ expectation: { assertions: [{ type: 'tool-called', name: 'x', atLeast: 0 }] } }),
    );
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.some((issue) => issue.includes('atLeast')));
  });

  it('rejects a missing numeric bound instead of silently dropping the assertion', () => {
    const parsed = parseCase(rawCase({ expectation: { assertions: [{ type: 'max-tool-count' }] } }));
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.some((issue) => issue.includes('max-tool-count') || issue.includes('value')));
  });

  it('rejects unknown assertion types and bad enum values', () => {
    const unknownType = parseCase(rawCase({ expectation: { assertions: [{ type: 'looks-good' }] } }));
    assert.equal(unknownType.ok, false);

    const badKind = parseCase(rawCase({ kind: 'sad-case' }));
    assert.equal(badKind.ok, false);

    const badStatus = parseCase(rawCase({ expectation: { assertions: [{ type: 'status', in: ['great'] }] } }));
    assert.equal(badStatus.ok, false);
  });

  it('collects every issue in one pass so a dataset is not fixed one error per run', () => {
    const parsed = parseCase({ caseId: 'BAD_ID', version: 0, kind: 'x', title: '' });
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.length >= 4, `expected several issues, got ${parsed.issues.length}`);
  });

  it('describes a case without inventing a score', () => {
    const parsed = parseCase(rawCase());
    const text = describeCase(parsed.case);
    assert.match(text, /ctx-recall-after-spill@1/);
    assert.match(text, /bad-case\/dev/);
  });
});

describe('caseSetHash', () => {
  const a = parseCase(rawCase()).case;
  const b = parseCase(
    rawCase({ caseId: 'second-case', title: 'another', source: { kind: 'sample', ref: 'inv_2' } }),
  ).case;

  it('is order-independent', () => {
    assert.equal(caseSetHash([a, b]), caseSetHash([b, a]));
  });

  it('changes when a case is added or removed', () => {
    assert.notEqual(caseSetHash([a]), caseSetHash([a, b]));
  });

  it('changes when a version is bumped, even with identical assertions', () => {
    const bumped = { ...a, version: 2 };
    assert.notEqual(caseSetHash([a]), caseSetHash([bumped]));
  });

  it('does not change when only the title changes', () => {
    // Titles are documentation; changing one must not invalidate a comparison.
    assert.equal(caseSetHash([a]), caseSetHash([{ ...a, title: 'renamed' }]));
  });
});

describe('loadCaseSet', () => {
  function writeSet(files) {
    const dir = mkdtempSync(join(tmpdir(), 'F302-cases-'));
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(dir, name), body, 'utf-8');
    }
    return dir;
  }

  it('loads every case and sorts deterministically', async () => {
    const dir = writeSet({
      'b.yaml': `caseId: zeta\nversion: 1\ntitle: z\nsource: {kind: incident, ref: inv_z}\nexpectation: {assertions: [{type: status, in: [succeeded]}]}\n`,
      'a.yaml': `caseId: alpha\nversion: 1\ntitle: a\nsource: {kind: incident, ref: inv_a}\nexpectation: {assertions: [{type: status, in: [succeeded]}]}\n`,
      'dataset.yaml': 'name: ignored\n',
    });
    const set = await loadCaseSet(dir, 'demo');
    assert.equal(set.issues.length, 0);
    assert.deepEqual(
      set.cases.map((entry) => entry.caseId),
      ['alpha', 'zeta'],
    );
    assert.match(set.hash, /^[a-f0-9]{64}$/);
  });

  it('reports malformed YAML with the file name and refuses the whole set', async () => {
    const dir = writeSet({ 'broken.yaml': 'caseId: [unclosed\n' });
    const set = await loadCaseSet(dir, 'demo');
    assert.equal(set.issues.length, 1);
    assert.equal(set.issues[0].file, 'broken.yaml');
  });

  it('reports duplicate case ids, which would make the hash ambiguous', async () => {
    const dir = writeSet({
      'one.yaml': `caseId: dup\nversion: 1\ntitle: a\nsource: {kind: incident, ref: inv_1}\nexpectation: {assertions: [{type: status, in: [succeeded]}]}\n`,
      'two.yaml': `caseId: dup\nversion: 1\ntitle: b\nsource: {kind: incident, ref: inv_2}\nexpectation: {assertions: [{type: status, in: [succeeded]}]}\n`,
    });
    const set = await loadCaseSet(dir, 'demo');
    assert.equal(set.issues.length, 1);
    assert.match(set.issues[0].issues[0], /duplicate/);
  });

  it('throws when the dataset does not exist, instead of returning an empty set', async () => {
    await assert.rejects(() => loadCaseSet(join(tmpdir(), 'definitely-not-here-302'), 'ghost'));
  });
});

describe('renderCaseYaml', () => {
  it('round-trips through the parser with empty expectations', () => {
    const yaml = renderCaseYaml({
      caseId: 'frozen-run',
      kind: 'bad-case',
      split: 'dev',
      title: 'refused to read the thread before answering: "quoted" text',
      invocationId: 'inv_1',
      frozenAt: '2026-11-09T00:00:00.000Z',
      fixture: 'fixtures/frozen-run/transcript.jsonl',
      owner: 'maine-coon',
      observed: {
        status: 'succeeded',
        durationMs: 4200,
        terminalReason: null,
        toolSequence: ['read_thread_context', 'Bash'],
        inputTokens: 1234,
        costUsd: 0.02,
      },
    });
    const parsed = parseCase(parseYaml(yaml));
    assert.equal(parsed.ok, true, parsed.issues.join('; '));
    assert.equal(parsed.case.observed.toolSequence.length, 2);
    assert.equal(parsed.case.expectation.assertions.length, 0, 'freeze must not invent expectations');
    assert.equal(parsed.case.authority.owner, 'maine-coon');
  });

  it('keeps a case without a fixture valid', () => {
    const yaml = renderCaseYaml({
      caseId: 'no-fixture',
      kind: 'baseline',
      split: 'holdout',
      title: 'plain',
      invocationId: 'inv_2',
      frozenAt: '2026-11-09T00:00:00.000Z',
      fixture: undefined,
      owner: undefined,
      observed: { toolSequence: [] },
    });
    const parsed = parseCase(parseYaml(yaml));
    assert.equal(parsed.ok, true, parsed.issues.join('; '));
    assert.equal(parsed.case.source.fixture, undefined);
  });
});

describe('freeze helpers', () => {
  it('detects obvious secrets before archiving a transcript', () => {
    const hit = scanForSecrets('{"text":"my key is sk-ant-api03-AAAAAAAAAAAAAAAAAAAA"}\n');
    assert.ok(hit.hits.length > 0);
    assert.equal(hit.lines, 1);

    const clean = scanForSecrets('{"text":"nothing to see"}\n');
    assert.deepEqual(clean, { hits: [], lines: 0 });
  });

  it('derives a filesystem-safe case id from a Chinese title', () => {
    const id = deriveCaseId({
      caseId: undefined,
      title: '上下文溢出以后反而更慢',
      invocationId: 'inv_01JABCDEF',
    });
    // Chinese slugs to empty, so the fallback must still be legal.
    assert.match(id, /^[a-z0-9][a-z0-9-]*$/);
    assert.equal(id, 'run-1jabcdef');
  });
});
