import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  applyMutation,
  buildInvocation,
  classifyProbe,
  deriveCovers,
  derivePackage,
  deriveRunner,
  discoverCases,
  makeCaseId,
  parseMarks,
  parseMutation,
  recoverInterruptedProbe,
  selectAffected,
  summarize,
  uncoveredChanges,
} from './regression-corpus.mjs';

const scratchDirs = [];

function makeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'regression-corpus-test-'));
  scratchDirs.push(root);
  for (const [relPath, body] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  return root;
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

describe('parseMarks', () => {
  it('reads an invariant, tier, and covers list', () => {
    const head = [
      'import { test } from "node:test";',
      '// @invariant tool receipts never mark pending calls succeeded',
      '// @tier smoke',
      '// @covers packages/api/src/domains/memory/tool-receipt.ts',
      '// @covers packages/api/src/domains/memory/tool-liveness.ts',
    ].join('\n');

    const marks = parseMarks(head);
    assert.ok(marks);
    assert.equal(marks.invariant, 'tool receipts never mark pending calls succeeded');
    assert.equal(marks.tier, 'smoke');
    assert.deepEqual(marks.covers, [
      'packages/api/src/domains/memory/tool-receipt.ts',
      'packages/api/src/domains/memory/tool-liveness.ts',
    ]);
  });

  it('defaults the tier to full', () => {
    const marks = parseMarks('// @invariant something holds\n');
    assert.equal(marks?.tier, 'full');
    assert.deepEqual(marks?.covers, []);
  });

  it('returns null for unmarked files', () => {
    assert.equal(parseMarks('import { test } from "node:test";\n'), null);
  });

  it('treats an empty invariant as unmarked', () => {
    assert.equal(parseMarks('// @invariant   \n'), null);
  });

  it('ignores markers that only appear inside string literals', () => {
    const head = [
      'const head = [',
      "  '// @invariant not really a marker',",
      "  '// @covers packages/api/src/domains/memory/tool-receipt.ts',",
      '];',
    ].join('\n');

    assert.equal(parseMarks(head), null);
  });

  it('reads markers from a block comment', () => {
    const head = ['/**', ' * @invariant block form works', ' * @tier smoke', ' */'].join('\n');
    const marks = parseMarks(head);

    assert.equal(marks?.invariant, 'block form works');
    assert.equal(marks?.tier, 'smoke');
  });
});

describe('path derivation', () => {
  it('derives the package name', () => {
    assert.equal(derivePackage('packages/api/test/foo.test.js'), 'api');
    assert.equal(derivePackage('scripts/foo.test.mjs'), null);
  });

  it('maps packages to their runner', () => {
    assert.equal(deriveRunner('packages/shared/src/x.test.ts', 'shared'), 'vitest');
    assert.equal(deriveRunner('packages/web/src/x.test.ts', 'web'), 'vitest');
    assert.equal(deriveRunner('packages/web/test/x.test.mjs', 'web'), 'node-test');
    assert.equal(deriveRunner('packages/api/test/x.test.js', 'api'), 'node-test');
    assert.equal(deriveRunner('packages/mcp-server/test/x.test.ts', 'mcp-server'), 'node-test-tsx');
  });

  it('defaults covers to the package source root', () => {
    assert.deepEqual(deriveCovers('packages/api/test/x.test.js', 'api'), ['packages/api/src']);
    assert.deepEqual(deriveCovers('scripts/x.test.mjs', null), ['scripts']);
  });

  it('builds a stable readable id', () => {
    assert.equal(makeCaseId('packages/api/test/tool-receipt.test.js'), 'api/test/tool-receipt');
    assert.equal(makeCaseId('scripts/check-thing.test.mjs'), 'scripts/check-thing');
  });
});

describe('selectAffected', () => {
  const cases = [
    { id: 'api/test/memory', covers: ['packages/api/src/domains/memory'] },
    { id: 'web/test/chat', covers: ['packages/web/src'] },
  ];

  it('returns nothing when nothing changed', () => {
    const result = selectAffected(cases, []);
    assert.equal(result.cases.length, 0);
    assert.equal(result.forced, false);
  });

  it('selects cases whose covers prefix matches the diff', () => {
    const result = selectAffected(cases, ['packages/api/src/domains/memory/tool-receipt.ts']);
    assert.deepEqual(
      result.cases.map((c) => c.id),
      ['api/test/memory'],
    );
    assert.equal(result.forced, false);
  });

  it('forces a full replay when a shared leaf dependency changes', () => {
    const result = selectAffected(cases, ['packages/shared/src/types/tool-receipt.ts']);
    assert.equal(result.forced, true);
    assert.equal(result.cases.length, cases.length);
  });

  it('does not treat a sibling directory as a prefix match', () => {
    const result = selectAffected(cases, ['packages/api/src/domains/memoryExtra/x.ts']);
    assert.equal(result.cases.length, 0);
  });

  it('does not force a full replay when only a shared test file changed', () => {
    const result = selectAffected(cases, ['packages/shared/src/__tests__/x.test.ts']);
    assert.equal(result.forced, false);
  });
});

describe('uncoveredChanges', () => {
  const cases = [{ id: 'api/test/memory', covers: ['packages/api/src/domains/memory'] }];

  it('reports source files no case protects', () => {
    const uncovered = uncoveredChanges(cases, [
      'packages/web/src/app/page.tsx',
      'packages/api/src/domains/memory/tool-receipt.ts',
    ]);
    assert.deepEqual(uncovered, ['packages/web/src/app/page.tsx']);
  });

  it('ignores docs, data, and test files', () => {
    const uncovered = uncoveredChanges(cases, [
      'docs/features/F303.md',
      'data/regression/runs.jsonl',
      'packages/web/src/x.test.ts',
    ]);
    assert.deepEqual(uncovered, []);
  });
});

describe('discoverCases', () => {
  it('keeps marked files and drops unmarked ones', () => {
    const repo = makeRepo({
      'packages/api/test/marked.test.js': '// @invariant stays true\n// @tier smoke\ntest("x", () => {});\n',
      'packages/api/test/plain.test.js': 'test("y", () => {});\n',
      'packages/api/node_modules/pkg/nested.test.js': '// @invariant ignored\n',
      'packages/web/src/thing.test.ts': '// @invariant web stays true\n',
    });

    const cases = discoverCases(repo);
    assert.deepEqual(
      cases.map((c) => c.id),
      ['api/test/marked', 'web/src/thing'],
    );

    const marked = cases[0];
    assert.equal(marked.runner, 'node-test');
    assert.deepEqual(marked.covers, ['packages/api/src']);
  });
});

describe('summarize', () => {
  it('reports never green when no run exists', () => {
    const repo = makeRepo({ 'packages/api/test/marked.test.js': '// @invariant x\n' });
    const cases = discoverCases(repo);
    const summary = summarize(repo, cases, [], { head: 'abc1234', dirtyFiles: [] });

    assert.equal(summary.count, 1);
    assert.equal(summary.lastGreen, null);
    assert.equal(summary.head, 'abc1234');
  });
});

describe('buildInvocation', () => {
  it('wires the api registry setup for node-test cases', () => {
    const invocation = buildInvocation(
      {
        id: 'api/test/memory',
        file: 'packages/api/test/memory.test.js',
        package: 'api',
        runner: 'node-test',
      },
      'D:/repo',
    );

    assert.equal(invocation.cmd, process.execPath);
    assert.ok(invocation.args.includes('--test'));
    assert.ok(invocation.args.some((a) => a.startsWith('file://') && a.endsWith('setup-cat-registry.js')));
    assert.equal(invocation.cwd, join('D:/repo', 'packages', 'api'));
  });

  it('calls vitest directly with the current node', () => {
    const repo = makeRepo({
      'packages/web/node_modules/vitest/vitest.mjs': 'export {};\n',
      'packages/web/src/thing.test.ts': '// @invariant x\n',
    });

    const invocation = buildInvocation(
      {
        id: 'web/src/thing',
        file: 'packages/web/src/thing.test.ts',
        package: 'web',
        runner: 'vitest',
      },
      repo,
    );

    assert.equal(invocation.cmd, process.execPath);
    assert.ok(invocation.args[0].endsWith('vitest.mjs'));
    assert.deepEqual(invocation.args.slice(1), ['run', 'src/thing.test.ts']);
  });

  it('falls back to pnpm when vitest is not installed locally', () => {
    const invocation = buildInvocation(
      {
        id: 'web/src/thing',
        file: 'packages/web/src/thing.test.ts',
        package: 'web',
        runner: 'vitest',
      },
      makeRepo({}),
    );

    assert.match(invocation.cmd, /^pnpm(?:\.cmd)?$/);
    assert.deepEqual(invocation.args, ['exec', 'vitest', 'run', 'src/thing.test.ts']);
  });
});

describe('parseMutation', () => {
  it('splits a file, a find, and a replace', () => {
    assert.deepEqual(parseMutation('packages/api/src/a.ts :: return 1 :: return 2'), {
      file: 'packages/api/src/a.ts',
      find: 'return 1',
      replace: 'return 2',
    });
  });

  it('normalises backslashes in the target path', () => {
    assert.equal(parseMutation('packages\\api\\dist\\a.js :: x :: y').file, 'packages/api/dist/a.js');
  });

  it('rejects a spec with too few parts', () => {
    assert.equal(parseMutation('packages/api/src/a.ts :: return 1'), null);
  });

  it('rejects an empty part', () => {
    assert.equal(parseMutation('packages/api/src/a.ts ::  :: return 2'), null);
  });

  it('rejects a target that is not source code', () => {
    assert.equal(parseMutation('docs/readme.md :: a :: b'), null);
  });
});

describe('parseMarks with mutations', () => {
  it('collects every mutation line', () => {
    const marks = parseMarks(
      [
        '// @invariant x stays y',
        '// @mutation packages/a/src/x.ts :: a :: b',
        '// @mutation packages/a/src/y.ts :: c :: d',
      ].join('\n'),
    );

    assert.equal(marks.mutations.length, 2);
    assert.equal(marks.mutations[1].find, 'c');
  });

  it('drops a malformed mutation instead of guessing', () => {
    const marks = parseMarks('// @invariant x stays y\n// @mutation broken');
    assert.deepEqual(marks.mutations, []);
  });

  it('still returns null when no invariant is present', () => {
    assert.equal(parseMarks('// @mutation packages/a/src/x.ts :: a :: b'), null);
  });
});

describe('applyMutation', () => {
  const mutation = { find: 'return 1', replace: 'return 2' };

  it('replaces the only occurrence', () => {
    const result = applyMutation('function f() {\n  return 1;\n}\n', mutation);
    assert.equal(result.ok, true);
    assert.match(result.content, /return 2;/);
  });

  it('refuses a find that matches nothing', () => {
    assert.deepEqual(applyMutation('return 3;', mutation), { ok: false, reason: 'find-not-found' });
  });

  it('refuses an ambiguous find rather than picking one', () => {
    assert.deepEqual(applyMutation('return 1;\nreturn 1;\n', mutation), {
      ok: false,
      reason: 'find-ambiguous',
      occurrences: 2,
    });
  });

  it('treats dollar signs in the replacement as literal text', () => {
    const result = applyMutation('const a = 1;', { find: '1', replace: "'$&'" });
    assert.equal(result.content, "const a = '$&';");
  });

  it('reports no-change when the replacement equals the find', () => {
    assert.deepEqual(applyMutation('const a = 1;', { find: '1', replace: '1' }), {
      ok: false,
      reason: 'no-change',
    });
  });
});

describe('classifyProbe', () => {
  const pass = { result: 'pass' };
  const fail = { result: 'fail' };

  it('calls a red test under a mutation killed', () => {
    assert.equal(classifyProbe(fail, pass), 'killed');
  });

  it('calls a green test survived when the file is actually loaded', () => {
    assert.equal(classifyProbe(pass, fail), 'survived');
  });

  it('calls a green test unreached when even a poisoned import stays green', () => {
    assert.equal(classifyProbe(pass, pass), 'unreached');
  });

  it('calls a green test unreached when no reachability run happened', () => {
    assert.equal(classifyProbe(pass, null), 'unreached');
  });
});

describe('recoverInterruptedProbe', () => {
  it('restores the file recorded in the journal and clears it', () => {
    const root = makeRepo({ 'data/regression/probe-journal.json': '' });
    const target = join(root, 'src', 'a.ts');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(target, 'mutated', 'utf8');
    writeFileSync(
      join(root, 'data', 'regression', 'probe-journal.json'),
      JSON.stringify({ file: target, original: 'original' }),
      'utf8',
    );

    assert.equal(recoverInterruptedProbe(root), target);
    assert.equal(readFileSync(target, 'utf8'), 'original');
    assert.equal(existsSync(join(root, 'data', 'regression', 'probe-journal.json')), false);
  });

  it('does nothing when there is no journal', () => {
    const root = makeRepo({});
    assert.equal(recoverInterruptedProbe(root), null);
  });
});
