/**
 * F301: read_invocation_detail surfaces the inline/spill ledger.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

const MANIFEST = {
  v: 1,
  threadId: 'thr_1',
  inline: {
    burst: { count: 3, fromMessageId: 'msg-010', toMessageId: 'msg-012' },
    anchors: [{ messageId: 'msg-001', reason: 'thread_opener', chars: 400 }],
    pointers: [],
  },
  spill: [
    {
      kind: 'message_range',
      fromMessageId: 'msg-000',
      toMessageId: 'msg-009',
      count: 10,
      requiresChaining: false,
      expand: {
        tool: 'cat_cafe_get_thread_context',
        args: { threadId: 'thr_1', messageId: 'msg-009', before: 10, after: 0 },
      },
    },
  ],
};

describe('F301: invocation context manifest surface', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('formatContextManifest states inline/spill counts and an executable expand call', async () => {
    const { formatContextManifest } = await import('../dist/tools/session-chain-tools.js');
    const lines = formatContextManifest(MANIFEST).join('\n');

    assert.match(lines, /\[context manifest\] inline: 3 msg\(s\) \(msg-010\.\.msg-012\)/);
    assert.match(lines, /spill: 10 msg\(s\) msg-000\.\.msg-009/);
    assert.match(
      lines,
      /expand: cat_cafe_get_thread_context\(threadId="thr_1", messageId="msg-009", before=10, after=0\)/,
    );
    assert.ok(!lines.includes('>50'), 'a short range must not claim chaining');
  });

  test('flags a spill wider than one get_thread_context call', async () => {
    const { formatContextManifest } = await import('../dist/tools/session-chain-tools.js');
    const wide = {
      ...MANIFEST,
      spill: [{ ...MANIFEST.spill[0], count: 80, requiresChaining: true }],
    };
    assert.match(formatContextManifest(wide).join('\n'), />50 — chain from the oldest returned id/);
  });

  test('handleReadInvocationDetail prepends the manifest when the invocation spilled', async () => {
    const { handleReadInvocationDetail } = await import('../dist/tools/session-chain-tools.js');
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          invocationId: 'inv_1',
          events: [{ eventNo: 1, event: { type: 'prompt' } }],
          total: 1,
          contextManifest: MANIFEST,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const result = await handleReadInvocationDetail({ sessionId: 'sess_1', invocationId: 'inv_1' });
    const text = result.content.map((part) => part.text ?? '').join('\n');
    assert.match(text, /Invocation inv_1: 1 event\(s\)/);
    assert.match(text, /\[context manifest\]/);
    assert.match(text, /cat_cafe_get_thread_context\(/);
  });

  test('handleReadInvocationDetail keeps the old shape for warm-path invocations', async () => {
    const { handleReadInvocationDetail } = await import('../dist/tools/session-chain-tools.js');
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          invocationId: 'inv_2',
          events: [{ eventNo: 1, event: { type: 'prompt' } }],
          total: 1,
          contextManifest: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const result = await handleReadInvocationDetail({ sessionId: 'sess_1', invocationId: 'inv_2' });
    const text = result.content.map((part) => part.text ?? '').join('\n');
    assert.ok(!text.includes('[context manifest]'));
    assert.match(text, /Invocation inv_2: 1 event\(s\)/);
  });
});
