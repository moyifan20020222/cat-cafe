/**
 * F-REVIEW ⑥：把"自动派发 peer-reviewer 审查"接通到派发层。
 *
 * 背景：F-REVIEW Phase 2（见 `GitHubPrDiff.ts`）已建好"拉取 PR diff + PyPI/npm supply-chain
 * 初判 + 新增行密钥泄露扫描"的富化管道，且 `SystemPromptBuilder`/`PipelinePromptBuilder` 已能
 * 在 `InvocationContext.reviewSubject` 存在时注入该上下文。但生产派发层从未设置 `reviewSubject`，
 * 也从不触发 peer-reviewer 审查调用——管道"写了没接上"。
 *
 * 本模块是缺失的**生产钩子（producer）**：
 *   1. 仅对审查模式仓库（`isReviewEligible`，由调用方注入，通常对应 `maintainer_review`）派发；
 *   2. 用既有 `resolveReviewer`（F032）选 peer-reviewer（排除作者、peer-reviewer 角色、可用）；
 *   3. 预暖 review 上下文（`resolveReviewContext` 写进程内 `reviewDiffCache`，fail-open：无 token/
 *      网络失败退回"盲审"）；
 *   4. 把 `ReviewSubject` 暂存到进程内 `pendingReviewSubject`（与 `reviewDiffCache` 同构），供 route
 *      构建器在构造 peer-reviewer 的 `InvocationContext` 时取用——**不改动任何函数签名**，零侵入
 *      派发核心契约；
 *   5. 通过既有 `invokeTrigger.trigger` 触发 peer-reviewer 调用（→ ConnectorInvokeTrigger →
 *      routeExecution → route 构建器 → SystemPromptBuilder 注入），全程 fail-open。
 *
 * 消费端：见 `route-parallel.ts` / `route-serial.ts` 的 `takePendingReviewSubject` 钩子。
 */

import type { CatId } from '@cat-cafe/shared';
import { resolveReviewer } from '../../cats/services/collaboration/reviewer-matcher.js';
import {
  resolveReviewContext,
  type ReviewSubject,
} from './GitHubPrDiff.js';

/** 进程内 pending review subject 缓存（与 `reviewDiffCache` 同构，仅本进程生命周期）。 */
const pendingReviewSubject = new Map<string, ReviewSubject>();
const PENDING_REVIEW_SUBJECT_MAX = 64;

function pendingKey(threadId: string, catId: string): string {
  return `${threadId}:${catId}`;
}

/** 暂存某 thread:cat 的 review subject，供 route 构建器取用后清除。 */
export function setPendingReviewSubject(threadId: string, catId: string, subject: ReviewSubject): void {
  if (pendingReviewSubject.size >= PENDING_REVIEW_SUBJECT_MAX) {
    const oldest = pendingReviewSubject.keys().next().value;
    if (typeof oldest === 'string') pendingReviewSubject.delete(oldest);
  }
  pendingReviewSubject.set(pendingKey(threadId, catId), subject);
}

/** 取出并清除某 thread:cat 的 review subject（取后删除，避免陈旧复用）。 */
export function takePendingReviewSubject(threadId: string, catId: string): ReviewSubject | undefined {
  const key = pendingKey(threadId, catId);
  const subject = pendingReviewSubject.get(key);
  if (subject) pendingReviewSubject.delete(key);
  return subject;
}

/** 测试/调试用：清空 pending 缓存。 */
export function clearPendingReviewSubjects(): void {
  pendingReviewSubject.clear();
}

export interface ReviewDispatchDeps {
  /** 触发 peer-reviewer 调用（既有 `ConnectorInvokeTrigger.trigger`）。 */
  readonly invokeTrigger: {
    trigger(
      threadId: string,
      catId: CatId,
      userId: string,
      message: string,
      messageId: string,
    ): void | Promise<unknown>;
  };
  /** 审查派发用户（通常是 connector 的 defaultUserId）。 */
  readonly defaultUserId: string;
  /**
   * 仓库审查资格门控（可选）：返回 true 才自动派发。调用方通常注入
   * `repoConfigStore.getByRepo(repo).reviewMode === 'maintainer_review'`。
   * 不提供则对所有传入仓库派发（交由部署方自行控制 allowlist）。
   */
  readonly isReviewEligible?: (repoFullName: string) => Promise<boolean> | boolean;
  /** GitHub token（可选；缺省走 `resolveGhCliToken`）。 */
  readonly token?: string | null;
  /** 日志（可选，best-effort）。接受 console / pino / Fastify logger 等通用签名。 */
  readonly log?: {
    info?(msg: string | object, ...args: unknown[]): void;
    warn?(msg: string | object, ...args: unknown[]): void;
  };
}

export interface ReviewDispatchInput {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly headSha?: string;
  readonly threadId: string;
  /** 触发派发的消息 id（用作 invokeTrigger 的 messageId）。 */
  readonly messageId: string;
  /** PR 作者（用于 `resolveReviewer` 排除自审）；可选，缺省退化为默认猫。接受 CatId 或原始登录名字符串。 */
  readonly author?: CatId | string;
}

export interface ReviewDispatchResult {
  readonly dispatched: boolean;
  readonly reviewer?: CatId;
  readonly reason?: string;
}

/**
 * 在 PR 打开（非 draft、非仓库主）时，自动派发一次 peer-reviewer 审查，并把 PR 坐标暂存为
 * `ReviewSubject`，使 route 构建器在构造 reviewer 上下文时注入自动拉取的 diff / supply-chain /
 * 密钥告警。全程 fail-open：任一环节失败仅告警，不影响 PR 通知主流程。
 */
export async function dispatchPeerReview(
  deps: ReviewDispatchDeps,
  input: ReviewDispatchInput,
): Promise<ReviewDispatchResult> {
  // 1. 资格门控（可选）
  if (deps.isReviewEligible) {
    try {
      const eligible = await deps.isReviewEligible(input.repoFullName);
      if (!eligible) return { dispatched: false, reason: 'repo not review-eligible' };
    } catch {
      return { dispatched: false, reason: 'eligibility check failed' };
    }
  }

  // 2. 选 reviewer（F032：排除作者、peer-reviewer 角色、可用）
  let reviewer: CatId;
  try {
    const match = await resolveReviewer({
      author: (input.author as CatId) ?? ('__system__' as CatId),
      threadId: input.threadId,
    });
    reviewer = match.reviewer;
  } catch (err) {
    deps.log?.warn?.({ err, repo: input.repoFullName }, '[review-dispatch] reviewer selection failed');
    return { dispatched: false, reason: 'reviewer selection failed' };
  }

  // 3. 构造 review subject
  const subject: ReviewSubject = {
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    ...(input.headSha ? { headSha: input.headSha } : {}),
  };

  // 4. 预暖 review 上下文（写进程内 reviewDiffCache，fail-open）
  try {
    await resolveReviewContext(subject, deps.token ? { token: deps.token } : {});
  } catch (err) {
    deps.log?.warn?.({ err, repo: input.repoFullName }, '[review-dispatch] prewarm review context failed (fallback to blind review)');
  }

  // 5. 暂存 subject，供 route 构建器取用
  setPendingReviewSubject(input.threadId, reviewer as string, subject);

  // 6. 触发 peer-reviewer 调用（走既有 invokeTrigger → routeExecution → route 构建器）
  const content = `请审阅 PR ${input.repoFullName}#${input.prNumber}${input.headSha ? ` (HEAD ${input.headSha})` : ''}：基于真实 diff 给出结构化 code review 结论（APPROVE / REQUEST_CHANGES / COMMENT）。`;
  try {
    await deps.invokeTrigger.trigger(input.threadId, reviewer, deps.defaultUserId, content, input.messageId);
  } catch (err) {
    deps.log?.warn?.({ err, reviewer, repo: input.repoFullName }, '[review-dispatch] trigger reviewer failed');
    return { dispatched: false, reason: 'trigger failed' };
  }

  return { dispatched: true, reviewer };
}
