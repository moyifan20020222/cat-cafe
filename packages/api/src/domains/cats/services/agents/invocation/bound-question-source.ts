import type { RichInteractiveBlock } from '@cat-cafe/shared';
import type { IInvocationRecordStore } from '../../stores/ports/InvocationRecordStore.js';
import type { IMessageStore, StoredMessage } from '../../stores/ports/MessageStore.js';
import type { ISessionChainStore } from '../../stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../../stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../../stores/ports/TurnExecutionStore.js';
import { assertStrictSessionContinuation } from './strict-session-continuation.js';

/** Re-check the original owner immediately before admission and provider launch. */
export async function boundQuestionSourceStatus(input: {
  message: StoredMessage;
  block: RichInteractiveBlock;
  messageStore: Pick<IMessageStore, 'getById'>;
  invocationRecordStore?: Pick<IInvocationRecordStore, 'get'>;
  threadStore?: Pick<IThreadStore, 'get'>;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
  sessionChainStore?: Pick<ISessionChainStore, 'getActive'>;
}): Promise<'open' | 'cancelled' | 'unavailable'> {
  const binding = input.block.question;
  if (!binding || input.message.deletedAt || input.message._tombstone || input.message.deliveryStatus === 'canceled') {
    return 'unavailable';
  }
  const thread = await input.threadStore?.get(input.message.threadId);
  if (!thread || thread.deletedAt) return 'unavailable';
  const source = await input.invocationRecordStore?.get(binding.sourceParentInvocationId);
  if (
    !source ||
    source.userId !== input.message.userId ||
    source.threadId !== input.message.threadId ||
    !source.targetCats.includes(binding.ownerCatId as never)
  )
    return 'unavailable';
  if (source.status === 'canceled' || source.status === 'failed') return 'cancelled';
  if (source.actionLeaseCarrier?.kind !== 'none') return 'unavailable';
  const child = await input.turnExecutionStore?.get(binding.sourceInvocationId);
  if (!child || child.parentInvocationId !== binding.sourceParentInvocationId) return 'unavailable';
  const expected = input.message.extra?.questionSourceSession;
  if (
    !expected ||
    expected.sourceInvocationId !== binding.sourceInvocationId ||
    expected.catId !== binding.ownerCatId ||
    expected.sourceParentInvocationId !== binding.sourceParentInvocationId
  )
    return 'unavailable';
  try {
    await assertStrictSessionContinuation({
      expected,
      userId: input.message.userId,
      threadId: input.message.threadId,
      catId: input.message.catId!,
      turnExecutionStore: input.turnExecutionStore,
      sessionChainStore: input.sessionChainStore,
      invocationRecordStore: input.invocationRecordStore,
      allowRunningSource: true,
    });
  } catch {
    return 'unavailable';
  }
  return 'open';
}

export async function assertBoundQuestionAnswerSource(input: {
  answer: StoredMessage;
  messageStore: Pick<IMessageStore, 'getById'>;
  invocationRecordStore?: Pick<IInvocationRecordStore, 'get'>;
  threadStore?: Pick<IThreadStore, 'get'>;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
  sessionChainStore?: Pick<ISessionChainStore, 'getActive'>;
}): Promise<void> {
  const ref = input.answer.extra?.questionAnswer;
  if (!ref) return;
  const source = await input.messageStore.getById(ref.messageId);
  const block = source?.extra?.rich?.blocks.find((item) => item.id === ref.blockId);
  if (
    !source ||
    source.userId !== input.answer.userId ||
    source.threadId !== input.answer.threadId ||
    block?.kind !== 'interactive' ||
    block.question?.id !== ref.questionId ||
    block.question.version !== ref.version ||
    input.answer.whisperTo?.length !== 1 ||
    input.answer.whisperTo[0] !== block.question.ownerCatId ||
    !input.answer.queueCustody?.strictSessionContinuation ||
    JSON.stringify(input.answer.queueCustody.strictSessionContinuation) !==
      JSON.stringify(source.extra?.questionSourceSession)
  ) {
    throw new Error('question_source_unavailable');
  }
  const parent = await input.invocationRecordStore?.get(block.question.sourceParentInvocationId);
  if (
    !parent ||
    parent.status === 'canceled' ||
    parent.status === 'failed' ||
    parent.actionLeaseCarrier?.kind !== 'none' ||
    parent.threadId !== input.answer.threadId ||
    parent.userId !== input.answer.userId ||
    !parent.targetCats.includes(input.answer.whisperTo[0])
  ) {
    throw new Error('question_source_unavailable');
  }
  if ((await boundQuestionSourceStatus({ ...input, message: source, block })) !== 'open') {
    throw new Error('question_source_unavailable');
  }
}
