/** Bounded projections over canonical records. No inferred graph or cached bodies. */
export interface RecallCall {
  tool: string;
  args: Record<string, string | number>;
}

export function recallCall(tool: string, args: RecallCall['args']): string {
  return JSON.stringify({ tool, args });
}

export function boundedChunk(text: string, offset = 0, maxChars = 300) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) {
    throw new Error(`Character offset out of range: ${offset} (length ${text.length})`);
  }
  const size = Math.max(100, Math.min(12_000, maxChars));
  let end = Math.min(text.length, offset + size);
  // A continuation must neither split nor drop a UTF-16 surrogate pair.
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
  return { text: text.slice(offset, end), end, truncated: end < text.length, totalChars: text.length };
}

export interface RecallEvent {
  eventNo: number;
  invocationId?: string;
  event: Record<string, unknown>;
}

export function renderRecallEvents(
  events: readonly RecallEvent[],
  input: { sessionId: string; charOffset?: number; maxChars?: number },
): { lines: string[]; nextEventNo?: number } {
  const lines: string[] = [];
  let chars = 0;
  for (const [index, entry] of events.entries()) {
    if (chars > 20_000) return { lines, nextEventNo: entry.eventNo };
    const slice = boundedChunk(JSON.stringify(entry.event), index === 0 ? input.charOffset : 0, input.maxChars);
    const eventLines = [
      `[${entry.eventNo}] ${entry.event.type ?? 'unknown'}${entry.invocationId ? ` invocationId=${entry.invocationId}` : ''}:`,
      `  chunk: ${JSON.stringify(slice.text)}`,
      `  source: ${recallCall('cat_cafe_read_session_events', { sessionId: input.sessionId, cursor: entry.eventNo, limit: 1, view: 'raw' })}`,
    ];
    if (slice.truncated) {
      eventLines.push(`  truncated: true (${slice.end}/${slice.totalChars} chars)`);
      eventLines.push(
        `  expand: ${recallCall('cat_cafe_read_session_events', {
          sessionId: input.sessionId,
          cursor: entry.eventNo,
          limit: 1,
          view: 'raw',
          charOffset: slice.end,
          maxChars: input.maxChars ?? 300,
        })}`,
      );
    }
    if (entry.invocationId) {
      eventLines.push(
        `  invocation: ${recallCall('cat_cafe_read_invocation_detail', { sessionId: input.sessionId, invocationId: entry.invocationId })}`,
      );
    }
    if (chars + eventLines.join('\n').length > 24_000 && lines.length > 0) {
      return { lines, nextEventNo: entry.eventNo };
    }
    lines.push(...eventLines);
    chars += eventLines.join('\n').length;
  }
  return { lines };
}
