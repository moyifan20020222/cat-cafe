// @invariant Strict Session continuation accepts only an authorized terminal worker execution whose managed/runtime Session remains active.
// @covers packages/api/src/domains/cats/services/agents/invocation/strict-session-continuation.ts
// @covers packages/api/src/routes/callback-multi-mention-routes.ts
// @covers packages/api/src/domains/cats/services/agents/invocation/QueuedMessageCustodyCoordinator.ts
// @mutation packages/api/dist/domains/cats/services/agents/invocation/strict-session-continuation.js :: active.id !== expected.managedSessionId :: active.id === expected.managedSessionId
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { createInitialQueuedMessageCustody } from '../dist/domains/cats/services/agents/invocation/QueuedMessageCustodyCoordinator.js';
import { assertStrictSessionContinuation } from '../dist/domains/cats/services/agents/invocation/strict-session-continuation.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  assertQueueCustodyTransition,
  cloneQueuedMessageCustody,
} from '../dist/domains/cats/services/stores/ports/queued-message-custody.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import {
  getMultiMentionOrchestrator,
  registerMultiMentionRoutes,
  resetMultiMentionOrchestrator,
  resolveStrictContinuation,
} from '../dist/routes/callback-multi-mention-routes.js';

async function routeScenario(options = {}) {
  const state = await makeScenario();
  const queue = new InvocationQueue();
  const messageStore = new MessageStore();
  state.turnExecutionStore.createRunning({
    invocationId: 'current-caller',
    parentInvocationId: 'current-parent',
    userId: 'owner-1',
    threadId: 'thread-1',
    catId: 'opus',
    executionKind: 'ordinary',
    startedAt: 200,
  });
  const hooks = new Map();
  let pumps = 0;
  const app = Fastify();
  registerCallbackAuthHook(app, {
    verify: async () => ({
      ok: true,
      record: {
        invocationId: 'current-caller',
        parentInvocationId: 'current-parent',
        catId: 'opus',
        threadId: 'thread-1',
        userId: 'owner-1',
        ownerAuthProvenance: 'strict',
      },
    }),
  });
  const deps = {
    ...state.deps,
    messageStore,
    invocationQueue: queue,
    socketManager: { broadcastToRoom() {}, broadcastAgentMessage() {} },
    router: {
      async *routeExecution() {
        throw new Error('Legacy fallback must never execute');
      },
    },
    queueProcessor: {
      registerEntryCompleteHook(id, hook) {
        hooks.set(id, hook);
      },
      async tryAutoExecute() {
        pumps += 1;
      },
    },
    ...options,
  };
  registerMultiMentionRoutes(app, deps);
  await app.ready();
  const post = (patch = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/multi-mention',
      headers: { 'x-invocation-id': 'current-caller', 'x-callback-token': 'new-token' },
      payload: {
        targets: ['codex'],
        callbackTo: 'opus',
        question: 'Here is the missing input',
        idempotencyKey: 'new-attempt',
        continueFrom: { requestId: state.request.id, invocationId: 'worker-turn-1' },
        ...patch,
      },
    });
  return { ...state, app, deps, queue, messageStore, hooks, post, pumps: () => pumps };
}

const fingerprint = 'a'.repeat(64);
const binding = {
  v: 1,
  managedSessionId: 'managed-session-1',
  runtimeSessionId: 'runtime-session-1',
  observedAt: 110,
  executionFingerprint: fingerprint,
};

async function makeScenario() {
  resetMultiMentionOrchestrator();
  const orchestrator = getMultiMentionOrchestrator();
  const request = orchestrator.create({
    threadId: 'thread-1',
    ownerUserId: 'owner-1',
    initiator: 'opus',
    callbackTo: 'opus',
    targets: ['codex'],
    question: 'Find evidence',
    timeoutMinutes: 8,
  });
  orchestrator.start(request.id);
  const executionRef = { invocationId: 'worker-turn-1', parentInvocationId: 'worker-queue-1', sessionBindings: [] };

  const turnExecutionStore = new InMemoryTurnExecutionStore();
  const sessionChainStore = new SessionChainStore();
  const session = sessionChainStore.create({
    threadId: 'thread-1',
    userId: 'owner-1',
    catId: 'codex',
    cliSessionId: binding.runtimeSessionId,
  });
  const actualBinding = { ...binding, managedSessionId: session.id };
  executionRef.sessionBindings = [actualBinding];
  orchestrator.recordResponse(request.id, 'codex', 'Partial result with source links.', {
    status: 'received',
    executions: [executionRef],
  });
  turnExecutionStore.createRunning({
    invocationId: executionRef.invocationId,
    parentInvocationId: executionRef.parentInvocationId,
    threadId: 'thread-1',
    userId: 'owner-1',
    catId: 'codex',
    executionKind: 'ordinary',
    startedAt: 100,
  });
  await turnExecutionStore.recordSessionBinding(executionRef.invocationId, {
    userId: 'owner-1',
    threadId: 'thread-1',
    catId: 'codex',
    binding: actualBinding,
  });
  turnExecutionStore.transitionTerminal(executionRef.invocationId, { status: 'succeeded', endedAt: 130 });

  const deps = {
    turnExecutionStore,
    sessionChainStore,
    invocationRecordStore: {
      get: (id) =>
        id === 'worker-queue-1'
          ? {
              id,
              userId: 'owner-1',
              threadId: 'thread-1',
              targetCats: ['codex'],
              status: 'succeeded',
            }
          : null,
    },
  };
  return { request, executionRef, turnExecutionStore, sessionChainStore, session, actualBinding, deps };
}

test('continuation resolves a response execution only for its original owner, thread, caller, and target', async () => {
  const state = await makeScenario();
  const resolved = await resolveStrictContinuation({
    requestId: state.request.id,
    invocationId: state.executionRef.invocationId,
    expectedThreadId: 'thread-1',
    expectedUserId: 'owner-1',
    callbackCatId: 'opus',
    targetCatId: 'codex',
    deps: state.deps,
  });
  assert.equal(resolved.status, 'ok');
  assert.deepEqual(resolved.reference, {
    sourceInvocationId: 'worker-turn-1',
    catId: 'codex',
    managedSessionId: state.session.id,
    runtimeSessionId: 'runtime-session-1',
    executionFingerprint: fingerprint,
  });
  assert.match(resolved.context, /Partial result with source links/);

  const wrongCaller = await resolveStrictContinuation({
    requestId: state.request.id,
    invocationId: state.executionRef.invocationId,
    expectedThreadId: 'thread-1',
    expectedUserId: 'owner-1',
    callbackCatId: 'codex',
    targetCatId: 'codex',
    deps: state.deps,
  });
  assert.deepEqual(wrongCaller, { status: 'rejected', reason: 'source_request_scope_or_status_mismatch' });
  const wrongUser = await resolveStrictContinuation({
    requestId: state.request.id,
    invocationId: state.executionRef.invocationId,
    expectedThreadId: 'thread-1',
    expectedUserId: 'other-user',
    callbackCatId: 'opus',
    targetCatId: 'codex',
    deps: state.deps,
  });
  assert.deepEqual(wrongUser, { status: 'rejected', reason: 'source_request_scope_or_status_mismatch' });
});

test('dispatch preflight rejects a sealed or replaced logical Session and never selects the new active node', async () => {
  const state = await makeScenario();
  const expected = {
    sourceInvocationId: state.executionRef.invocationId,
    catId: 'codex',
    managedSessionId: state.session.id,
    runtimeSessionId: binding.runtimeSessionId,
    executionFingerprint: fingerprint,
  };
  await assertStrictSessionContinuation({
    expected,
    userId: 'owner-1',
    threadId: 'thread-1',
    catId: 'codex',
    turnExecutionStore: state.turnExecutionStore,
    sessionChainStore: state.sessionChainStore,
  });

  state.sessionChainStore.create({
    threadId: 'thread-1',
    userId: 'owner-1',
    catId: 'codex',
    cliSessionId: 'different-runtime',
  });
  await assert.rejects(
    assertStrictSessionContinuation({
      expected,
      userId: 'owner-1',
      threadId: 'thread-1',
      catId: 'codex',
      turnExecutionStore: state.turnExecutionStore,
      sessionChainStore: state.sessionChainStore,
    }),
    /continuation_target_changed/,
  );
});

test('strict continuation route enqueues a new durable source-bound carrier and deduplicates replay', async (t) => {
  const state = await routeScenario();
  t.after(() => {
    resetMultiMentionOrchestrator();
    return state.app.close();
  });
  const response = await state.post();
  assert.equal(response.statusCode, 200, response.body);
  const requestId = response.json().requestId;
  const queued = state.queue.list('thread-1', 'owner-1');
  assert.equal(queued.length, 1);
  const entry = queued[0];
  assert.equal(entry.strictSessionContinuation.sourceInvocationId, 'worker-turn-1');
  assert.equal(entry.a2aParentInvocationId, 'current-caller');
  assert.equal(entry.sourceCategory, 'a2a');
  assert.match(entry.content, /Find evidence/);
  assert.match(entry.content, /Partial result with source links/);
  assert.match(entry.content, /Here is the missing input/);
  const persisted = state.messageStore.getById(entry.messageId);
  assert.deepEqual(persisted.queueCustody.strictSessionContinuation, entry.strictSessionContinuation);
  assert.equal(persisted.queueCustody.a2aParentInvocationId, 'current-caller');
  assert.equal(state.hooks.has(entry.id), true);
  const replay = await state.post();
  assert.equal(replay.json().requestId, requestId);
  assert.equal(state.queue.list('thread-1', 'owner-1').length, 1);
});

test('strict route refuses changed target, multiple targets, missing key, action and arbitrary resume fields before queue admission', async (t) => {
  const state = await routeScenario();
  t.after(() => {
    resetMultiMentionOrchestrator();
    return state.app.close();
  });
  for (const patch of [
    { targets: ['codex', 'gemini'] },
    { idempotencyKey: undefined },
    { continueFrom: { requestId: state.request.id, invocationId: 'worker-turn-1', sessionId: 'injected' } },
    { action: {} },
  ]) {
    const response = await state.post(patch);
    assert.equal(response.statusCode, 400, response.body);
  }
  state.sessionChainStore.create({
    userId: 'owner-1',
    threadId: 'thread-1',
    catId: 'codex',
    cliSessionId: 'new-runtime',
  });
  const changed = await state.post();
  assert.equal(changed.statusCode, 409, changed.body);
  assert.equal(changed.json().reason, 'continuation_target_changed');
  assert.equal(state.queue.list('thread-1', 'owner-1').length, 0);
  assert.equal(state.pumps(), 0);
});

test('queue depth failure returns a failed continuation immediately rather than waiting for timeout', async (t) => {
  const state = await routeScenario();
  t.after(() => {
    resetMultiMentionOrchestrator();
    return state.app.close();
  });
  for (let index = 0; index < 10; index++)
    state.queue.enqueue({
      userId: 'owner-1',
      threadId: 'thread-1',
      ownerAuthProvenance: 'strict',
      content: 'existing',
      source: 'agent',
      targetCats: ['gemini'],
      intent: 'execute',
      autoExecute: true,
    });
  const response = await state.post();
  assert.equal(response.statusCode, 200, response.body);
  const result = getMultiMentionOrchestrator().getResult(response.json().requestId);
  assert.equal(result.request.status, 'done');
  assert.equal(result.responses[0].status, 'failed');
  assert.equal(result.responses[0].continuation.reason, 'queue_depth_limit');
  assert.equal(state.pumps(), 0);
});

test('a custody write failure cancels the persisted message and produces an immediate refusal', async (t) => {
  const state = await routeScenario();
  t.after(() => {
    resetMultiMentionOrchestrator();
    return state.app.close();
  });
  state.messageStore.initializeQueueCustody = () => {
    throw new Error('custody unavailable');
  };
  const response = await state.post();
  assert.equal(response.statusCode, 200, response.body);
  const result = getMultiMentionOrchestrator().getResult(response.json().requestId);
  assert.equal(result.responses[0].status, 'failed');
  assert.equal(result.responses[0].continuation.reason, 'queue_custody_failed');
  assert.equal(state.queue.list('thread-1', 'owner-1').length, 0);
  const carrier = state.messageStore.getByIdempotencyKey(
    'owner-1',
    'thread-1',
    'multi-mention:' + result.request.id + ':codex:message',
  );
  assert.ok(carrier);
  assert.equal(carrier.deliveryStatus, 'canceled');
});

test('source parent cancellation and changed response binding refuse historical continuation', async () => {
  const state = await makeScenario();
  const originalGet = state.deps.invocationRecordStore.get;
  state.deps.invocationRecordStore.get = (id) => ({ ...originalGet(id), status: 'canceled' });
  const input = {
    requestId: state.request.id,
    invocationId: 'worker-turn-1',
    expectedThreadId: 'thread-1',
    expectedUserId: 'owner-1',
    callbackCatId: 'opus',
    targetCatId: 'codex',
    deps: state.deps,
  };
  assert.equal((await resolveStrictContinuation(input)).reason, 'execution_parent_unverified');
  state.deps.invocationRecordStore.get = originalGet;
  const stored = getMultiMentionOrchestrator().getResult(state.request.id).responses[0];
  stored.executions[0].sessionBindings[0].runtimeSessionId = 'wrong-runtime';
  assert.equal((await resolveStrictContinuation(input)).reason, 'response_binding_mismatch');
});

test('strict continuation metadata survives queue custody cloning and cannot be rewritten', () => {
  const entry = {
    id: 'queue-entry-1',
    threadId: 'thread-1',
    userId: 'owner-1',
    ownerAuthProvenance: 'strict',
    content: 'continue',
    messageId: 'message-1',
    mergedMessageIds: [],
    source: 'agent',
    targetCats: ['codex'],
    allTargetCats: ['codex'],
    intent: 'execute',
    status: 'queued',
    createdAt: 100,
    autoExecute: true,
    callerCatId: 'opus',
    a2aParentInvocationId: 'caller-invocation',
    priority: 'normal',
    sourceCategory: 'a2a',
    strictSessionContinuation: {
      sourceInvocationId: 'worker-turn-1',
      catId: 'codex',
      managedSessionId: 'managed-session-1',
      runtimeSessionId: 'runtime-session-1',
      executionFingerprint: fingerprint,
    },
  };
  const custody = createInitialQueuedMessageCustody(entry);
  const cloned = cloneQueuedMessageCustody(custody);
  assert.deepEqual(cloned.strictSessionContinuation, entry.strictSessionContinuation);
  cloned.strictSessionContinuation.managedSessionId = 'tampered';
  assert.equal(custody.strictSessionContinuation.managedSessionId, 'managed-session-1');
  assert.throws(
    () =>
      assertQueueCustodyTransition(custody, {
        expectedRevision: custody.revision,
        next: {
          ...custody,
          strictSessionContinuation: { ...custody.strictSessionContinuation, managedSessionId: 'tampered' },
          revision: custody.revision + 1,
          updatedAt: custody.updatedAt + 1,
        },
      }),
    /metadata are immutable/,
  );
});

test('strict continuation Queue entries are isolated from normal A2A content coalescing', () => {
  const queue = new InvocationQueue();
  const continuation = {
    sourceInvocationId: 'worker-turn-1',
    catId: 'codex',
    managedSessionId: 'managed-session-1',
    runtimeSessionId: 'runtime-session-1',
    executionFingerprint: fingerprint,
  };
  const entry = queue.enqueue({
    threadId: 'thread-1',
    userId: 'owner-1',
    ownerAuthProvenance: 'strict',
    content: 'bound task',
    messageId: 'message-1',
    source: 'agent',
    sourceCategory: 'a2a',
    targetCats: ['codex'],
    intent: 'execute',
    autoExecute: true,
    callerCatId: 'opus',
    a2aParentInvocationId: 'caller-invocation',
    strictSessionContinuation: continuation,
  }).entry;
  assert.ok(entry);
  assert.equal(queue.findInFlightAgentEntry('thread-1', 'codex', 'opus', 'caller-invocation', 'strict'), null);
  assert.equal(
    queue.coalesceContentIntoQueuedAgent(
      'thread-1',
      'owner-1',
      entry.id,
      'unrelated task',
      'message-2',
      'opus',
      'caller-invocation',
      'strict',
    ),
    false,
  );
  assert.equal(queue.getEntrySnapshot('thread-1', 'owner-1', entry.id).content, 'bound task');
});
