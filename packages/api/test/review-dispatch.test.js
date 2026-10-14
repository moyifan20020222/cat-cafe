/**
 * Regression test for F-REVIEW ⑥ producer:
 * `packages/api/src/domains/community/github/review-dispatch.ts`
 *
 * 验证 `dispatchPeerReview` 的两条核心契约：
 *   1. 资格门控通过后，调用 `invokeTrigger.trigger` 触发 peer-reviewer，并把
 *      `ReviewSubject` 暂存到进程内 pending 缓存，供 route 构建器取用（producer→consumer 握手）。
 *   2. 全程 fail-open：资格门控失败 / trigger 抛错 都不抛出，仅返回 dispatched:false。
 *
 * 为确定性（离线、无 GitHub 网络调用），用 `mock.module` 把 `resolveReviewer`
 * 和 `resolveReviewContext` 桩掉——它们分别负责选 reviewer 与拉取 PR diff。
 */

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

const testDir = dirname(fileURLToPath(import.meta.url));
const distBase = resolve(testDir, '../dist');

// 用 file:// URL 注册 mock，避免 Windows 反斜杠路径与 loader 解析 URL 不匹配
const ghPrDiffUrl = pathToFileURL(resolve(distBase, 'domains/community/github/GitHubPrDiff.js')).href;
const reviewerMatcherUrl = pathToFileURL(
  resolve(distBase, 'domains/cats/services/collaboration/reviewer-matcher.js'),
).href;

// 桩：跳过真实 roster / GitHub 网络
mock.module(ghPrDiffUrl, {
  namedExports: { resolveReviewContext: async () => null },
});
mock.module(reviewerMatcherUrl, {
  namedExports: { resolveReviewer: async () => ({ reviewer: 'mockReviewer' }) },
});

const { dispatchPeerReview, takePendingReviewSubject, clearPendingReviewSubjects } = await import(
  '../dist/domains/community/github/review-dispatch.js'
);

test('dispatchPeerReview: 资格通过时派发成功并暂存 reviewSubject', async () => {
  clearPendingReviewSubjects();
  const triggered = [];
  const invokeTrigger = {
    trigger: async (...args) => {
      triggered.push(args);
    },
  };

  const res = await dispatchPeerReview(
    {
      invokeTrigger,
      defaultUserId: 'u1',
      isReviewEligible: () => true,
      token: 'tok',
      log: { warn: () => {} },
    },
    {
      repoFullName: 'owner/repo',
      prNumber: 42,
      headSha: 'abc123',
      threadId: 't1',
      messageId: 'm1',
      author: 'alice',
    },
  );

  assert.equal(res.dispatched, true);
  assert.equal(res.reviewer, 'mockReviewer');

  // 触发了一次 invokeTrigger，且参数正确
  assert.equal(triggered.length, 1);
  const [threadId, reviewer, userId, content, messageId] = triggered[0];
  assert.equal(threadId, 't1');
  assert.equal(reviewer, 'mockReviewer');
  assert.equal(userId, 'u1');
  assert.match(content, /owner\/repo#42/);
  assert.match(content, /abc123/);
  assert.equal(messageId, 'm1');

  // producer→consumer：route 构建器应能取回 subject
  const subject = takePendingReviewSubject('t1', 'mockReviewer');
  assert.ok(subject, 'pending review subject 应存在');
  assert.equal(subject.repoFullName, 'owner/repo');
  assert.equal(subject.prNumber, 42);
  assert.equal(subject.headSha, 'abc123');

  // 取后清除，避免陈旧复用
  assert.equal(takePendingReviewSubject('t1', 'mockReviewer'), undefined);
});

test('dispatchPeerReview: 资格门控为 false 时不派发、不暂存', async () => {
  clearPendingReviewSubjects();
  let triggered = 0;
  const res = await dispatchPeerReview(
    {
      invokeTrigger: { trigger: async () => { triggered++; } },
      defaultUserId: 'u1',
      isReviewEligible: () => false,
    },
    { repoFullName: 'o/r', prNumber: 1, threadId: 't2', messageId: 'm2' },
  );

  assert.equal(res.dispatched, false);
  assert.equal(res.reason, 'repo not review-eligible');
  assert.equal(triggered, 0);
  assert.equal(takePendingReviewSubject('t2', 'mockReviewer'), undefined);
});

test('dispatchPeerReview: trigger 抛错时 fail-open 不抛出', async () => {
  clearPendingReviewSubjects();
  const res = await dispatchPeerReview(
    {
      invokeTrigger: {
        trigger: async () => {
          throw new Error('boom');
        },
      },
      defaultUserId: 'u1',
      isReviewEligible: () => true,
    },
    { repoFullName: 'o/r', prNumber: 1, threadId: 't3', messageId: 'm3' },
  );

  assert.equal(res.dispatched, false);
  assert.equal(res.reason, 'trigger failed');
});

test('dispatchPeerReview: 缺省 author 时退化为系统默认（不抛错）', async () => {
  clearPendingReviewSubjects();
  let triggered = 0;
  const res = await dispatchPeerReview(
    {
      invokeTrigger: { trigger: async () => { triggered++; } },
      defaultUserId: 'u1',
      isReviewEligible: () => true,
    },
    { repoFullName: 'o/r', prNumber: 7, threadId: 't4', messageId: 'm4' },
  );

  assert.equal(res.dispatched, true);
  assert.equal(triggered, 1);
  assert.ok(takePendingReviewSubject('t4', 'mockReviewer'));
});
