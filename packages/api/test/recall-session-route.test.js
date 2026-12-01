// @invariant Invocation pages preserve source coordinates and apply the same owner and cat checks as full transcript reads.
// @tier smoke
// @covers packages/api/src/routes/session-transcript.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { sessionTranscriptRoutes } from '../dist/routes/session-transcript.js';

test('page continuation never includes another invocation and retains access checks', async () => {
  const app = Fastify();
  await app.register(sessionTranscriptRoutes, {
    sessionChainStore: { get: async () => ({ id: 's1', threadId: 't1', catId: 'codex', userId: 'u1' }) },
    threadStore: { get: async () => ({ id: 't1', createdBy: 'u1' }) },
    transcriptReader: {
      readInvocationEvents: async (_s, _t, _c, invocationId) =>
        invocationId === 'inv1'
          ? [0, 3, 8].map((eventNo) => ({ eventNo, invocationId, event: { type: 'text', content: `at-${eventNo}` } }))
          : null,
    },
  });
  try {
    const url = '/api/sessions/s1/invocations/inv1';
    const page = await app.inject({
      url: `${url}?limit=1&cursor=3`,
      headers: { 'x-cat-cafe-user': 'u1', 'x-cat-id': 'codex' },
    });
    assert.equal(page.statusCode, 200);
    assert.deepEqual(
      page.json().events.map((e) => e.eventNo),
      [3],
    );
    assert.deepEqual(page.json().nextCursor, { eventNo: 8 });
    assert.equal(page.json().total, 3);
    for (const headers of [{ 'x-cat-cafe-user': 'other' }, { 'x-cat-cafe-user': 'u1', 'x-cat-id': 'opus' }]) {
      assert.equal((await app.inject({ url: `${url}?limit=1`, headers })).statusCode, 403);
    }
    assert.equal((await app.inject({ url: `${url}?cursor=-1`, headers: { 'x-cat-cafe-user': 'u1' } })).statusCode, 400);
    assert.equal(
      (await app.inject({ url: '/api/sessions/s1/invocations/absent', headers: { 'x-cat-cafe-user': 'u1' } }))
        .statusCode,
      404,
    );
  } finally {
    await app.close();
  }
});
