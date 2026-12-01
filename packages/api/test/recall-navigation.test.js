// @invariant Navigation preserves explicit source identity without copying related message bodies or inventing sessions.
// @tier smoke
// @covers packages/api/src/routes/callback-anchor-helpers.ts
// @covers packages/api/src/domains/cats/services/session/TranscriptFormatter.ts
// @mutation packages/api/dist/domains/cats/services/session/TranscriptFormatter.js :: eventNo: evt.eventNo, :: eventNo: -1,
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatEventsChat } from '../dist/domains/cats/services/session/TranscriptFormatter.js';
import { anchorThreadMessage } from '../dist/routes/callback-anchor-helpers.js';

test('message anchors preserve reply IDs, execution IDs and authenticated next hops', () => {
  const anchor = anchorThreadMessage(
    {
      id: 'm1',
      userId: 'u1',
      catId: 'codex',
      content: 'summary',
      timestamp: 1,
      replyTo: 'm0',
      extra: { stream: { invocationId: 'parent', turnInvocationId: 'turn' } },
    },
    { effectiveThreadId: 't1', speaker: 'Codex', agentKeyCatId: 'codex' },
  );
  assert.equal(anchor.navigation.invocationId, 'turn');
  assert.deepEqual(anchor.navigation.reply, {
    tool: 'cat_cafe_get_message',
    args: { messageId: 'm0', mode: 'full', agentKeyCatId: 'codex' },
  });
  assert.deepEqual(anchor.navigation.thread.args, {
    threadId: 't1',
    messageId: 'm1',
    before: 3,
    after: 3,
    agentKeyCatId: 'codex',
  });
  assert.equal(anchor.navigation.sessions.args.threadId, 't1');
  assert.equal(anchor.navigation.sessions.args.catId, 'codex');
  assert.ok(!JSON.stringify(anchor).includes('"sessionId"'), 'no session guessed from timing or text');
});

test('chat formatting keeps exact raw-event coordinates', () => {
  const messages = formatEventsChat([
    { eventNo: 11, t: 4, invocationId: 'turn', event: { type: 'text', content: 'hello' } },
  ]);
  assert.equal(messages[0].eventNo, 11);
});
