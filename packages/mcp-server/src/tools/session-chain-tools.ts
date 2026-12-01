import { defineMcpMigrationFactory } from '../tool-governance-migration.js';

/**
 * Session Chain MCP Tools — F24 Phase D + F98
 * Tools for cats to read sealed session transcripts.
 *
 * Tools:
 * - list_session_chain: List sessions for a thread
 * - read_session_events: Paginated event read (view=raw|chat|handoff)
 * - read_session_digest: Read extractive digest
 * - read_invocation_detail: Read all events for a specific invocation
 * - session_search: Full-text search across transcripts/digests
 */

import { z } from 'zod';
import type { ToolResult } from './file-tools.js';
import { errorResult, successResult } from './file-tools.js';
import { boundedChunk, recallCall, renderRecallEvents } from './recall-navigation.js';

const defineTool = defineMcpMigrationFactory('session-chain-tools.ts', undefined, {
  resourceFamily: 'runtime-session',
  authority: 'local-runtime',
});

const API_URL = process.env['CAT_CAFE_API_URL'] ?? 'http://localhost:3004';

function resolveToolUserId(): string {
  return process.env['CAT_CAFE_USER_ID'] ?? 'default-user';
}

function resolveToolCatId(): string | undefined {
  return process.env['CAT_CAFE_CAT_ID'];
}

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'x-cat-cafe-user': resolveToolUserId(),
  };
  const catId = resolveToolCatId();
  if (catId) headers['x-cat-id'] = catId;
  return headers;
}

// --- list_session_chain ---

export const listSessionChainInputSchema = {
  threadId: z.string().min(1).describe('Thread ID'),
  catId: z.string().optional().describe('Filter by cat ID (any valid registered catId)'),
  limit: z.number().int().min(1).max(100).optional().describe('Max results'),
  offset: z.number().int().min(0).optional().describe('Continuation offset from a previous session list'),
};

export async function handleListSessionChain(input: {
  threadId: string;
  catId?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}): Promise<ToolResult> {
  const params = new URLSearchParams();
  if (input.catId) params.set('catId', input.catId);

  const url = `${API_URL}/api/threads/${input.threadId}/sessions?${params.toString()}`;

  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      return errorResult(`Failed to list sessions (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { sessions: unknown[] };
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 20;
    const sessions = data.sessions.slice(offset, offset + limit) as Array<Record<string, unknown>>;

    if (sessions.length === 0) {
      return successResult('No sessions found for this thread.');
    }

    const rows = sessions.map((session) => {
      const id = String(session.id ?? session.sessionId ?? '');
      return {
        id,
        threadId: input.threadId,
        catId: session.catId,
        seq: session.seq,
        status: session.status,
        contextHealth: session.contextHealth,
        createdAt: session.createdAt,
        sealedAt: session.sealedAt,
        workingDirectory: session.workingDirectory,
        ...(id
          ? {
              digest: { tool: 'cat_cafe_read_session_digest', args: { sessionId: id } },
              events: { tool: 'cat_cafe_read_session_events', args: { sessionId: id, view: 'handoff' } },
            }
          : {}),
      };
    });
    const lines = [JSON.stringify(rows, null, 2)];
    if (offset + sessions.length < data.sessions.length) {
      lines.push(
        `next: ${recallCall('cat_cafe_list_session_chain', {
          threadId: input.threadId,
          ...(input.catId ? { catId: input.catId } : {}),
          offset: offset + sessions.length,
          limit,
        })}`,
      );
    }
    return successResult(lines.join('\n'));
  } catch (err) {
    return errorResult(`List sessions failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- read_session_events ---

export const readSessionEventsInputSchema = {
  sessionId: z.string().min(1).describe('Session ID to read events from'),
  cursor: z.number().int().min(0).optional().describe('Start from event number (0-based)'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Requested event count; response pages cap at 30 events and carry a next pointer'),
  charOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Exact character offset in the first raw event, from an expand pointer; requires cursor and view=raw'),
  maxChars: z
    .number()
    .int()
    .min(100)
    .max(12000)
    .optional()
    .describe('Characters per event preview (default 300); truncated events carry expand pointers'),
  view: z
    .enum(['raw', 'chat', 'handoff'])
    .optional()
    .describe(
      'View mode: raw (default, full JSONL events), chat (role/content pairs), handoff (per-invocation summaries)',
    ),
};

export async function handleReadSessionEvents(input: {
  sessionId: string;
  cursor?: number | undefined;
  limit?: number | undefined;
  view?: string | undefined;
  charOffset?: number | undefined;
  maxChars?: number | undefined;
}): Promise<ToolResult> {
  if (input.charOffset != null && (input.cursor == null || (input.view ?? 'raw') !== 'raw')) {
    return errorResult('charOffset requires an exact cursor and view=raw');
  }
  const params = new URLSearchParams();
  if (input.cursor != null) params.set('cursor', String(input.cursor));
  params.set('limit', String(Math.min(input.limit ?? 30, 30)));
  if (input.view) params.set('view', input.view);

  const url = `${API_URL}/api/sessions/${input.sessionId}/events?${params.toString()}`;

  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      return errorResult(`Failed to read events (${res.status}): ${await res.text()}`);
    }

    const view = input.view ?? 'raw';

    if (view === 'chat') {
      const data = (await res.json()) as {
        messages: Array<{ role: string; content: string; timestamp: number; eventNo?: number; invocationId?: string }>;
        nextCursor?: { eventNo: number };
        total: number;
      };
      const lines: string[] = [];
      lines.push(`Total events: ${data.total}, messages: ${data.messages.length}`);
      if (data.nextCursor) lines.push(`Next cursor: ${data.nextCursor.eventNo}`);
      lines.push('');
      for (const msg of data.messages) {
        lines.push(`[${msg.role}] ${msg.content.slice(0, 300)}`);
        if (msg.eventNo != null)
          lines.push(
            `  source: ${recallCall('cat_cafe_read_session_events', { sessionId: input.sessionId, cursor: msg.eventNo, limit: 1, view: 'raw' })}`,
          );
        if (msg.invocationId)
          lines.push(
            `  invocation: ${recallCall('cat_cafe_read_invocation_detail', { sessionId: input.sessionId, invocationId: msg.invocationId })}`,
          );
      }
      if (data.nextCursor)
        lines.push(
          `next: ${recallCall('cat_cafe_read_session_events', { sessionId: input.sessionId, cursor: data.nextCursor.eventNo, view: 'chat', limit: input.limit ?? 50 })}`,
        );
      return successResult(lines.join('\n'));
    }

    if (view === 'handoff') {
      const data = (await res.json()) as {
        invocations: Array<{
          invocationId: string;
          eventCount: number;
          toolCalls: string[];
          errors: number;
          durationMs: number;
          keyMessages: string[];
        }>;
        nextCursor?: { eventNo: number };
        total: number;
      };
      const lines: string[] = [];
      lines.push(`Total events: ${data.total}, invocations: ${data.invocations.length}`);
      if (data.nextCursor) lines.push(`Next cursor: ${data.nextCursor.eventNo}`);
      lines.push('');
      for (const inv of data.invocations) {
        const dur = inv.durationMs > 0 ? ` (${Math.round(inv.durationMs / 1000)}s)` : '';
        lines.push(`--- Invocation ${inv.invocationId}${dur} ---`);
        if (inv.invocationId !== '_unknown')
          lines.push(
            `  expand: ${recallCall('cat_cafe_read_invocation_detail', { sessionId: input.sessionId, invocationId: inv.invocationId })}`,
          );
        lines.push(`  Events: ${inv.eventCount}, Errors: ${inv.errors}`);
        if (inv.toolCalls.length > 0)
          lines.push(
            `  Tools: ${inv.toolCalls.slice(0, 20).join(', ')}${inv.toolCalls.length > 20 ? ' (more tools in invocation detail)' : ''}`,
          );
        for (const msg of inv.keyMessages) {
          lines.push(`  > ${msg}`);
        }
        lines.push('');
      }
      if (data.nextCursor)
        lines.push(
          `next: ${recallCall('cat_cafe_read_session_events', { sessionId: input.sessionId, cursor: data.nextCursor.eventNo, view: 'handoff', limit: input.limit ?? 50 })}`,
        );
      return successResult(lines.join('\n'));
    }

    // raw view (default)
    const data = (await res.json()) as {
      events: Array<{ eventNo: number; invocationId?: string; event: Record<string, unknown> }>;
      nextCursor?: { eventNo: number };
      total: number;
    };
    const lines: string[] = [];
    lines.push(`Total events: ${data.total}, returned: ${data.events.length}`);
    if (data.nextCursor) lines.push(`Next cursor: ${data.nextCursor.eventNo}`);
    lines.push('');
    if (input.charOffset != null && data.events[0]?.eventNo !== input.cursor) {
      return errorResult('The continuation event is no longer available; read the session page again.');
    }
    const rendered = renderRecallEvents(data.events, input);
    lines.push(...rendered.lines);
    const next = rendered.nextEventNo ?? data.nextCursor?.eventNo;
    if (next != null)
      lines.push(
        `next: ${recallCall('cat_cafe_read_session_events', { sessionId: input.sessionId, cursor: next, limit: input.limit ?? 50, view: 'raw' })}`,
      );
    return successResult(lines.join('\n'));
  } catch (err) {
    return errorResult(`Read events failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- read_session_digest ---

export const readSessionDigestInputSchema = {
  sessionId: z.string().min(1).describe('Session ID to read digest from'),
  charOffset: z.number().int().min(0).optional().describe('Continuation offset returned for a long digest'),
};

export async function handleReadSessionDigest(input: { sessionId: string; charOffset?: number }): Promise<ToolResult> {
  const url = `${API_URL}/api/sessions/${input.sessionId}/digest`;

  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      if (res.status === 404) {
        return successResult('No digest found for this session (may not be sealed yet).');
      }
      return errorResult(`Failed to read digest (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    const slice = boundedChunk(JSON.stringify(data, null, 2), input.charOffset, 8000);
    const lines = [
      slice.text,
      `events: ${recallCall('cat_cafe_read_session_events', { sessionId: input.sessionId, view: 'handoff' })}`,
    ];
    if (slice.truncated)
      lines.push(
        `truncated: true\nexpand: ${recallCall('cat_cafe_read_session_digest', { sessionId: input.sessionId, charOffset: slice.end })}`,
      );
    return successResult(lines.join('\n'));
  } catch (err) {
    return errorResult(`Read digest failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- read_invocation_detail (F98 Gap 2) ---

export const readInvocationDetailInputSchema = {
  sessionId: z.string().min(1).describe('Session ID containing the invocation'),
  invocationId: z.string().min(1).describe('Invocation ID to read events for'),
  cursor: z.number().int().min(0).optional().describe('Raw event number for invocation continuation'),
  limit: z.number().int().min(1).max(200).optional().describe('Max events per page (default 50)'),
};

/**
 * F301: shape of the inline/spill ledger recorded for one invocation.
 * Declared structurally (not imported from the api package) so the MCP server
 * stays decoupled; the fields it reads are the contract.
 */
export interface InvocationContextManifest {
  v: number;
  threadId: string;
  inline: {
    burst: { count: number; fromMessageId?: string; toMessageId?: string };
    anchors: Array<{ messageId: string; reason: string; chars: number }>;
    pointers: Array<{ kind: string; id: string }>;
  };
  spill: Array<{
    kind: string;
    fromMessageId: string;
    toMessageId: string;
    count: number;
    requiresChaining: boolean;
    expand: { tool: string; args: Record<string, string | number> };
  }>;
}

/**
 * F301: render the ledger as the header of an invocation read.
 * Every spilled range carries an executable `expand` call — a coordinate, not
 * an instruction to "search around".
 */
export function formatContextManifest(manifest: InvocationContextManifest): string[] {
  const { burst, anchors, pointers } = manifest.inline;
  const burstRange = burst.fromMessageId
    ? ` (${burst.fromMessageId}..${burst.toMessageId ?? burst.fromMessageId})`
    : '';
  const lines = [
    `[context manifest] inline: ${burst.count} msg(s)${burstRange}, ${anchors.length} anchor(s), ${pointers.length} pointer(s) | spill: ${manifest.spill.length} range(s)`,
  ];
  for (const spill of manifest.spill) {
    const args = Object.entries(spill.expand.args)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(', ');
    lines.push(
      `  spill: ${spill.count} msg(s) ${spill.fromMessageId}..${spill.toMessageId}${spill.requiresChaining ? ' (>50 — chain from the oldest returned id)' : ''}`,
    );
    lines.push(`    expand: ${spill.expand.tool}(${args})`);
  }
  return lines;
}

export async function handleReadInvocationDetail(input: {
  sessionId: string;
  invocationId: string;
  cursor?: number;
  limit?: number;
}): Promise<ToolResult> {
  const params = new URLSearchParams({ limit: String(input.limit ?? 50) });
  if (input.cursor != null) params.set('cursor', String(input.cursor));
  const url = `${API_URL}/api/sessions/${input.sessionId}/invocations/${input.invocationId}?${params}`;

  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      if (res.status === 404) {
        return successResult('Invocation not found in this session.');
      }
      return errorResult(`Failed to read invocation (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as {
      invocationId: string;
      events: Array<{ eventNo: number; event: Record<string, unknown> }>;
      total: number;
      nextCursor?: { eventNo: number };
      contextManifest?: InvocationContextManifest | null;
    };

    const lines: string[] = [];
    lines.push(`Invocation ${data.invocationId}: ${data.total} event(s)`);
    if (data.contextManifest) {
      lines.push('');
      lines.push(...formatContextManifest(data.contextManifest));
    }
    lines.push('');
    const eligible = data.events.filter((event) => event.eventNo >= (input.cursor ?? 0));
    const page = eligible.slice(0, input.limit ?? 50);
    const rendered = renderRecallEvents(page, input);
    lines.push(...rendered.lines);
    const next = rendered.nextEventNo ?? eligible[page.length]?.eventNo ?? data.nextCursor?.eventNo;
    if (next != null)
      lines.push(
        `next: ${recallCall('cat_cafe_read_invocation_detail', { sessionId: input.sessionId, invocationId: input.invocationId, cursor: next, limit: input.limit ?? 50 })}`,
      );
    return successResult(lines.join('\n'));
  } catch (err) {
    return errorResult(`Read invocation failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- session_search ---

export const sessionSearchInputSchema = {
  threadId: z.string().min(1).describe('Thread ID to search within'),
  query: z.string().min(1).max(500).describe('Search query'),
  cats: z.string().optional().describe('Comma-separated cat IDs to filter'),
  limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10)'),
  scope: z.enum(['digests', 'transcripts', 'both']).optional().describe('Search scope (default both)'),
};

export async function handleSessionSearch(input: {
  threadId: string;
  query: string;
  cats?: string | undefined;
  limit?: number | undefined;
  scope?: string | undefined;
}): Promise<ToolResult> {
  const params = new URLSearchParams({ q: input.query });
  if (input.cats) params.set('cats', input.cats);
  if (input.limit != null) params.set('limit', String(input.limit));
  if (input.scope) params.set('scope', input.scope);

  const url = `${API_URL}/api/threads/${input.threadId}/sessions/search?${params.toString()}`;

  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      return errorResult(`Search failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as {
      hits: Array<{
        score: number;
        sessionId: string;
        kind: string;
        snippet: string;
        pointer: { eventNo?: number; invocationId?: string };
      }>;
    };

    if (data.hits.length === 0) {
      return successResult(`No results found for: ${input.query}`);
    }

    const lines: string[] = [];
    lines.push(`Found ${data.hits.length} result(s) for "${input.query}":`);
    lines.push('');

    for (const hit of data.hits) {
      lines.push(`[${hit.kind}] session=${hit.sessionId} score=${hit.score}`);
      if (hit.pointer.eventNo != null) {
        lines.push(`  eventNo: ${hit.pointer.eventNo}`);
      }
      if (hit.pointer.invocationId) {
        lines.push(`  invocationId: ${hit.pointer.invocationId} (use read_invocation_detail to inspect)`);
      }
      lines.push(`  > ${hit.snippet.slice(0, 200).replace(/\n/g, ' ')}`);
      lines.push('');
    }

    return successResult(lines.join('\n'));
  } catch (err) {
    return errorResult(`Search failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- Tool definitions ---

export const sessionChainTools = [
  defineTool({
    name: 'cat_cafe_list_session_chain',
    description:
      'List session chain for a thread. Shows session IDs, sequence numbers, status, and context health for each cat. ' +
      'Use when you need to find a specific session ID to drill into (e.g. "what did a specific cat do in thread X?"). ' +
      'WORKFLOW: list_session_chain → read_session_digest (overview first) → read_session_events (detail). ' +
      'NOT for: finding unknown threads (use search_evidence). Output: bounded session summaries with digest/events calls and an offset continuation. ' +
      'TIP: Filter by catId to narrow results when a thread has many sessions from different cats.',
    inputSchema: listSessionChainInputSchema,
    handler: handleListSessionChain,
    governance: {
      implementationExport: 'handleListSessionChain',
      action: 'read',
      risk: { level: 'read', openWorld: false },
      runtimeProfiles: ['full', 'readonly', 'desktop:fable-phase0', 'desktop:cloud-pro-phase0'],
      targetExposure: 'lazy-discoverable',
    },
  }),
  defineTool({
    name: 'cat_cafe_read_session_events',
    description:
      'Read events from a session transcript. Use when: inspecting execution history or an error at a known session/event. ' +
      'NOT for: searching unknown history (use search_evidence). Output: bounded previews, event/invocation IDs and executable expand/next calls. ' +
      'Long raw events use charOffset to continue the same event losslessly; copy expand.args verbatim. Pages return at most 30 events. ' +
      'VIEW SELECTION: ' +
      'handoff (RECOMMENDED first) = per-invocation summaries with tool calls and key messages — best overview of what happened. ' +
      'chat = role/content message pairs — useful when you need to see the actual conversation flow. ' +
      'raw = exact JSON event chunks — use expand to read the omitted tail. ' +
      'GOTCHA: Empty events can mean no transcript has been flushed yet; do not infer that no execution happened. ' +
      'TIP: Start with view=handoff to get the big picture, then use read_invocation_detail for specific invocations.',
    inputSchema: readSessionEventsInputSchema,
    handler: handleReadSessionEvents,
    governance: {
      implementationExport: 'handleReadSessionEvents',
      action: 'read',
      risk: { level: 'read', openWorld: false },
      runtimeProfiles: ['full', 'readonly'],
      targetExposure: 'lazy-discoverable',
    },
  }),
  defineTool({
    name: 'cat_cafe_read_session_digest',
    description:
      'Read the extractive digest of a sealed session. Contains tool names, files touched, errors, and timing info. ' +
      'Use when: orienting within a known session. NOT for: original error bodies (use session events). ' +
      'Output: bounded digest text, an events next hop, and charOffset continuation for long digests. ' +
      'ALWAYS start here before reading full events — the digest gives you a quick overview ' +
      'so you know which parts of the session are worth drilling into. ' +
      'GOTCHA: Returns 404 if the session is not yet sealed (still in progress). ' +
      'TIP: After reading the digest, use read_session_events with view=handoff for more detail, ' +
      'or read_invocation_detail if the digest mentions a specific invocationId of interest.',
    inputSchema: readSessionDigestInputSchema,
    handler: handleReadSessionDigest,
    governance: {
      implementationExport: 'handleReadSessionDigest',
      action: 'read',
      risk: { level: 'read', openWorld: false },
      runtimeProfiles: ['full', 'readonly', 'desktop:fable-phase0', 'desktop:cloud-pro-phase0'],
      targetExposure: 'lazy-discoverable',
    },
  }),
  defineTool({
    name: 'cat_cafe_read_invocation_detail',
    description:
      'Read a bounded page of events for one invocation within a session. ' +
      'NOT for: finding an unknown session (use list_session_chain). Output: event previews, exact raw-event expand calls and next-page cursor. ' +
      'Use AFTER search_evidence or read_session_events (handoff view) returns an invocationId you want to inspect. ' +
      'Follow next pages and expand calls to recover every tool call, response and exposed error. ' +
      "Also returns that invocation's context manifest: which message ranges it inlined and which it spilled, " +
      'each spill carrying the exact get_thread_context call that resumes it. ' +
      'GOTCHA: You need both sessionId AND invocationId. Get sessionId from list_session_chain, ' +
      'and invocationId from read_session_events (handoff view) or search_evidence results.',
    inputSchema: readInvocationDetailInputSchema,
    handler: handleReadInvocationDetail,
    governance: {
      implementationExport: 'handleReadInvocationDetail',
      action: 'read',
      risk: { level: 'read', openWorld: false },
      runtimeProfiles: ['full', 'readonly'],
      targetExposure: 'lazy-discoverable',
    },
  }),
  // D15: cat_cafe_session_search removed — superseded by search_evidence unified entry point
] as const;
