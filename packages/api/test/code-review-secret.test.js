import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  scanDiffForSecretLeaks,
  buildSecretLeaksSection,
} from '../dist/domains/community/github/GitHubPrDiff.js';

/** @type {import('../dist/domains/community/github/GitHubPrDiff.js').GhPrFile} */
const fileWithSecret = {
  filename: 'src/config.ts',
  status: 'modified',
  additions: 4,
  deletions: 0,
  patch: [
    '@@ -0,0 +1,4 @@',
    '+import axios from "axios";',
    '+const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";',
    '+const ak = "AKIA0123456789ABCDEF";',
    '+export const api = axios.create({ headers: { Authorization: token } });',
  ].join('\n'),
};

test('scanDiffForSecretLeaks: 命中新增行中的 GitHub / AWS 密钥，定位到新文件行号', () => {
  const findings = scanDiffForSecretLeaks([fileWithSecret]);
  // ghp 在第 2 行，AKIA 在第 3 行
  assert.equal(findings.length, 2);
  for (const f of findings) {
    assert.equal(f.severity, 'blocker');
    assert.equal(f.category, 'security');
    assert.equal(f.file, 'src/config.ts');
    assert.equal(f.confidence, 'high');
  }
  const byLine = Object.fromEntries(findings.map((f) => [f.line, f.comment]));
  assert.match(byLine[2], /github-token|github|凭证/);
  assert.match(byLine[3], /aws-access-key|凭证/);
});

test('scanDiffForSecretLeaks: 删除行 / 上下文行中的密钥不计入', () => {
  const file = {
    filename: 'src/old.ts',
    status: 'modified',
    additions: 0,
    deletions: 1,
    patch: [
      '@@ -1,2 +1,1 @@',
      '-const leaked = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";',
      ' const kept = 1;',
    ].join('\n'),
  };
  assert.deepEqual(scanDiffForSecretLeaks([file]), []);
});

test('scanDiffForSecretLeaks: 无 patch 的文件跳过', () => {
  assert.deepEqual(scanDiffForSecretLeaks([{ filename: 'x', status: 'modified', additions: 0, deletions: 0 }]), []);
});

test('buildSecretLeaksSection: 生成可注入 reviewer 的告警段落', () => {
  const findings = scanDiffForSecretLeaks([fileWithSecret]);
  const section = buildSecretLeaksSection(findings);
  assert.match(section, /密钥\/凭证泄露/);
  assert.match(section, /src\/config\.ts/);
  assert.match(section, /blocker/);
});
