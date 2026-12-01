import { type CatId, catRegistry } from '@cat-cafe/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { OwnerAuthProvenance } from '../domains/cats/services/agents/invocation/owner-auth-provenance.js';
import { normalizeOwnerAuthProvenance } from '../domains/cats/services/agents/invocation/owner-auth-provenance.js';
import type { MultiMentionOrchestrator } from '../domains/cats/services/agents/routing/MultiMentionOrchestrator.js';
import type { StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { MultiMentionRouteDeps } from './callback-multi-mention-routes.js';

type DeliveryPolicy =
  | 'queue'
  | 'display_only_queue_unavailable'
  | 'display_only_unverified_source'
  | 'display_only_unverified_thread'
  | 'display_only_source_terminal'
  | 'display_only_action';

export type MultiMentionResultDeliveryStatus =
  | DeliveryPolicy
  | 'pending'
  | 'queued'
  | 'canceled'
  | 'thread_unavailable'
  | 'failed';

export interface MultiMentionResultDelivery {
  deliver(): Promise<void>;
  cancel(): void;
  status(): MultiMentionResultDeliveryStatus;
}

interface ResultDeliveryInput {
  deps: MultiMentionRouteDeps;
  orchestrator: MultiMentionOrchestrator;
  requestId: string;
  threadId: string;
  userId: string;
  sourceInvocationId: string;
  sourceParentInvocationId: string;
  sourceCatId: CatId;
  ownerAuthProvenance: OwnerAuthProvenance;
  actionScoped: boolean;
  log: FastifyBaseLogger;
}

async function resolveDeliveryPolicy(input: ResultDeliveryInput): Promise<DeliveryPolicy> {
  if (input.actionScoped) return 'display_only_action';
  const store = input.deps.invocationRecordStore;
  if (typeof store.get !== 'function') return 'display_only_unverified_source';
  const source = await store.get(input.sourceParentInvocationId);
  if (
    !source ||
    source.threadId !== input.threadId ||
    source.userId !== input.userId ||
    !source.targetCats.includes(input.sourceCatId)
  ) {
    return 'display_only_unverified_source';
  }
  // A callback is evidence delivery, never a new unfenced carrier for an external action.
  if (source.actionLeaseCarrier?.kind === 'action_successor') return 'display_only_action';
  if (source.actionLeaseCarrier?.kind !== 'none') return 'display_only_unverified_source';
  if (source.status === 'canceled' || source.status === 'failed') return 'display_only_source_terminal';
  if (!input.deps.threadStore) return 'display_only_unverified_thread';
  return input.deps.invocationQueue && input.deps.queueProcessor?.tryAutoExecute
    ? 'queue'
    : 'display_only_queue_unavailable';
}

function resultContent(input: ResultDeliveryInput, policy: DeliveryPolicy): string {
  const result = input.orchestrator.getResult(input.requestId);
  const lines = [
    `[Multi-Mention result: ${input.requestId}]`,
    '请接回本次研究任务，按原始用户要求和本次委派范围整理以下输出；缺失结果应明确说明。',
    '先确认当前上下文包含原任务目标、约束和交付要求；缺少时先召回来源，无法恢复时只整理已有输出并说明范围，不推断原任务已完成。',
    '以下按来源收集各 Agent 的原始输出，服务端未另行调用模型总结；保留出处、分歧和不确定项，不补造结论。',
    '这是研究证据回流，不是新的子任务，也不证明任何外部 action 已完成；不要重复派发本次请求。',
    '',
    '## Multi-Mention 结果汇总（按来源收集的原始输出）',
    '',
    `**问题**: ${result.request.question}`,
    `**状态**: ${result.request.status}`,
    '',
  ];
  if (policy !== 'queue') {
    lines.push(`自动续跑状态: ${policy}（自动续跑已抑制；结果保留供查阅）。`, '');
  }
  for (const response of result.responses) {
    const label = catRegistry.tryGet(response.catId)?.config.displayName ?? response.catId;
    if (response.status === 'received') lines.push(`### ${label}`, response.content || '(空回答)', '');
    else
      lines.push(
        `### ${label} — ${response.status === 'timeout' ? '超时' : '失败'}`,
        response.content || '(无输出)',
        '',
      );
    for (const execution of response.executions ?? []) {
      lines.push(`执行来源 ID：${execution.invocationId}`);
      if (execution.sessionBindings?.length) {
        lines.push(`实际 Session 绑定：${JSON.stringify(execution.sessionBindings)}`);
      } else {
        lines.push('实际 Session 绑定：unknown（本次执行没有记录到可验证绑定）');
      }
      lines.push('该 ID 只用于服务端核对来源，不是 Session 恢复凭证。', '');
    }
    if (response.continuation) {
      lines.push(
        `续接状态：${response.continuation.status}；逻辑 Session：${response.continuation.logicalSession ?? 'unknown'}；原生上下文连续性：${response.continuation.nativeSession ?? 'unknown'}。`,
        '',
      );
    }
  }
  return lines.join('\n');
}

async function threadExists(input: ResultDeliveryInput): Promise<boolean> {
  if (!input.deps.threadStore) return true;
  const thread = await input.deps.threadStore.get(input.threadId);
  return Boolean(thread && !thread.deletedAt);
}

async function queueResult(input: ResultDeliveryInput, message: StoredMessage, onAdmitted: () => void): Promise<void> {
  const { invocationQueue, queueProcessor } = input.deps;
  const tryAutoExecute = queueProcessor?.tryAutoExecute;
  if (!invocationQueue || !tryAutoExecute) throw new Error('Multi-mention callback queue unavailable');
  const result = input.orchestrator.getResult(input.requestId);
  const queued = invocationQueue.enqueue({
    threadId: input.threadId,
    userId: input.userId,
    ownerAuthProvenance: normalizeOwnerAuthProvenance(input.ownerAuthProvenance),
    content: message.content,
    messageId: message.id,
    source: 'agent',
    sourceCategory: 'a2a',
    targetCats: [result.request.callbackTo],
    callerCatId: input.sourceCatId,
    a2aParentInvocationId: input.sourceInvocationId,
    intent: 'execute',
    autoExecute: true,
    idempotencyKey: `multi-mention-result:${input.requestId}`,
    continuationKey: `multi-mention-result:${input.requestId}`,
  });
  if (queued.outcome !== 'enqueued' || !queued.entry) {
    throw new Error('Multi-mention result queue admission failed');
  }
  onAdmitted();
  // No original-target completion hook: a summary must never aggregate itself.
  await tryAutoExecute.call(queueProcessor, input.threadId).catch((error) => {
    input.log.error({ error, requestId: input.requestId }, 'Multi-mention result remains queued after pump failure');
  });
}

/** Per-request delivery guard; this is a projection of the existing in-memory orchestrator. */
export function createMultiMentionResultDelivery(input: ResultDeliveryInput): MultiMentionResultDelivery {
  let started: Promise<void> | undefined;
  let canceled = false;
  let admitted = false;
  let deliveryStatus: MultiMentionResultDeliveryStatus = 'pending';

  async function enqueueIfAllowed(policy: DeliveryPolicy, message: StoredMessage): Promise<void> {
    if (policy !== 'queue' || canceled) return;
    if (!(await threadExists(input))) {
      deliveryStatus = 'thread_unavailable';
      return;
    }
    const currentPolicy = await resolveDeliveryPolicy(input);
    if (canceled) return;
    if (currentPolicy !== 'queue') {
      deliveryStatus = currentPolicy;
      return;
    }
    await queueResult(input, message, () => {
      admitted = true;
      deliveryStatus = 'queued';
    });
  }

  async function deliverOnce(): Promise<void> {
    try {
      if (canceled) return;
      if (!(await threadExists(input))) {
        deliveryStatus = 'thread_unavailable';
        return;
      }
      const policy = await resolveDeliveryPolicy(input);
      if (canceled) return;
      const result = input.orchestrator.getResult(input.requestId);
      const source = {
        connector: 'multi-mention-result',
        label: 'Multi-Mention 结果',
        icon: 'users',
        meta: {
          initiator: input.sourceCatId,
          callbackTo: result.request.callbackTo,
          sourceInvocationId: input.sourceInvocationId,
          sourceParentInvocationId: input.sourceParentInvocationId,
          ownerAuthProvenance: normalizeOwnerAuthProvenance(input.ownerAuthProvenance),
          continuationKey: `multi-mention-result:${input.requestId}`,
          targets: [...result.request.targets],
          requestId: input.requestId,
          requestStatus: result.request.status,
          callbackDelivery: policy,
        },
      };
      const message = await input.deps.messageStore.append({
        userId: input.userId,
        catId: result.request.callbackTo,
        content: resultContent(input, policy),
        mentions: [],
        timestamp: Date.now(),
        threadId: input.threadId,
        source,
      });
      input.deps.socketManager.broadcastToRoom(`thread:${input.threadId}`, 'connector_message', {
        threadId: input.threadId,
        message: { id: message.id, type: 'connector', content: message.content, source, timestamp: message.timestamp },
      });
      deliveryStatus = canceled ? 'canceled' : policy;
      await enqueueIfAllowed(policy, message);
    } catch (error) {
      deliveryStatus = 'failed';
      input.log.error({ error, requestId: input.requestId }, 'Multi-mention result delivery failed');
    }
  }

  return {
    deliver() {
      if (started) return started;
      started = deliverOnce();
      return started;
    },
    cancel() {
      // Admission transfers delivery to the existing queue; this guard cannot retract it.
      if (admitted) return;
      canceled = true;
      deliveryStatus = 'canceled';
    },
    status: () => deliveryStatus,
  };
}
