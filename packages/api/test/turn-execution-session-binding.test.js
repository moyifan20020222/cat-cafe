// @invariant Worker Session provenance preserves actual binding history, old Redis records, and failed partial output without granting resume authority.
// @covers packages/api/src/domains/cats/services/stores/ports/TurnExecutionStore.ts
// @covers packages/api/src/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.ts
// @covers packages/api/src/domains/cats/services/stores/redis/turn-execution-redis-codec.ts
// @covers packages/api/src/domains/cats/services/agents/routing/MultiMentionOrchestrator.ts
// @mutation packages/api/dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js :: if (record.userId !== input.userId || record.threadId !== input.threadId || record.catId !== input.catId) { :: if (false) {
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MultiMentionOrchestrator } from '../dist/domains/cats/services/agents/routing/MultiMentionOrchestrator.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { serializeTurnExecutionIdentity } from '../dist/domains/cats/services/stores/ports/TurnExecutionStore.js';
import { hydrateTurnExecution } from '../dist/domains/cats/services/stores/redis/turn-execution-redis-codec.js';

const identity = {
  invocationId: 'worker-1',
  parentInvocationId: 'request-1',
  userId: 'owner',
  threadId: 'thread-1',
  catId: 'codex',
  executionKind: 'ordinary',
  startedAt: 100,
};
const binding = { v: 1, managedSessionId: 'logical-1', runtimeSessionId: 'runtime-1', observedAt: 110 };
const scope = { userId: identity.userId, threadId: identity.threadId, catId: identity.catId };

test('actual Session bindings are append-only, scoped, cloned and independent of create identity', async () => {
  const store = new InMemoryTurnExecutionStore();
  store.createRunning(identity);
  const initialIdentity = serializeTurnExecutionIdentity(identity);
  assert.equal((await store.recordSessionBinding(identity.invocationId, { ...scope, binding })).outcome, 'appended');
  assert.equal(
    (await store.recordSessionBinding(identity.invocationId, { ...scope, binding: { ...binding, observedAt: 120 } }))
      .outcome,
    'replayed',
  );
  assert.equal(
    (await store.recordSessionBinding(identity.invocationId, { ...scope, userId: 'stranger', binding })).outcome,
    'scope_mismatch',
  );
  const second = { ...binding, managedSessionId: 'logical-2', runtimeSessionId: 'runtime-2', observedAt: 130 };
  await store.recordSessionBinding(identity.invocationId, { ...scope, binding: second });
  const record = store.get(identity.invocationId);
  assert.deepEqual(record.sessionBindings, [binding, second]);
  assert.equal(serializeTurnExecutionIdentity(record), initialIdentity);
  record.sessionBindings[0].managedSessionId = 'tampered';
  assert.equal(store.get(identity.invocationId).sessionBindings[0].managedSessionId, 'logical-1');
  store.transitionTerminal(identity.invocationId, { status: 'succeeded', endedAt: 150 });
  assert.equal(
    (
      await store.recordSessionBinding(identity.invocationId, {
        ...scope,
        binding: { ...second, runtimeSessionId: 'late', observedAt: 160 },
      })
    ).outcome,
    'already_terminal',
  );
  assert.equal((await store.recordSessionBinding('missing', { ...scope, binding })).outcome, 'not_found');
});

test('Redis hydration accepts old records and validates binding history without changing immutable identity', () => {
  const raw = {
    ...identity,
    startedAt: '100',
    status: 'running',
    immutableIdentity: serializeTurnExecutionIdentity(identity),
    causal: '{}',
  };
  assert.equal(hydrateTurnExecution(raw).sessionBindings, undefined);
  const withBindings = hydrateTurnExecution({ ...raw, sessionBindings: JSON.stringify([binding]) });
  assert.deepEqual(withBindings.sessionBindings, [binding]);
  assert.equal(
    hydrateTurnExecution({ ...raw, sessionBindings: JSON.stringify([{ ...binding, observedAt: -1 }]) }),
    null,
  );
  assert.equal(hydrateTurnExecution({ ...raw, sessionBindings: JSON.stringify([binding, binding]) }), null);
});

test('multi-mention retains failed partial output and detached worker provenance without inferring continuity', () => {
  const orch = new MultiMentionOrchestrator();
  const request = orch.create({
    threadId: 'thread-1',
    initiator: 'opus',
    callbackTo: 'opus',
    targets: ['codex'],
    question: 'Research',
    timeoutMinutes: 8,
  });
  orch.start(request.id);
  const execution = {
    invocationId: identity.invocationId,
    parentInvocationId: identity.parentInvocationId,
    sessionBindings: [binding],
  };
  orch.recordResponse(request.id, 'codex', 'Partial finding; lookup failed.', {
    status: 'failed',
    executions: [execution],
  });
  execution.sessionBindings[0].managedSessionId = 'changed-after-return';
  const response = orch.getResult(request.id).responses[0];
  assert.equal(response.status, 'failed');
  assert.equal(response.content, 'Partial finding; lookup failed.');
  assert.equal(response.executions[0].sessionBindings[0].managedSessionId, 'logical-1');
  assert.equal(response.continuation, undefined);
});
