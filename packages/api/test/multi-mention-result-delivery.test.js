// @invariant Multi-mention research results return once through the existing queue without preempting the owner or escaping action custody.
// @tier smoke
// @covers packages/api/src/routes/callback-multi-mention-routes.ts
// @covers packages/api/src/routes/multi-mention-result-delivery.ts
// @covers packages/api/src/domains/ball-custody/turn-custody-wake-provenance.ts
// @covers packages/api/src/domains/ball-custody/turn-custody-projection-types.ts
// @mutation packages/api/dist/routes/multi-mention-result-delivery.js :: if (started) :: if (false)
import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Fastify from 'fastify';
import { TurnCustodyProjectionService } from '../dist/domains/ball-custody/TurnCustodyProjectionService.js';
import {
  resolveQueueTurnCustodyWake,
  turnCustodyWakeSourceCategory,
} from '../dist/domains/ball-custody/turn-custody-wake-provenance.js';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import {
  getMultiMentionOrchestrator,
  registerMultiMentionRoutes,
  resetMultiMentionOrchestrator,
} from '../dist/routes/callback-multi-mention-routes.js';

async function flush() {
  for (let index = 0; index < 5; index++) await nextTurn();
}

async function fixture(t, options = {}) {
  resetMultiMentionOrchestrator();
  const messages = [];
  const events = [];
  const hooks = new Map();
  const queue = new InvocationQueue();
  if (options.queueRejectsResults) {
    const enqueue = queue.enqueue.bind(queue);
    t.mock.method(queue, 'enqueue', (input) =>
      input.targetCats.includes('opus') ? { outcome: 'full' } : enqueue(input),
    );
  }
  const executeCalls = [];
  let releasePump;
  const deferredPump = new Promise((resolve) => {
    releasePump = resolve;
  });
  const trackerStarts = [];
  let deleted = false;
  let scheduledTimeout;
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 180_000) {
      scheduledTimeout = callback;
      return { unref() {} };
    }
    return originalTimeout(callback, delay, ...args);
  });
  const record = {
    invocationId: 'source-child',
    parentInvocationId: 'source-parent',
    callbackToken: 'fixture-secret',
    userId: 'owner-user',
    ownerAuthProvenance: 'strict',
    threadId: 'research-thread',
    catId: 'opus',
  };
  const sourceRecord = {
    id: 'source-parent',
    status: options.sourceStatus ?? 'running',
    userId: record.userId,
    threadId: record.threadId,
    targetCats: ['opus'],
    actionLeaseCarrier: options.sourceAction
      ? { kind: 'action_successor', leaseId: 'source-lease', generation: 3 }
      : { kind: 'none' },
  };
  const app = Fastify({ logger: false });
  registerCallbackAuthHook(app, {
    async verify(invocationId, token) {
      return invocationId === record.invocationId && token === record.callbackToken
        ? { ok: true, record }
        : { ok: false, reason: 'invalid_token' };
    },
  });
  registerMultiMentionRoutes(app, {
    messageStore: {
      append(input) {
        const message = { ...input, id: `summary-${messages.length}` };
        messages.push(message);
        return message;
      },
      getById: (id) => messages.find((message) => message.id === id) ?? null,
    },
    socketManager: {
      broadcastAgentMessage() {},
      broadcastToRoom(room, event, data) {
        events.push({ room, event, data });
      },
    },
    ...(!options.noThreadStore
      ? {
          threadStore: {
            get: async () =>
              options.missingThread
                ? null
                : deleted
                  ? { id: record.threadId, deletedAt: 100 }
                  : { id: record.threadId },
          },
        }
      : {}),
    invocationRecordStore: {
      get: async (id) => (!options.missingSource && id === sourceRecord.id ? sourceRecord : null),
      create: async () => ({ outcome: 'created', invocationId: 'legacy-child' }),
      update: async () => null,
    },
    invocationTracker: {
      start(...args) {
        trackerStarts.push(args);
        return new AbortController();
      },
      complete() {},
      completeSlot() {},
      trackExternalSlot() {
        return true;
      },
    },
    router: {
      async *routeExecution(_user, _content, _thread, _messageId, cats) {
        yield { type: 'text', catId: cats[0], content: 'legacy evidence', timestamp: Date.now() };
        yield { type: 'done', catId: cats[0], isFinal: true, timestamp: Date.now() };
      },
    },
    ...(!options.legacy
      ? {
          invocationQueue: queue,
          queueProcessor: {
            registerEntryCompleteHook(id, hook) {
              hooks.set(id, hook);
            },
            unregisterEntryCompleteHook(id) {
              hooks.delete(id);
            },
            async tryAutoExecute(threadId) {
              executeCalls.push(threadId);
              if (options.deferResultPump && executeCalls.length > 1) await deferredPump;
            },
          },
        }
      : {}),
    ...(options.action
      ? {
          actionSuccessorAdmissionService: {
            async admit() {
              return {
                admit: true,
                outcome: 'claimed',
                lease: { leaseId: 'action-lease', generation: 1 },
                fence: { leaseId: 'action-lease', generation: 1, dispatchId: 'multi-mention:action-request' },
              };
            },
            async markUnavailable() {},
            async markReturnedDelivered() {},
          },
        }
      : {}),
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    resetMultiMentionOrchestrator();
  });
  const request = {
    targets: ['codex', 'gemini'],
    question: 'Search two independent sources, then return the evidence.',
    callbackTo: 'opus',
    idempotencyKey: options.action ? 'action-request' : 'research-request',
    timeoutMinutes: 3,
    ...(options.action
      ? {
          action: {
            subjectRef: 'pr:owner/repo#2868',
            actionFamily: 'review',
            successorSlot: 'reviewer',
            mode: 'parallel',
            parallelIntent: 'independent review',
            terminalPredicate: { kind: 'review_delivered', headSha: '1'.repeat(40) },
          },
        }
      : {}),
  };
  async function send() {
    const response = await app.inject({
      method: 'POST',
      url: '/api/callbacks/multi-mention',
      headers: { 'x-invocation-id': record.invocationId, 'x-callback-token': record.callbackToken },
      payload: request,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  const result = await send();
  async function status() {
    const response = await app.inject({
      method: 'GET',
      url: `/api/callbacks/multi-mention-status?requestId=${result.requestId}`,
      headers: { 'x-invocation-id': record.invocationId, 'x-callback-token': record.callbackToken },
    });
    assert.equal(response.statusCode, 200);
    return response.json();
  }
  const targetEntries = queue.list(record.threadId, record.userId);
  function complete(index, status = 'succeeded', text = `source evidence ${index}`) {
    const entry = targetEntries[index];
    hooks.get(entry.id)?.(entry.id, status, text);
  }
  return {
    result,
    messages,
    events,
    hooks,
    queue,
    trackerStarts,
    executeCalls,
    targetEntries,
    record,
    send,
    status,
    complete,
    releasePump,
    timeout: () => scheduledTimeout(),
    deleteThread: () => {
      deleted = true;
    },
    callbacks: () => queue.list(record.threadId, record.userId).filter((entry) => entry.targetCats.includes('opus')),
  };
}

test('all-done returns one result with exact trigger and original owner provenance', async (t) => {
  const f = await fixture(t);
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.messages.length, 1);
  assert.equal(f.callbacks().length, 1, 'callbackTo must receive one queued result');
  const [callback] = f.callbacks();
  assert.equal(callback.messageId, f.messages[0].id);
  assert.equal(callback.threadId, f.record.threadId);
  assert.equal(callback.userId, f.record.userId);
  assert.equal(callback.ownerAuthProvenance, 'strict');
  assert.equal(callback.a2aParentInvocationId, f.record.invocationId);
  assert.equal(callback.idempotencyKey, `multi-mention-result:${f.result.requestId}`);
  assert.equal(callback.source, 'agent');
  assert.equal(callback.sourceCategory, 'a2a');
  assert.equal(callback.continuationKey, `multi-mention-result:${f.result.requestId}`);
  assert.equal(callback.autoExecute, true);
  assert.equal(callback.actionSuccessorFence, undefined);
  assert.equal(f.hooks.has(callback.id), false, 'result callback is not an original target');
  assert.equal(f.trackerStarts.length, 0);
});

test('the real result wake resolves to evidence continuation and can naturally stop', async (t) => {
  const f = await fixture(t);
  f.complete(0);
  f.complete(1);
  await flush();
  const [callback] = f.callbacks();
  const messageStore = { getById: async (id) => f.messages.find((message) => message.id === id) ?? null };
  const wake = await resolveQueueTurnCustodyWake(callback, messageStore);
  assert.deepEqual(wake, { kind: 'non_obligation', source: 'multi_mention_result' });
  assert.equal(turnCustodyWakeSourceCategory(wake), 'a2a');
  const projection = new TurnCustodyProjectionService({});
  const opened = await projection.open(wake);
  assert.equal(opened.state, 'covered_empty');
  assert.equal((await projection.close(opened)).shouldBlock, false);
});

test('real QueueProcessor hydration preserves result instructions under reborn session policy', async (t) => {
  const f = await fixture(t);
  f.complete(0);
  f.complete(1);
  await flush();
  const [callback] = f.callbacks();
  const [summary] = f.messages;
  assert.equal(callback.content, summary.content);
  const routed = [];
  const noop = () => {};
  const processor = new QueueProcessor({
    queue: f.queue,
    invocationTracker: new InvocationTracker(),
    invocationRecordStore: {
      create: async () => ({ outcome: 'created', invocationId: 'callback-parent' }),
      update: async () => {},
    },
    router: {
      async *routeExecution(...args) {
        routed.push(args);
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
      ackCollectedCursors: async () => {},
    },
    socketManager: { broadcastAgentMessage: noop, broadcastToRoom: noop, emitToUser: noop },
    messageStore: {
      getById: async (id) => f.messages.find((message) => message.id === id) ?? null,
      getByThreadAfter: async () => f.messages,
      getByIdempotencyKey: async () => null,
      markDelivered: async () => ({ ...summary, deliveryTransitioned: false }),
    },
    threadStore: {
      get: async () => ({ id: f.record.threadId, sessionPolicy: 'reborn' }),
      setPendingContinuation: async () => {},
      consumePendingContinuation: async () => null,
    },
    log: { info: noop, warn: noop, error: noop },
  });
  assert.equal(f.queue.markProcessingById(f.record.threadId, callback.id), true);
  const executed = await processor.executeEntry(callback);
  assert.equal(executed.status, 'succeeded');
  assert.equal(routed.length, 1);
  assert.match(routed[0][1], /请接回本次研究任务/);
  assert.match(routed[0][1], /不要重复派发本次请求/);
  assert.match(routed[0][6].persistedPromptMessages[0].content, /研究证据回流/);
  assert.deepEqual(routed[0][6].turnCustodyWakeForCat('opus'), {
    kind: 'non_obligation',
    source: 'multi_mention_result',
  });
});

test('result continuation requires exact stored carrier identity and cannot exempt an action fence', async (t) => {
  const f = await fixture(t);
  f.complete(0);
  f.complete(1);
  await flush();
  const [callback] = f.callbacks();
  const [summary] = f.messages;
  const projection = new TurnCustodyProjectionService({});
  const invalidCases = [
    { entry: { ...callback, threadId: 'another-thread' }, message: summary },
    { entry: { ...callback, userId: 'another-user' }, message: summary },
    { entry: { ...callback, targetCats: ['gemini'] }, message: summary },
    { entry: { ...callback, continuationKey: 'multi-mention-result:other-request' }, message: summary },
    { entry: { ...callback, a2aParentInvocationId: 'unrelated-child' }, message: summary },
    { entry: { ...callback, source: 'connector' }, message: summary },
    { entry: callback, message: { ...summary, id: 'different-message' } },
    {
      entry: callback,
      message: { ...summary, source: { connector: 'ordinary-connector', meta: summary.source.meta } },
    },
    {
      entry: callback,
      message: {
        ...summary,
        source: { ...summary.source, meta: { ...summary.source.meta, requestId: 'other-request' } },
      },
    },
    {
      entry: callback,
      message: {
        ...summary,
        source: { ...summary.source, meta: { ...summary.source.meta, callbackDelivery: 'display_only_action' } },
      },
    },
    { entry: { ...callback, continuationKey: undefined }, message: summary },
    { entry: callback, message: null },
  ];
  for (const invalid of invalidCases) {
    const wake = await resolveQueueTurnCustodyWake(invalid.entry, { getById: async () => invalid.message });
    assert.equal(wake.kind, 'legacy', JSON.stringify(invalid));
    assert.equal((await projection.close(await projection.open(wake))).shouldBlock, true);
  }
  const actionWake = await resolveQueueTurnCustodyWake(
    { ...callback, actionSuccessorFence: { leaseId: 'unresolved-action', generation: 9 } },
    { getById: async () => summary },
  );
  assert.equal(actionWake.kind, 'action_successor');
  assert.equal((await projection.close(await projection.open(actionWake))).shouldBlock, true);
});

test('cancellation after result admission keeps its queued status while the pump is pending', async (t) => {
  const f = await fixture(t, { deferResultPump: true });
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.callbacks().length, 1);
  assert.equal((await f.status()).callbackDelivery, 'queued');
  f.complete(0, 'canceled_by_user', '');
  assert.equal((await f.status()).callbackDelivery, 'queued');
  f.releasePump();
  await flush();
  assert.equal((await f.status()).callbackDelivery, 'queued');
  assert.equal(f.callbacks().length, 1);
});

test('partial timeout returns received evidence and missing-target labels exactly once', async (t) => {
  const f = await fixture(t);
  f.complete(0, 'succeeded', 'verified article evidence');
  f.timeout();
  await flush();
  assert.equal(getMultiMentionOrchestrator().getStatus(f.result.requestId), 'timeout');
  assert.equal(f.messages.length, 1, 'timeout must publish partial results');
  assert.match(f.messages[0].content, /verified article evidence/);
  assert.match(f.messages[0].content, /超时/);
  assert.equal(f.callbacks().length, 1);
  f.complete(1, 'succeeded', 'too late');
  f.timeout();
  await f.send();
  await flush();
  assert.equal(f.messages.length, 1);
  assert.equal(f.callbacks().length, 1);
});

test('duplicate completions and a done-timeout race cannot duplicate summary or wake', async (t) => {
  const f = await fixture(t);
  f.complete(0);
  f.complete(1);
  f.complete(1);
  f.timeout();
  await f.send();
  await flush();
  assert.equal(f.messages.length, 1);
  assert.equal(f.callbacks().length, 1);
});

test('a busy owner keeps earlier work and receives a separate queued result without start()', async (t) => {
  const f = await fixture(t);
  const existing = f.queue.enqueue({
    threadId: f.record.threadId,
    userId: f.record.userId,
    ownerAuthProvenance: 'strict',
    source: 'agent',
    targetCats: ['opus'],
    intent: 'execute',
    content: 'unrelated active owner work',
    autoExecute: true,
    idempotencyKey: 'owner-existing',
  }).entry;
  f.queue.markProcessingById(f.record.threadId, existing.id);
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.callbacks().length, 2);
  assert.equal(f.callbacks().find((entry) => entry.id === existing.id).content, 'unrelated active owner work');
  assert.equal(f.callbacks().find((entry) => entry.id === existing.id).status, 'processing');
  assert.equal(f.trackerStarts.length, 0);
});

test('user cancellation suppresses a later timeout wake', async (t) => {
  const f = await fixture(t);
  f.complete(0, 'canceled_by_user', '');
  f.timeout();
  await flush();
  assert.equal(f.callbacks().length, 0);
});

test('deleted threads cannot be revived by a completed result or timeout', async (t) => {
  const f = await fixture(t);
  f.deleteThread();
  f.complete(0);
  f.complete(1);
  f.timeout();
  await flush();
  assert.equal(f.messages.length, 0);
  assert.equal(f.callbacks().length, 0);
});

test('action-scoped result never escapes its fence through an ordinary callback', async (t) => {
  const f = await fixture(t, { action: true });
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.messages.length, 1);
  assert.equal(f.callbacks().length, 0);
  assert.match(f.messages[0].content, /action.*自动续跑已抑制/);
});

test('an action-bound source cannot omit action to obtain an unfenced result wake', async (t) => {
  const f = await fixture(t, { sourceAction: true });
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.callbacks().length, 0);
  assert.match(f.messages[0].content, /action.*自动续跑已抑制/);
});

test('missing source record fails closed and exposes its delivery limitation', async (t) => {
  const f = await fixture(t, { missingSource: true });
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.callbacks().length, 0);
  assert.equal(f.messages[0].source.meta.callbackDelivery, 'display_only_unverified_source');
});

test('legacy transport displays once without preempting the callback owner', async (t) => {
  const f = await fixture(t, { legacy: true });
  await flush();
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.trackerStarts.map((args) => args[1]).sort(), ['codex', 'gemini']);
  assert.match(f.messages[0].content, /queue.*自动续跑已抑制/);
});

test('a canceled or failed original request cannot be resumed by late results', async (t) => {
  for (const sourceStatus of ['canceled', 'failed']) {
    await t.test(sourceStatus, async (subtest) => {
      const f = await fixture(subtest, { sourceStatus });
      f.complete(0);
      f.complete(1);
      await flush();
      assert.equal(f.callbacks().length, 0);
      assert.equal((await f.status()).callbackDelivery, 'display_only_source_terminal');
    });
  }
});

test('a succeeded original request may receive its asynchronous research result', async (t) => {
  const f = await fixture(t, { sourceStatus: 'succeeded' });
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.callbacks().length, 1);
});

test('missing threads and unavailable thread verification never produce a wake', async (t) => {
  for (const options of [{ missingThread: true }, { noThreadStore: true }]) {
    await t.test(JSON.stringify(options), async (subtest) => {
      const f = await fixture(subtest, options);
      f.complete(0);
      f.complete(1);
      await flush();
      assert.equal(f.callbacks().length, 0);
      assert.equal(
        (await f.status()).callbackDelivery,
        options.missingThread ? 'thread_unavailable' : 'display_only_unverified_thread',
      );
    });
  }
});

test('queue rejection retains the summary and reports failure rather than claiming a wake', async (t) => {
  const f = await fixture(t, { queueRejectsResults: true });
  f.complete(0);
  f.complete(1);
  await flush();
  assert.equal(f.messages.length, 1);
  assert.equal(f.callbacks().length, 0);
  assert.equal((await f.status()).callbackDelivery, 'failed');
  assert.notEqual(f.messages[0].source.meta.callbackDelivery, 'queued');
});
