// @invariant Truncated transcript events remain losslessly readable through exact bounded continuation calls.
// @tier smoke
// @covers packages/mcp-server/src/tools/session-chain-tools.ts
// @covers packages/mcp-server/src/tools/recall-navigation.ts
// @mutation packages/mcp-server/dist/tools/recall-navigation.js :: if (slice.truncated) :: if (false)
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { handleSearchEvidence } from '../dist/tools/evidence-tools.js';
import {
  handleListSessionChain,
  handleReadInvocationDetail,
  handleReadSessionDigest,
  handleReadSessionEvents,
} from '../dist/tools/session-chain-tools.js';

const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
});
const textOf = (result) => result.content.map((c) => c.text).join('\n');
const reply = (body) => new Response(JSON.stringify(body), { status: 200 });

test('long event chunks preserve the exact source and resume at a character offset', async () => {
  const event = { type: 'tool_result', content: '长内容🙂'.repeat(200) };
  globalThis.fetch = async () => reply({ events: [{ eventNo: 7, invocationId: 'inv-1', event }], total: 8 });
  let offset = 0;
  let restored = '';
  do {
    const output = textOf(
      await handleReadSessionEvents({ sessionId: 'sess-1', cursor: 7, limit: 1, charOffset: offset, maxChars: 300 }),
    );
    const chunk = output.match(/^ {2}chunk: (.*)$/m);
    assert.ok(chunk, output);
    restored += JSON.parse(chunk[1]);
    const pointer = output.match(/^ {2}expand: (\{.*\})$/m);
    if (!pointer) break;
    const call = JSON.parse(pointer[1]);
    assert.equal(call.tool, 'cat_cafe_read_session_events');
    assert.equal(call.args.cursor, 7);
    assert.equal(call.args.sessionId, 'sess-1');
    assert.ok(call.args.charOffset > offset);
    offset = call.args.charOffset;
  } while (offset < 10000);
  assert.equal(restored, JSON.stringify(event));
});

test('raw and chat reads retain event/invocation identity and next-hop detail', async () => {
  globalThis.fetch = async () =>
    reply({ messages: [{ role: 'assistant', content: 'hello', eventNo: 4, invocationId: 'inv-2' }], total: 5 });
  const output = textOf(await handleReadSessionEvents({ sessionId: 'sess-2', view: 'chat' }));
  assert.match(output, /inv-2/);
  assert.match(output, /cat_cafe_read_invocation_detail/);
  assert.match(output, /"cursor":4/);
});

test('an invocation read bounds event count and carries exact next-page pointers', async () => {
  globalThis.fetch = async () =>
    reply({
      invocationId: 'inv-1',
      total: 3,
      events: [0, 1, 2].map((eventNo) => ({ eventNo, event: { type: 'text', content: `event-${eventNo}` } })),
    });
  const output = textOf(await handleReadInvocationDetail({ sessionId: 'sess-1', invocationId: 'inv-1', limit: 1 }));
  assert.match(output, /event-0/);
  assert.doesNotMatch(output, /event-2/);
  assert.match(output, /"cursor":1/);
});

test('digest reads bound content and keep a continuation instead of dropping the tail', async () => {
  globalThis.fetch = async () => reply({ sessionId: 'sess-1', threadId: 'thr-1', body: 'x'.repeat(30000) });
  const output = textOf(await handleReadSessionDigest({ sessionId: 'sess-1' }));
  assert.ok(output.length < 15000);
  assert.match(output, /cat_cafe_read_session_digest/);
  assert.match(output, /"charOffset":/);
});

test('session lists keep references and emit a continuation when older sessions remain', async () => {
  globalThis.fetch = async () =>
    reply({
      sessions: [
        { id: 's1', threadId: 't1', catId: 'codex' },
        { id: 's2', threadId: 't1', catId: 'codex' },
      ],
    });
  const output = textOf(await handleListSessionChain({ threadId: 't1', limit: 1 }));
  assert.match(output, /cat_cafe_read_session_digest/);
  assert.match(output, /"offset":1/);
});

test('document results carry file reads while synthetic thread paths never become file pointers', async () => {
  globalThis.fetch = async () =>
    reply({
      results: [
        {
          title: 'Guide',
          anchor: 'docs/guide.md',
          sourcePath: 'docs/guide.md',
          snippet: 'guide',
          sourceType: 'architecture',
          matchRank: 'high',
        },
        {
          title: 'Thread',
          anchor: 'thread:t1',
          sourcePath: 'threads/t1',
          snippet: 'chat',
          sourceType: 'thread',
          matchRank: 'mid',
        },
      ],
      degraded: false,
    });
  const output = textOf(await handleSearchEvidence({ query: 'guide' }));
  assert.match(output, /"path":"docs\/guide.md"/);
  assert.doesNotMatch(output, /"path":"threads\/t1"/);
});
