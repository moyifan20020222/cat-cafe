import { createHash } from 'node:crypto';
import { type CatId, createCatId, type RichInteractiveBlock } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { boundQuestionSourceStatus } from '../domains/cats/services/agents/invocation/bound-question-source.js';
import type { InvocationQueue, QueueEntry } from '../domains/cats/services/agents/invocation/InvocationQueue.js';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { createInitialQueuedMessageCustody } from '../domains/cats/services/agents/invocation/QueuedMessageCustodyCoordinator.js';
import { stampVisibleTurn } from '../domains/cats/services/agents/invocation/visible-turn.js';
import type { IInvocationRecordStore } from '../domains/cats/services/stores/ports/InvocationRecordStore.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import { projectQueueReceipt } from '../domains/cats/services/stores/ports/queued-message-receipt.js';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../domains/cats/services/stores/ports/TurnExecutionStore.js';
import { isTimelinePublished } from '../domains/cats/services/stores/visibility.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { emitQueueUpdated } from '../utils/queue-enrichment.js';
import { resolveStrictUserId } from '../utils/request-identity.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import { getMultiMentionOrchestrator } from './callback-multi-mention-routes.js';

export const questionAnswerSchema = z
  .object({
    messageId: z.string().min(1).max(100),
    blockId: z.string().min(1).max(100),
    version: z.literal(1),
    selectedIds: z.array(z.string().min(1).max(100)).max(20),
    text: z.string().trim().max(5000).optional(),
  })
  .strict();
const requestQuestionSchema = z
  .object({
    clientQuestionId: z.string().min(1).max(100),
    question: z.string().trim().min(1).max(1000),
    description: z.string().trim().max(3000).optional(),
    options: z
      .array(
        z
          .object({
            id: z.string().min(1).max(100),
            label: z.string().min(1).max(300),
            description: z.string().max(1000).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    allowMultiple: z.boolean().optional(),
    maxSelect: z.number().int().min(1).max(20).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.options.map((item) => item.id)).size !== value.options.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'Option ids must be unique' });
    }
    if (value.maxSelect && (!value.allowMultiple || value.maxSelect > value.options.length)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['maxSelect'], message: 'Invalid maximum selection' });
    }
  });

interface QuestionDeps {
  messageStore: IMessageStore;
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
  invocationRecordStore?: Pick<IInvocationRecordStore, 'get'>;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
  sessionChainStore?: Pick<ISessionChainStore, 'getActive'>;
}
interface AnswerDeps extends QuestionDeps {
  invocationQueue?: InvocationQueue;
  queueProcessor?: { processNext(threadId: string, userId: string): Promise<unknown> };
  socketManager?: Pick<SocketManager, 'emitToUser'>;
}
type BoundSource = {
  message: StoredMessage;
  block: RichInteractiveBlock & { question: NonNullable<RichInteractiveBlock['question']> };
};

function answerKey(question: NonNullable<RichInteractiveBlock['question']>): string {
  return `question-answer:${question.id}:${question.version}`;
}
async function resolveSource(
  deps: QuestionDeps,
  userId: string,
  messageId: string,
  blockId: string,
): Promise<BoundSource | null> {
  const message = await deps.messageStore.getById(messageId);
  if (!message || message.userId !== userId || message.deletedAt || message._tombstone || !isTimelinePublished(message))
    return null;
  const thread = await deps.threadStore?.get(message.threadId);
  if (!thread || thread.deletedAt) return null;
  if (
    thread.createdBy !== userId &&
    !(thread.createdBy === 'system' && (await deps.threadStore?.list(userId))?.some((item) => item.id === thread.id))
  )
    return null;
  const block = message.extra?.rich?.blocks.find((item) => item.id === blockId);
  if (block?.kind !== 'interactive' || !block.question || message.catId !== block.question.ownerCatId) return null;
  return { message, block: block as BoundSource['block'] };
}
function projectAnswer(answer: StoredMessage, queue?: InvocationQueue) {
  const ref = answer.extra?.questionAnswer;
  const custody = answer.queueCustody;
  const deliveryStatus =
    answer.deliveryStatus === 'canceled' || custody?.status === 'terminal'
      ? 'terminal'
      : answer.deliveryStatus === 'delivered'
        ? 'delivered'
        : custody?.status === 'processing' || queue?.hasEntryWithMessageId(answer.threadId, answer.id)
          ? 'queued'
          : 'pending';
  return {
    status: answer.deliveryStatus === 'canceled' ? 'cancelled' : 'answered',
    selectedIds: ref?.selectedIds ?? [],
    ...(ref?.text ? { text: ref.text } : {}),
    deliveryStatus,
    answerMessageId: answer.id,
  };
}
function sameAnswer(answer: StoredMessage, selectedIds: string[], text: string | undefined): boolean {
  const ref = answer.extra?.questionAnswer;
  return !!ref && JSON.stringify(ref.selectedIds) === JSON.stringify(selectedIds) && (ref.text ?? '') === (text ?? '');
}
function restoredEntry(answer: StoredMessage): QueueEntry {
  const custody = answer.queueCustody!;
  return {
    id: custody.entryId,
    threadId: answer.threadId,
    userId: answer.userId,
    ownerAuthProvenance: 'strict',
    idempotencyKey: `question-delivery:${answer.extra!.questionAnswer!.questionId}:1`,
    content: answer.content,
    messageId: answer.id,
    mergedMessageIds: [],
    source: 'user',
    targetCats: [...custody.pendingTargetCats],
    allTargetCats: [...custody.allTargetCats],
    intent: custody.intent,
    status: 'queued',
    createdAt: custody.createdAt,
    autoExecute: false,
    priority: custody.priority,
    ...(custody.strictSessionContinuation ? { strictSessionContinuation: custody.strictSessionContinuation } : {}),
  };
}
async function deliverAnswer(deps: AnswerDeps, answer: StoredMessage) {
  const projection = projectAnswer(answer, deps.invocationQueue);
  if (answer.queueCustody?.status !== 'queued' || answer.deliveryStatus === 'canceled') return projection;
  if (!deps.invocationQueue || !deps.queueProcessor) return projection;
  const current = await deps.messageStore.getById(answer.id);
  if (!current || current.deliveryStatus === 'canceled' || current.queueCustody?.status !== 'queued') {
    return current
      ? projectAnswer(current, deps.invocationQueue)
      : { ...projection, status: 'unavailable', deliveryStatus: 'terminal' };
  }
  const entry = restoredEntry(current);
  // Existing durable identity is restored; no new answer, carrier, or retry attempt is allocated.
  try {
    if (deps.invocationQueue.admitDurableUserEntry(entry) === 'full') return projection;
  } catch {
    return projection;
  }
  // The HTTP request acknowledges admission, never waits for the model to finish.
  void deps.queueProcessor.processNext(current.threadId, current.userId).catch(() => undefined);
  const latest = await deps.messageStore.getById(answer.id);
  return { ...projectAnswer(latest ?? current, deps.invocationQueue), entryId: entry.id };
}

export function registerQuestionStateRoute(app: FastifyInstance, deps: AnswerDeps): void {
  app.get<{ Params: { messageId: string; blockId: string } }>(
    '/api/messages/:messageId/questions/:blockId',
    async (request, reply) => {
      const userId = resolveStrictUserId(request);
      if (!userId) return reply.status(401).send({ error: 'Authenticated identity required' });
      const source = await resolveSource(deps, userId, request.params.messageId, request.params.blockId);
      if (!source) return reply.status(404).send({ error: 'Question not found' });
      const answer = await deps.messageStore.getByIdempotencyKey(
        userId,
        source.message.threadId,
        answerKey(source.block.question),
      );
      if (
        answer &&
        (answer.queueCustody?.status !== 'queued' ||
          answer.deliveryStatus === 'canceled' ||
          answer.deliveryStatus === 'delivered')
      )
        return projectAnswer(answer, deps.invocationQueue);
      const sourceStatus = await boundQuestionSourceStatus({ ...deps, ...source });
      if (sourceStatus !== 'open')
        return {
          status: sourceStatus,
          reason: sourceStatus === 'unavailable' ? 'continuation_target_unavailable' : 'source_cancelled',
        };
      return answer ? projectAnswer(answer, deps.invocationQueue) : { status: 'open' };
    },
  );
}

/** Early structured ingress: returns before ordinary text routing, commands, or client-selected cats. */
export async function handleQuestionAnswer(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AnswerDeps,
): Promise<void> {
  const parsed = z
    .object({
      content: z.string().max(100000).optional(),
      threadId: z.string().min(1).max(100),
      idempotencyKey: z.string().uuid(),
      questionAnswer: questionAnswerSchema,
    })
    .strict()
    .safeParse(request.body);
  if (!parsed.success) {
    reply.status(400).send({ error: 'Invalid question answer', issues: parsed.error.issues });
    return;
  }
  const userId = resolveStrictUserId(request);
  if (!userId) {
    reply.status(401).send({ error: 'Authenticated identity required' });
    return;
  }
  const input = parsed.data.questionAnswer;
  const source = await resolveSource(deps, userId, input.messageId, input.blockId);
  if (!source) {
    reply.status(404).send({ error: 'Question not found' });
    return;
  }
  if (source.message.threadId !== parsed.data.threadId || input.version !== source.block.question.version) {
    reply.status(409).send({ error: 'Question version or Thread changed' });
    return;
  }
  const selected = new Set(input.selectedIds);
  const ordered = source.block.options.filter((option) => selected.has(option.id)).map((option) => option.id);
  const text = input.text?.trim() || undefined;
  if (
    selected.size !== input.selectedIds.length ||
    ordered.length !== selected.size ||
    (source.block.interactiveType !== 'multi-select' && ordered.length > 1) ||
    (source.block.maxSelect && ordered.length > source.block.maxSelect) ||
    (!ordered.length && !text)
  ) {
    reply.status(400).send({ error: 'Invalid or empty answer selection' });
    return;
  }
  const key = answerKey(source.block.question);
  let answer = await deps.messageStore.getByIdempotencyKey(userId, source.message.threadId, key);
  if (answer && !sameAnswer(answer, ordered, text)) {
    reply.status(409).send({ error: 'Question already has a different answer' });
    return;
  }
  if (
    !answer ||
    (answer.queueCustody?.status === 'queued' &&
      answer.deliveryStatus !== 'canceled' &&
      answer.deliveryStatus !== 'delivered')
  ) {
    const state = await boundQuestionSourceStatus({ ...deps, ...source });
    if (state !== 'open') {
      reply.status(409).send({
        status: state,
        reason: 'continuation_target_unavailable',
        error: 'Question source or Session is no longer available',
      });
      return;
    }
  }
  if (!answer) {
    if (!deps.invocationQueue || !deps.queueProcessor) {
      reply.status(503).send({ error: 'Question delivery unavailable' });
      return;
    }
    const labels = source.block.options.filter((option) => selected.has(option.id)).map((option) => option.label);
    const content = [
      `用户补充回答：${source.block.title ?? '补充问题'}`,
      `问题引用：${source.message.id}/${source.block.id} v1`,
      ...(labels.length ? [`选择：${labels.join('；')}`] : []),
      ...(text ? [`补充：${text}`] : []),
      '请作为原任务负责人审查答案后继续；是否再派发子任务由你判断。该回答不授权重复已完成操作。',
    ].join('\n');
    const entry: QueueEntry = {
      id: `question-answer:${source.block.question.id}:1`,
      threadId: source.message.threadId,
      userId,
      ownerAuthProvenance: 'strict',
      idempotencyKey: `question-delivery:${source.block.question.id}:1`,
      content,
      source: 'user',
      targetCats: [source.block.question.ownerCatId],
      allTargetCats: [source.block.question.ownerCatId],
      intent: 'execute',
      status: 'queued',
      createdAt: Date.now(),
      messageId: null,
      mergedMessageIds: [],
      autoExecute: false,
      priority: 'normal',
      strictSessionContinuation: source.message.extra!.questionSourceSession,
    };
    answer = await deps.messageStore.append({
      userId,
      catId: null,
      threadId: source.message.threadId,
      content,
      mentions: [createCatId(source.block.question.ownerCatId)],
      visibility: 'whisper',
      whisperTo: [createCatId(source.block.question.ownerCatId)],
      replyTo: source.message.id,
      timestamp: Date.now(),
      idempotencyKey: key,
      deliveryStatus: 'queued',
      queueCustody: createInitialQueuedMessageCustody(entry),
      extra: {
        questionAnswer: {
          questionId: source.block.question.id,
          version: 1,
          messageId: source.message.id,
          blockId: source.block.id,
          selectedIds: ordered,
          ...(text ? { text } : {}),
        },
      },
    });
    if (!sameAnswer(answer, ordered, text)) {
      reply.status(409).send({ error: 'Question already has a different answer' });
      return;
    }
  }
  const result = await deliverAnswer(deps, answer);
  if (deps.socketManager) {
    // Owner-only publication; private Session coordinates never cross the wire.
    deps.socketManager.emitToUser(userId, 'messages_queued', {
      threadId: answer.threadId,
      messageIds: [answer.id],
      messages: [
        {
          id: answer.id,
          content: answer.content,
          catId: null,
          timestamp: answer.timestamp,
          replyTo: answer.replyTo,
          extra: {
            questionAnswer: answer.extra?.questionAnswer,
            ...(answer.queueCustody ? { queueReceipt: projectQueueReceipt(answer.queueCustody) } : {}),
          },
        },
      ],
    });
    if (deps.invocationQueue)
      await emitQueueUpdated(
        deps.socketManager,
        userId,
        answer.threadId,
        deps.invocationQueue.list(answer.threadId, userId),
        deps.messageStore,
        'question_answer',
      );
  }
  reply
    .status(result.deliveryStatus === 'delivered' || result.deliveryStatus === 'terminal' ? 200 : 202)
    .send({ ...result, userMessageId: answer.id });
}

export function registerRequestUserInputRoute(
  app: FastifyInstance,
  deps: QuestionDeps & {
    registry: Pick<InvocationRegistry, 'isLatest'>;
    turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
    socketManager: Pick<SocketManager, 'emitAgentMessageToUser'>;
  },
): void {
  app.post('/api/callbacks/request-user-input', async (request, reply) => {
    const actor = requireCallbackAuth(request, reply);
    if (!actor) return;
    const parsed = requestQuestionSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid question', issues: parsed.error.issues });
    if (!(await deps.registry.isLatest(actor.invocationId)))
      return reply.status(409).send({ error: 'Stale invocation' });
    const parentId = actor.parentInvocationId ?? actor.invocationId;
    const [child, parent, trigger] = await Promise.all([
      deps.turnExecutionStore?.get(actor.invocationId),
      deps.invocationRecordStore?.get(parentId),
      actor.originTriggerMessageId ? deps.messageStore.getById(actor.originTriggerMessageId) : null,
    ]);
    if (
      !child ||
      child.status !== 'running' ||
      child.executionKind === 'sub_agent' ||
      child.causal?.subAgentOf ||
      child.catId !== actor.catId ||
      child.userId !== actor.userId ||
      child.threadId !== actor.threadId ||
      child.parentInvocationId !== parentId ||
      !parent ||
      parent.userId !== actor.userId ||
      parent.threadId !== actor.threadId ||
      !parent.targetCats.includes(actor.catId) ||
      parent.actionLeaseCarrier?.kind !== 'none' ||
      (parent.status !== 'running' && parent.status !== 'queued') ||
      !trigger ||
      trigger.deletedAt ||
      trigger._tombstone ||
      trigger.userId !== actor.userId ||
      trigger.threadId !== actor.threadId ||
      parent.userMessageId !== trigger.id ||
      getMultiMentionOrchestrator().isActiveTarget(actor.threadId, actor.catId)
    ) {
      return reply
        .status(409)
        .send({ error: 'Task leader proof unavailable; return missing information to your upstream caller' });
    }
    const direct =
      trigger.catId === null && !trigger.source && !trigger.sourceParseFailure && trigger.origin !== 'briefing';
    const result =
      trigger.source?.connector === 'multi-mention-result' && trigger.source.meta?.callbackTo === actor.catId;
    if (!direct && !result) return reply.status(409).send({ error: 'Worker must return missing information upstream' });
    if (result) {
      const originalId = trigger.source?.meta?.sourceParentInvocationId;
      const original = typeof originalId === 'string' ? await deps.invocationRecordStore?.get(originalId) : null;
      if (
        !original ||
        original.userId !== actor.userId ||
        original.threadId !== actor.threadId ||
        !original.targetCats.includes(actor.catId) ||
        original.status === 'canceled' ||
        original.status === 'failed'
      ) {
        return reply.status(409).send({ error: 'Result owner proof unavailable' });
      }
    }
    const thread = await deps.threadStore?.get(actor.threadId);
    if (!thread || thread.deletedAt) return reply.status(410).send({ error: 'Thread unavailable' });
    const binding = child.sessionBindings?.at(-1);
    const active = await deps.sessionChainStore?.getActive(actor.catId, actor.threadId, actor.userId);
    if (
      !binding?.executionFingerprint ||
      !active ||
      active.status !== 'active' ||
      active.id !== binding.managedSessionId ||
      active.cliSessionId !== binding.runtimeSessionId
    ) {
      return reply.status(409).send({ error: 'Source Session binding unavailable', reason: 'source_binding_unknown' });
    }
    const questionSourceSession = {
      sourceInvocationId: actor.invocationId,
      sourceParentInvocationId: parentId,
      catId: actor.catId,
      managedSessionId: binding.managedSessionId,
      runtimeSessionId: binding.runtimeSessionId,
      executionFingerprint: binding.executionFingerprint,
    };
    const input = parsed.data;
    const id = createHash('sha256')
      .update(JSON.stringify([actor.userId, actor.threadId, actor.invocationId, input.clientQuestionId]))
      .digest('hex');
    const block: RichInteractiveBlock = {
      id: `question-${id}`,
      kind: 'interactive',
      v: 1,
      interactiveType: input.allowMultiple ? 'multi-select' : 'select',
      title: input.question,
      ...(input.description ? { description: input.description } : {}),
      options: input.options,
      ...(input.maxSelect ? { maxSelect: input.maxSelect } : {}),
      question: {
        id,
        version: 1,
        ownerCatId: actor.catId,
        sourceInvocationId: actor.invocationId,
        sourceParentInvocationId: parentId,
      },
    };
    const message = await deps.messageStore.append({
      userId: actor.userId,
      catId: actor.catId,
      threadId: actor.threadId,
      content: input.question,
      mentions: [],
      origin: 'callback',
      timestamp: Date.now(),
      idempotencyKey: `question:${id}`,
      ...(trigger.visibility === 'whisper' ? { visibility: 'whisper' as const, whisperTo: [actor.catId] } : {}),
      extra: {
        isExplicitPost: true,
        stream: { invocationId: parentId, turnInvocationId: actor.invocationId },
        questionSourceSession,
        rich: { v: 1, blocks: [block] },
      },
    });
    if (JSON.stringify(message.extra?.rich?.blocks[0]) !== JSON.stringify(block))
      return reply.status(409).send({ error: 'Question id already has different content' });
    deps.socketManager.emitAgentMessageToUser(
      actor.userId,
      {
        type: 'text',
        catId: actor.catId,
        content: message.content,
        messageId: message.id,
        origin: 'callback',
        extra: { isExplicitPost: true },
        ...stampVisibleTurn(parentId, actor.invocationId),
        timestamp: message.timestamp,
      },
      actor.threadId,
    );
    deps.socketManager.emitAgentMessageToUser(
      actor.userId,
      {
        type: 'system_info',
        catId: actor.catId,
        messageId: message.id,
        content: JSON.stringify({ type: 'rich_block', block }),
        ...stampVisibleTurn(parentId, actor.invocationId),
        timestamp: message.timestamp,
      },
      actor.threadId,
    );
    return { status: 'open', messageId: message.id, blockId: block.id, question: block.question };
  });
}
