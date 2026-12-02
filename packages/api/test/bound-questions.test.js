// @invariant Bound questions accept one owner-scoped answer and preserve delivery custody across retries and restarts.
// @covers packages/api/src/routes/bound-questions.ts
// @covers packages/api/src/domains/cats/services/agents/invocation/bound-question-source.ts
// @mutation packages/api/dist/routes/bound-questions.js :: if (answer && !sameAnswer(answer, ordered, text)) :: if (false && answer && !sameAnswer(answer, ordered, text))
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, mock, test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { assertBoundQuestionAnswerSource } from '../dist/domains/cats/services/agents/invocation/bound-question-source.js';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { assertStrictSessionContinuation } from '../dist/domains/cats/services/agents/invocation/strict-session-continuation.js';
import { extractRichFromText } from '../dist/domains/cats/services/agents/routing/rich-block-extract.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { InvocationRecordStore } from '../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import {
  handleQuestionAnswer,
  registerQuestionStateRoute,
  registerRequestUserInputRoute,
} from '../dist/routes/bound-questions.js';
import {
  getMultiMentionOrchestrator,
  resetMultiMentionOrchestrator,
} from '../dist/routes/callback-multi-mention-routes.js';
import { projectPublicQueueEntry } from '../dist/utils/queue-enrichment.js';

const apps = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  resetMultiMentionOrchestrator();
});
async function fixture(options = {}) {
  resetMultiMentionOrchestrator();
  const messageStore = options.messageStore ?? new MessageStore();
  const threadStore = options.threadStore ?? new ThreadStore();
  const thread =
    options.thread ?? (options.shared ? threadStore.get('default') : threadStore.create('owner', 'Question fixture'));
  const invocationRecordStore = options.invocationRecordStore ?? new InvocationRecordStore();
  const trigger = messageStore.append({
    userId: 'owner',
    catId: null,
    threadId: thread.id,
    content: 'Investigate the issue',
    mentions: ['codex'],
    timestamp: Date.now(),
    ...(options.whisper ? { visibility: 'whisper', whisperTo: ['codex'] } : {}),
  });
  const parentId = (
    await invocationRecordStore.create({
      userId: 'owner',
      threadId: thread.id,
      targetCats: ['codex'],
      idempotencyKey: randomUUID(),
      intent: 'execute',
      actionLeaseCarrier: { kind: 'none' },
    })
  ).invocationId;
  invocationRecordStore.update(parentId, { status: 'running', userMessageId: trigger.id });
  const actor = {
    invocationId: 'child-1',
    parentInvocationId: parentId,
    catId: 'codex',
    threadId: thread.id,
    userId: 'owner',
    ownerAuthProvenance: 'strict',
    originTriggerMessageId: trigger.id,
  };
  const turnExecutionStore = new InMemoryTurnExecutionStore();
  turnExecutionStore.createRunning({
    invocationId: actor.invocationId,
    parentInvocationId: parentId,
    catId: actor.catId,
    userId: actor.userId,
    threadId: thread.id,
    executionKind: 'ordinary',
    startedAt: Date.now(),
  });
  const sessionChainStore = new SessionChainStore();
  const session = sessionChainStore.create({
    userId: actor.userId,
    threadId: thread.id,
    catId: actor.catId,
    cliSessionId: 'question-runtime-1',
  });
  turnExecutionStore.recordSessionBinding(actor.invocationId, {
    userId: actor.userId,
    threadId: thread.id,
    catId: actor.catId,
    binding: {
      v: 1,
      managedSessionId: session.id,
      runtimeSessionId: session.cliSessionId,
      executionFingerprint: 'a'.repeat(64),
      observedAt: Date.now(),
    },
  });
  const queue = new InvocationQueue();
  let pumps = 0;
  const publications = [];
  const deps = {
    messageStore,
    threadStore,
    invocationRecordStore,
    turnExecutionStore,
    sessionChainStore,
    invocationQueue: queue,
    queueProcessor: {
      async processNext() {
        pumps++;
        if (options.failPump) throw new Error('pump unavailable');
      },
    },
    registry: {
      async isLatest() {
        return true;
      },
    },
    socketManager: {
      broadcastAgentMessage() {
        publications.push({ owner: null });
      },
      emitAgentMessageToUser(owner, message, threadId) {
        publications.push({ owner, message, threadId });
      },
      emitToUser() {},
    },
  };
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('callbackAuth', undefined);
  app.addHook('preHandler', async (request) => {
    request.callbackAuth = actor;
  });
  registerQuestionStateRoute(app, deps);
  registerRequestUserInputRoute(app, deps);
  app.post('/api/messages', (request, reply) => handleQuestionAnswer(request, reply, deps));
  const postQuestion = (patch = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/request-user-input',
      payload: {
        clientQuestionId: 'q-1',
        question: 'Which environment?',
        options: [
          { id: 'local', label: 'Local' },
          { id: 'ci', label: 'CI' },
        ],
        ...patch,
      },
    });
  const created = await postQuestion();
  assert.equal(created.statusCode, 200, created.body);
  const ref = created.json();
  const answer = (patch = {}, headers = { 'x-cat-cafe-user': 'owner' }) =>
    app.inject({
      method: 'POST',
      url: '/api/messages',
      headers,
      payload: {
        content: '',
        threadId: thread.id,
        idempotencyKey: randomUUID(),
        questionAnswer: {
          messageId: ref.messageId,
          blockId: ref.blockId,
          version: 1,
          selectedIds: ['local'],
          ...patch,
        },
      },
    });
  const read = (headers = { 'x-cat-cafe-user': 'owner' }) =>
    app.inject({ url: `/api/messages/${ref.messageId}/questions/${ref.blockId}`, headers });
  return {
    app,
    deps,
    actor,
    parentId,
    trigger,
    thread,
    ref,
    session,
    answer,
    read,
    queue,
    postQuestion,
    publications,
    pumps: () => pumps,
  };
}

test('persists a source-bound question and deduplicates identical callback retries', async () => {
  const f = await fixture();
  const again = await f.postQuestion();
  assert.equal(again.json().messageId, f.ref.messageId);
  const source = f.deps.messageStore.getById(f.ref.messageId);
  assert.equal(source.extra.rich.blocks[0].question.sourceInvocationId, f.actor.invocationId);
  assert.equal((await f.read()).json().status, 'open');
  assert.equal((await f.postQuestion({ question: 'Changed content' })).statusCode, 409);
  assert.equal((await f.postQuestion({ clientQuestionId: 'q-2' })).statusCode, 200);
});

test('question publication is owner-scoped and excludes private runtime coordinates', async () => {
  for (const whisper of [false, true]) {
    const f = await fixture({ shared: true, whisper });
    assert.equal(f.publications.length, 2);
    assert.ok(f.publications.every((event) => event.owner === 'owner' && event.threadId === f.thread.id));
    assert.ok(f.publications.every((event) => !JSON.stringify(event).includes('question-runtime-1')));
    assert.equal((await f.read({ 'x-cat-cafe-user': 'other' })).statusCode, 404);
    assert.equal(f.deps.messageStore.getById(f.ref.messageId).visibility, whisper ? 'whisper' : undefined);
  }
});
test('rejects delegated worker and temporary subagent asking directly', async () => {
  const f = await fixture();
  const request = getMultiMentionOrchestrator().create({
    threadId: f.thread.id,
    ownerUserId: 'owner',
    initiator: 'opus',
    callbackTo: 'opus',
    targets: ['codex'],
    question: 'Research',
    timeoutMinutes: 8,
  });
  getMultiMentionOrchestrator().start(request.id);
  assert.equal((await f.postQuestion({ clientQuestionId: 'worker-q' })).statusCode, 409);
  resetMultiMentionOrchestrator();
  f.actor.invocationId = 'sub-agent';
  f.deps.turnExecutionStore.createRunning({
    invocationId: 'sub-agent',
    parentInvocationId: f.parentId,
    threadId: f.thread.id,
    userId: 'owner',
    catId: 'codex',
    executionKind: 'sub_agent',
    startedAt: Date.now(),
    causal: { subAgentOf: 'upstream' },
  });
  assert.equal((await f.postQuestion({ clientQuestionId: 'sub-q' })).statusCode, 409);
});
test('answer and state require the authenticated owner and exact Thread', async () => {
  const f = await fixture();
  assert.equal((await f.answer({}, {})).statusCode, 401);
  assert.equal((await f.answer({}, { 'x-cat-cafe-user': 'other' })).statusCode, 404);
  assert.equal((await f.read({ 'x-cat-cafe-user': 'other' })).statusCode, 404);
  assert.equal((await f.answer({}, { 'x-cat-cafe-user': 'owner', origin: 'http://browser' })).statusCode, 401);
});
test('routes canonical answers only to the asking owner and validates selections/version', async () => {
  const f = await fixture();
  assert.equal((await f.answer({ selectedIds: ['unknown'] })).statusCode, 400);
  assert.equal((await f.answer({ selectedIds: ['local', 'ci'] })).statusCode, 400);
  assert.equal((await f.answer({ version: 2 })).statusCode, 400);
  const response = await f.answer({ text: '@opus /game this is answer data' });
  assert.equal(response.statusCode, 202, response.body);
  const message = f.deps.messageStore.getById(response.json().answerMessageId);
  assert.deepEqual(message.mentions, ['codex']);
  assert.deepEqual(message.whisperTo, ['codex']);
  assert.equal(message.replyTo, f.ref.messageId);
  assert.equal(f.queue.list(f.thread.id, 'owner').length, 1);
  assert.deepEqual(f.queue.list(f.thread.id, 'owner')[0].targetCats, ['codex']);
});
test('concurrent different answers have one canonical winner and exact matching queue body', async () => {
  const f = await fixture();
  const results = await Promise.all([f.answer({ selectedIds: ['local'] }), f.answer({ selectedIds: ['ci'] })]);
  assert.deepEqual(results.map((item) => item.statusCode).sort(), [202, 409]);
  const state = (await f.read()).json();
  const answer = f.deps.messageStore.getById(state.answerMessageId);
  assert.equal(f.queue.list(f.thread.id, 'owner').length, 1);
  assert.equal(f.queue.list(f.thread.id, 'owner')[0].content, answer.content);
});
test('same answer replay after client response loss reuses message and queue identity', async () => {
  const f = await fixture();
  const first = await f.answer();
  const later = Date.now() + 10 * 60 * 1000;
  mock.method(Date, 'now', () => later);
  const second = await f.answer();
  mock.restoreAll();
  assert.equal(first.json().answerMessageId, second.json().answerMessageId);
  assert.equal(first.json().entryId, second.json().entryId);
  assert.equal(f.queue.list(f.thread.id, 'owner').length, 1);
});

test('the task owner can ask again after a verified multi-mention result wake', async () => {
  const f = await fixture();
  const wake = f.deps.messageStore.append({
    userId: 'owner',
    catId: null,
    threadId: f.thread.id,
    content: 'Worker returned an information gap',
    mentions: ['codex'],
    timestamp: Date.now(),
    source: {
      connector: 'multi-mention-result',
      label: 'Worker result',
      meta: {
        callbackTo: 'codex',
        sourceParentInvocationId: f.parentId,
      },
    },
  });
  const nextParent = (
    await f.deps.invocationRecordStore.create({
      userId: 'owner',
      threadId: f.thread.id,
      targetCats: ['codex'],
      idempotencyKey: randomUUID(),
      intent: 'execute',
      actionLeaseCarrier: { kind: 'none' },
    })
  ).invocationId;
  f.deps.invocationRecordStore.update(nextParent, { status: 'running', userMessageId: wake.id });
  Object.assign(f.actor, {
    invocationId: 'result-owner-child',
    parentInvocationId: nextParent,
    originTriggerMessageId: wake.id,
  });
  f.deps.turnExecutionStore.createRunning({ ...f.actor, executionKind: 'ordinary', startedAt: Date.now() });
  f.deps.turnExecutionStore.recordSessionBinding(f.actor.invocationId, {
    userId: 'owner',
    catId: 'codex',
    threadId: f.thread.id,
    binding: {
      v: 1,
      managedSessionId: f.session.id,
      runtimeSessionId: f.session.cliSessionId,
      executionFingerprint: 'a'.repeat(64),
      observedAt: Date.now(),
    },
  });
  const response = await f.postQuestion({ clientQuestionId: 'after-worker-result' });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().question.sourceParentInvocationId, nextParent);
  f.deps.invocationRecordStore.update(f.parentId, { status: 'canceled' });
  assert.equal((await f.postQuestion({ clientQuestionId: 'stale-wake' })).statusCode, 409);
});
test('queue capacity failure saves a recoverable answer and retry preserves its identity', async () => {
  const f = await fixture();
  for (let i = 0; i < 5; i++)
    f.queue.enqueue({
      threadId: f.thread.id,
      userId: 'owner',
      ownerAuthProvenance: 'strict',
      content: `queued ${i}`,
      source: 'user',
      targetCats: ['codex'],
      intent: 'execute',
    });
  const saved = await f.answer();
  assert.equal(saved.statusCode, 202);
  assert.equal(saved.json().deliveryStatus, 'pending');
  assert.equal(f.pumps(), 0);
  f.deps.invocationQueue = new InvocationQueue();
  const retried = await f.answer();
  assert.equal(retried.json().answerMessageId, saved.json().answerMessageId);
  assert.equal(retried.json().deliveryStatus, 'queued');
});
test('live admission failure preserves the atomic answer/custody and can resume after restart', async () => {
  const f = await fixture();
  const original = f.queue.admitDurableUserEntry;
  f.queue.admitDurableUserEntry = () => {
    throw new Error('admission failed');
  };
  const saved = await f.answer();
  assert.equal(saved.json().deliveryStatus, 'pending');
  const message = f.deps.messageStore.getById(saved.json().answerMessageId);
  assert.equal(message.queueCustody.status, 'queued');
  f.queue.admitDurableUserEntry = original;
  f.deps.invocationQueue = new InvocationQueue();
  const retry = await f.answer();
  assert.equal(retry.json().answerMessageId, message.id);
  assert.equal(f.deps.invocationQueue.list(f.thread.id, 'owner')[0].id, message.queueCustody.entryId);
});
test('processing, delivered, terminal and canceled answers never create a new carrier on long replay', async () => {
  for (const status of ['processing', 'terminal', 'canceled']) {
    const f = await fixture();
    const first = await f.answer();
    const message = f.deps.messageStore.getById(first.json().answerMessageId);
    if (status === 'canceled') f.deps.messageStore.markCanceled(message.id);
    else
      f.deps.messageStore.transitionQueueCustody(message.id, {
        expectedRevision: message.queueCustody.revision,
        ...(status === 'terminal' ? { deliveredAt: Date.now() } : {}),
        next: {
          ...message.queueCustody,
          revision: message.queueCustody.revision + 1,
          status,
          ...(status === 'terminal' ? { pendingTargetCats: [], handledByCatIds: ['codex'] } : {}),
          updatedAt: Date.now(),
        },
      });
    f.deps.invocationQueue = new InvocationQueue();
    const retry = await f.answer();
    assert.ok([200, 202].includes(retry.statusCode), retry.body);
    assert.equal(retry.json().answerMessageId, message.id);
    assert.equal(f.deps.invocationQueue.list(f.thread.id, 'owner').length, 0);
    assert.equal((await f.answer({ selectedIds: ['ci'] })).statusCode, 409);
  }
});
test('source cancellation or deletion prevents new answers and provider entry', async () => {
  const f = await fixture();
  const saved = await f.answer();
  f.deps.invocationRecordStore.update(f.parentId, { status: 'canceled' });
  assert.equal((await f.read()).json().status, 'cancelled');
  assert.equal((await f.answer()).statusCode, 409);
  const answer = f.deps.messageStore.getById(saved.json().answerMessageId);
  await assert.rejects(assertBoundQuestionAnswerSource({ ...f.deps, answer }), /question_source_unavailable/);
});
test('generic text rich blocks cannot forge server question bindings', async () => {
  const f = await fixture();
  const message = f.deps.messageStore.getById(f.ref.messageId);
  const forged = JSON.stringify({ v: 1, blocks: message.extra.rich.blocks });
  assert.deepEqual(extractRichFromText(`\`\`\`cc_rich\n${forged}\n\`\`\``).blocks, []);
});

test('free text answer keeps strict Session custody and never batches with ordinary work', async () => {
  const f = await fixture();
  const result = await f.answer({ selectedIds: [], text: 'Use the staging environment' });
  assert.equal(result.statusCode, 202, result.body);
  const answer = f.deps.messageStore.getById(result.json().answerMessageId);
  const expected = answer.queueCustody.strictSessionContinuation;
  assert.equal(expected.sourceParentInvocationId, f.parentId);
  assert.equal(expected.managedSessionId, f.session.id);
  f.queue.enqueue({
    threadId: f.thread.id,
    userId: 'owner',
    ownerAuthProvenance: 'strict',
    source: 'user',
    targetCats: ['codex'],
    content: 'Unrelated follow-up',
    intent: 'execute',
  });
  assert.equal(f.queue.collectUserBatch(f.thread.id, 'owner').length, 1);
  assert.equal(
    f.queue.reserveExactUserBatch(
      f.thread.id,
      'owner',
      f.queue.list(f.thread.id, 'owner').map((entry) => entry.id),
    ).outcome,
    'rejected',
  );
  assert.equal(projectPublicQueueEntry(f.queue.list(f.thread.id, 'owner')[0]).strictSessionContinuation, undefined);
  await assert.rejects(
    assertStrictSessionContinuation({ ...f.deps, expected, userId: 'owner', threadId: f.thread.id, catId: 'codex' }),
    /source_not_continuable/,
  );
  f.deps.turnExecutionStore.transitionTerminal(f.actor.invocationId, { status: 'succeeded', endedAt: Date.now() });
  await assertStrictSessionContinuation({
    ...f.deps,
    expected,
    userId: 'owner',
    threadId: f.thread.id,
    catId: 'codex',
  });
  f.deps.invocationRecordStore.update(f.parentId, { status: 'canceled' });
  await assert.rejects(
    assertStrictSessionContinuation({ ...f.deps, expected, userId: 'owner', threadId: f.thread.id, catId: 'codex' }),
    /question_source_unavailable/,
  );
});

test('Session replacement rejects pending answers but preserves accepted answer history', async () => {
  const f = await fixture();
  const result = await f.answer();
  const answer = f.deps.messageStore.getById(result.json().answerMessageId);
  f.deps.sessionChainStore.update(f.session.id, { cliSessionId: 'replacement-runtime' });
  assert.equal((await f.answer()).statusCode, 409);
  assert.equal((await f.read()).json().status, 'unavailable');
  await assert.rejects(assertBoundQuestionAnswerSource({ ...f.deps, answer }), /question_source_unavailable/);
  f.deps.messageStore.transitionQueueCustody(answer.id, {
    expectedRevision: answer.queueCustody.revision,
    next: { ...answer.queueCustody, revision: 2, status: 'processing', updatedAt: Date.now() },
  });
  f.deps.invocationQueue = new InvocationQueue();
  assert.equal((await f.read()).json().status, 'answered');
  const replay = await f.answer();
  assert.equal(replay.json().answerMessageId, answer.id);
  assert.equal(f.deps.invocationQueue.list(f.thread.id, 'owner').length, 0);
});

test('missing continuation stores fail closed before new admission and launch', async () => {
  const f = await fixture();
  const result = await f.answer();
  const answer = f.deps.messageStore.getById(result.json().answerMessageId);
  f.deps.sessionChainStore = undefined;
  assert.equal((await f.answer()).statusCode, 409);
  await assert.rejects(assertBoundQuestionAnswerSource({ ...f.deps, answer }), /question_source_unavailable/);
});

test('answer HTTP acknowledgement does not wait for provider completion', async () => {
  const f = await fixture();
  f.deps.queueProcessor.processNext = () => new Promise(() => {});
  const response = await f.answer();
  assert.equal(response.statusCode, 202);
  assert.equal(response.json().deliveryStatus, 'queued');
});

test('actual QueueProcessor rejects a changed question source before calling the router', async () => {
  for (const change of ['cancel', 'session', 'missing']) {
    const f = await fixture();
    const result = await f.answer();
    if (change === 'cancel') f.deps.invocationRecordStore.update(f.parentId, { status: 'canceled' });
    if (change === 'session') f.deps.sessionChainStore.update(f.session.id, { cliSessionId: 'replacement' });
    if (change === 'missing') f.deps.sessionChainStore = undefined;
    let routerCalls = 0;
    const processor = new QueueProcessor({
      ...f.deps,
      queue: f.queue,
      invocationTracker: {
        complete() {},
        completeAll() {},
        has() {
          return false;
        },
      },
      router: {
        async *routeExecution() {
          routerCalls++;
          yield { type: 'done', catId: 'codex', timestamp: Date.now() };
        },
      },
      log: { info() {}, warn() {}, error() {} },
    });
    const entry = f.queue.markProcessing(f.thread.id, 'owner');
    const execution = await processor.executeEntry(entry);
    assert.equal(execution.status, 'canceled');
    assert.equal(routerCalls, 0);
    assert.equal(f.deps.messageStore.getById(result.json().answerMessageId).deliveryStatus, 'canceled');
  }
});
