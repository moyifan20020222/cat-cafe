import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractNodeDeps,
  assessNpmProvenance,
  fetchNpmPackageInfo,
  buildNpmDependencyReviewContext,
} from '../dist/domains/community/github/NpmProvenance.js';

const POPULAR_FOR_TEST = ['lodash', 'express', 'react', 'requests'];

test('extractNodeDeps: 解析 package.json 依赖块内新增，排除块外元字段', () => {
  const diff = [
    '+++ b/package.json',
    '@@ -1,5 +1,7 @@',
    '+  "dependencies": {',
    '+    "lodash": "^4.17.21",',
    '+    "@types/node": "^20.0.0",',
    '+  },',
    '+  "devDependencies": {',
    '+    "jest": "^29.0.0"',
    '+  },',
    '+  "description": "new desc"',
    '-  "description": "old"',
    ' context line',
  ].join('\n');
  const deps = extractNodeDeps(diff).sort();
  assert.deepEqual(deps, ['@types/node', 'jest', 'lodash'].sort());
});

test('extractNodeDeps: 解析 npm/pnpm add 命令中的包名', () => {
  const diff = [
    '+// installed via cli',
    '+npm install axios',
    '+pnpm add -D typescript',
    '+yarn add left-pad',
  ].join('\n');
  const deps = extractNodeDeps(diff).sort();
  assert.deepEqual(deps, ['axios', 'left-pad', 'typescript'].sort());
});

test('extractNodeDeps: 忽略删除行与上下文行中的依赖声明', () => {
  const diff = [
    '@@ -1,4 +1,4 @@',
    '   "dependencies": {',
    '     "keep": "1.0.0",',
    '-    "removed-pkg": "1.0.0",',
    '+    "added-pkg": "2.0.0"',
    '   },',
  ].join('\n');
  assert.deepEqual(extractNodeDeps(diff), ['added-pkg']);
});

test('assessNpmProvenance: 包名近似热门包 → high', () => {
  const a = assessNpmProvenance(
    { name: 'reqests', version: '1.0.0', recentDownloads: 50000, firstUploadIso: '2015-01-01T00:00:00Z' },
    { popularNames: POPULAR_FOR_TEST, now: new Date('2026-01-01') },
  );
  assert.equal(a.risk, 'high');
  assert.match(a.reasons.join('；'), /拼写劫持/);
});

test('assessNpmProvenance: 低下载量 + 近期新建 → high', () => {
  const a = assessNpmProvenance(
    { name: 'some-random-pkg', version: '0.0.1', recentDownloads: 5, firstUploadIso: '2026-09-20T00:00:00Z' },
    { popularNames: POPULAR_FOR_TEST, now: new Date('2026-10-01') },
  );
  assert.equal(a.risk, 'high');
});

test('assessNpmProvenance: 仅低下载量 → medium；仅近期新建 → medium', () => {
  const lowDl = assessNpmProvenance(
    { name: 'some-random-pkg', version: '0.0.1', recentDownloads: 5, firstUploadIso: '2015-01-01T00:00:00Z' },
    { popularNames: POPULAR_FOR_TEST, now: new Date('2026-01-01') },
  );
  assert.equal(lowDl.risk, 'medium');
  const recent = assessNpmProvenance(
    { name: 'some-random-pkg', version: '0.0.1', recentDownloads: 999999, firstUploadIso: '2026-09-20T00:00:00Z' },
    { popularNames: POPULAR_FOR_TEST, now: new Date('2026-10-01') },
  );
  assert.equal(recent.risk, 'medium');
});

test('assessNpmProvenance: 元数据正常 → low（仍需人工确认）', () => {
  const a = assessNpmProvenance(
    { name: 'lodash', version: '4.17.21', recentDownloads: 999999, firstUploadIso: '2012-01-01T00:00:00Z' },
    { popularNames: POPULAR_FOR_TEST, now: new Date('2026-01-01') },
  );
  assert.equal(a.risk, 'low');
});

const fakeFetchFor = (overrides = {}) => {
  return async (url) => {
    if (url.includes('api.npmjs.org/downloads')) {
      return { ok: true, status: 200, json: async () => ({ downloads: 50 }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        name: 'reqests',
        'dist-tags': { latest: '1.0.0' },
        time: { created: '2026-09-01T00:00:00Z' },
        ...overrides,
      }),
    };
  };
};

test('fetchNpmPackageInfo: 经可注入 fetch 拉取 registry + downloads', async () => {
  const info = await fetchNpmPackageInfo('reqests', { fetchFn: fakeFetchFor() });
  assert.equal(info?.name, 'reqests');
  assert.equal(info?.version, '1.0.0');
  assert.equal(info?.recentDownloads, 50);
  assert.equal(info?.firstUploadIso, '2026-09-01T00:00:00Z');
});

test('fetchNpmPackageInfo: 包不存在 / fetch 失败 → null（优雅降级）', async () => {
  const fail = async () => ({ ok: false, status: 404, json: async () => ({}) });
  assert.equal(await fetchNpmPackageInfo('nope', { fetchFn: fail }), null);
});

test('buildNpmDependencyReviewContext: 无导入返回 null', async () => {
  assert.equal(await buildNpmDependencyReviewContext(' context only\n no deps'), null);
});

test('buildNpmDependencyReviewContext: 拼写劫持包被标高危', async () => {
  const diff = [
    '+++ b/package.json',
    '@@ -1,2 +1,3 @@',
    '+  "dependencies": {',
    '+    "reqests": "^1.0.0"',
    '+  }',
  ].join('\n');
  const r = await buildNpmDependencyReviewContext(diff, {
    fetchFn: fakeFetchFor(),
    popularNames: POPULAR_FOR_TEST,
    now: new Date('2026-10-01'),
  });
  assert.ok(r, '应返回结果');
  assert.deepEqual(r?.riskyImports, ['reqests']);
  assert.match(r?.depSection ?? '', /高危/);
  assert.match(r?.depSection ?? '', /reqests/);
});
