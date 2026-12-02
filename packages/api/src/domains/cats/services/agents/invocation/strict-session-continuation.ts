import type { CatId, StrictSessionContinuationRef } from '@cat-cafe/shared';
import type { IInvocationRecordStore } from '../../stores/ports/InvocationRecordStore.js';
import type { ISessionChainStore } from '../../stores/ports/SessionChainStore.js';
import type { ITurnExecutionStore } from '../../stores/ports/TurnExecutionStore.js';

/** Reject before launch; this helper never selects/restores a historical session. */
export async function assertStrictSessionContinuation(input: {
  expected: StrictSessionContinuationRef;
  userId: string;
  threadId: string;
  catId: CatId;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
  sessionChainStore?: Pick<ISessionChainStore, 'getActive'>;
  invocationRecordStore?: Pick<IInvocationRecordStore, 'get'>;
  runtimeSessionId?: string;
  executionFingerprint?: string;
  /** Admission may save an answer while its question turn is finishing; execution never sets this. */
  allowRunningSource?: boolean;
}): Promise<void> {
  const { expected } = input;
  if (!input.turnExecutionStore || !input.sessionChainStore)
    throw new Error('continuation_unavailable:binding_store_unavailable');
  const source = await input.turnExecutionStore.get(expected.sourceInvocationId);
  if (
    !source ||
    source.userId !== input.userId ||
    source.threadId !== input.threadId ||
    source.catId !== input.catId ||
    expected.catId !== input.catId
  )
    throw new Error('continuation_unavailable:source_scope_mismatch');
  if (expected.sourceParentInvocationId) {
    const parent = await input.invocationRecordStore?.get(expected.sourceParentInvocationId);
    if (
      source.parentInvocationId !== expected.sourceParentInvocationId ||
      !parent ||
      parent.userId !== input.userId ||
      parent.threadId !== input.threadId ||
      !parent.targetCats.includes(input.catId) ||
      parent.status === 'canceled' ||
      parent.status === 'failed' ||
      parent.actionLeaseCarrier?.kind !== 'none'
    ) {
      throw new Error('continuation_unavailable:question_source_unavailable');
    }
  }
  if (
    (!input.allowRunningSource && source.status === 'running') ||
    source.status === 'canceled' ||
    source.status === 'interrupted'
  ) {
    throw new Error('continuation_unavailable:source_not_continuable');
  }
  if (
    source.status !== 'succeeded' &&
    source.status !== 'failed' &&
    !(input.allowRunningSource && source.status === 'running')
  ) {
    throw new Error('continuation_unavailable:source_not_terminal');
  }
  const binding = source.sessionBindings?.at(-1);
  if (
    !binding?.executionFingerprint ||
    binding.managedSessionId !== expected.managedSessionId ||
    binding.runtimeSessionId !== expected.runtimeSessionId ||
    binding.executionFingerprint !== expected.executionFingerprint
  ) {
    throw new Error('continuation_unavailable:source_binding_unverified');
  }
  const active = await input.sessionChainStore.getActive(input.catId, input.threadId, input.userId);
  if (
    !active ||
    active.status !== 'active' ||
    active.id !== expected.managedSessionId ||
    active.cliSessionId !== expected.runtimeSessionId
  )
    throw new Error('continuation_target_changed');
  if (input.runtimeSessionId !== undefined && input.runtimeSessionId !== expected.runtimeSessionId) {
    throw new Error('continuation_target_changed');
  }
  if (input.executionFingerprint !== undefined && input.executionFingerprint !== expected.executionFingerprint) {
    throw new Error('continuation_unavailable:execution_environment_changed');
  }
}
