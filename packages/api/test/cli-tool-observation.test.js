// @invariant Native tool failures retain their identity and cannot complete a different open call.
// @tier smoke
// @covers packages/api/src/domains/cats/services/agents/providers
// @covers packages/api/src/domains/memory/eval-tool-extract.ts
// @mutation packages/api/dist/domains/memory/eval-tool-extract.js :: if (!target && !useId) :: if (!target)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformClaudeEvent } from '../dist/domains/cats/services/agents/providers/claude-ndjson-parser.js';
import { transformCodexEvent } from '../dist/domains/cats/services/agents/providers/codex-event-transform.js';
import { toEvalRunUsage } from '../dist/domains/memory/eval-run-usage.js';
import { extractToolCalls } from '../dist/domains/memory/eval-tool-extract.js';

test('Claude reports failed tool results even when the Agent later recovers', () => {
  const result = transformClaudeEvent(
    {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'read-1', is_error: true, content: [{ type: 'text', text: 'ENOENT' }] },
        ],
      },
    },
    'opus',
    {},
  );
  const messages = Array.isArray(result) ? result : [result];
  assert.equal(messages[0]?.toolUseId, 'read-1');
  assert.equal(messages[0]?.toolResultStatus, 'error');
  assert.match(messages[0]?.content ?? '', /ENOENT/);
});

test('Codex command failures retain native IDs and a structured verdict', () => {
  const use = transformCodexEvent(
    { type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'bad' } },
    'codex',
  );
  const result = transformCodexEvent(
    {
      type: 'item.completed',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        status: 'completed',
        exit_code: 2,
        aggregated_output: 'bad argument',
      },
    },
    'codex',
  );
  assert.equal(use.toolUseId, 'cmd-1');
  assert.equal(result.toolUseId, 'cmd-1');
  assert.equal(result.toolResultStatus, 'error');
  assert.match(result.content, /bad argument/);
});

test('MCP transport completion does not override a tool-level isError or Err', () => {
  for (const result of [
    { isError: true, content: [{ type: 'text', text: 'denied' }] },
    { Err: 'upstream unavailable' },
    { Err: { code: 'E_UPSTREAM' } },
  ]) {
    const msg = transformCodexEvent(
      {
        type: 'item.completed',
        item: { id: 'mcp-1', type: 'mcp_tool_call', status: 'completed', server: 'test', tool: 'read', result },
      },
      'codex',
    );
    assert.equal(msg.toolResultStatus, 'error');
    if (typeof result.Err === 'object') assert.match(msg.content, /E_UPSTREAM/);
  }
});

test('a foreign or duplicate native result never steals another tool call', () => {
  const calls = extractToolCalls([
    { eventNo: 0, t: 10, event: { type: 'tool_use', toolName: 'Read', toolUseId: 'a' } },
    { eventNo: 1, t: 20, event: { type: 'tool_result', toolUseId: 'foreign', toolResultStatus: 'error' } },
    { eventNo: 2, t: 30, event: { type: 'tool_result', toolUseId: 'a', toolResultStatus: 'ok' } },
  ]);
  assert.equal(calls[0].resultEventNo, 2);
  assert.equal(calls[0].status, 'ok');
  assert.equal(calls[0].ms, 20);
});

test('provider wall/API durations remain separate from the host run duration', () => {
  const usage = toEvalRunUsage({ durationMs: 900, durationApiMs: 400 });
  assert.equal(usage.providerDurationMs, 900);
  assert.equal(usage.providerApiDurationMs, 400);
  assert.deepEqual(toEvalRunUsage({}), {});
});
