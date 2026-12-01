// F148: Hierarchical Context Transport — pure functions for smart window assembly.

import type { HierarchicalContextConfig } from '../../../../../config/hierarchical-context-config.js';
import type { PushRecallPresentation } from '../../../../memory/f200-types.js';
import { getSenderName } from '../../context/ContextAssembler.js';
import { formatPromptTimeRange } from '../../format-time.js';
import type { StoredMessage } from '../../stores/ports/MessageStore.js';
import type { ThreadMemorySourceRef } from '../../stores/ports/ThreadStore.js';

// --- Phase D: Coverage Map (AC-D2) ---

export interface CoverageMap {
  omitted: { count: number; timeRange: { from: number; to: number }; participants: string[] };
  burst: { count: number; timeRange: { from: number; to: number } };
  anchorIds: string[];
  threadMemory: {
    available: boolean;
    sessionsIncorporated: number;
    decisions?: string[];
    decisionRefs?: ThreadMemorySourceRef[];
    /**
     * F296 AC-A2: `openQuestions` is deliberately absent. The regex/summary
     * producer has no canonical lifecycle state and no invalidator, so a closed
     * question keeps claiming "still open". Only a canonical owner supplying
     * `asOf + unresolved state + invalidator` may re-enter this contract.
     */
  } | null;
  /**
   * F296 AC-A1: heuristic recall may only be represented by a content-free
   * pointer. Candidate titles/snippets are never carried here, so no downstream
   * surface (prompt, briefing card, eval) can resurrect them as authority.
   */
  recallPointer: { candidateCount: number };
  searchSuggestions?: string[];
  semanticSearchTerms?: string[];
}

export interface CoverageMapInput {
  omitted: { count: number; from: number; to: number; participants: string[] };
  burst: { count: number; from: number; to: number };
  anchorIds: string[];
  threadMemory: {
    available: boolean;
    sessionsIncorporated: number;
    decisions?: string[];
    decisionRefs?: ThreadMemorySourceRef[];
    /**
     * F296 AC-A2: `openQuestions` is deliberately absent. The regex/summary
     * producer has no canonical lifecycle state and no invalidator, so a closed
     * question keeps claiming "still open". Only a canonical owner supplying
     * `asOf + unresolved state + invalidator` may re-enter this contract.
     */
  } | null;
  recallPointer: { candidateCount: number };
  searchSuggestions?: string[];
  semanticSearchTerms?: string[];
}

export function buildCoverageMap(input: CoverageMapInput): CoverageMap {
  return {
    omitted: {
      count: input.omitted.count,
      timeRange: { from: input.omitted.from, to: input.omitted.to },
      participants: input.omitted.participants,
    },
    burst: {
      count: input.burst.count,
      timeRange: { from: input.burst.from, to: input.burst.to },
    },
    anchorIds: input.anchorIds,
    threadMemory: input.threadMemory,
    recallPointer: input.recallPointer,
    ...(input.searchSuggestions?.length ? { searchSuggestions: input.searchSuggestions } : {}),
    ...(input.semanticSearchTerms?.length ? { semanticSearchTerms: input.semanticSearchTerms } : {}),
  };
}

/**
 * F148: Detect the most recent interaction burst from the tail of messages.
 * Walks backward from the end, stopping at a silence gap >= config threshold.
 * Guarantees at least minBurstMessages, caps at maxBurstMessages.
 * Never splits semantic chains (Q→A, tool_use→tool_result).
 */
export function detectRecentBurst(
  messages: readonly StoredMessage[],
  config: HierarchicalContextConfig,
): { burst: StoredMessage[]; omitted: StoredMessage[] } {
  const len = messages.length;
  if (len === 0) return { burst: [], omitted: [] };

  // Walk backward from the tail to find a silence gap
  let cutIndex = 0; // default: include all
  for (let i = len - 1; i > 0; i--) {
    const gap = messages[i].timestamp - messages[i - 1].timestamp;
    const tailCount = len - i;
    if (gap >= config.burstSilenceGapMs && tailCount >= config.minBurstMessages) {
      cutIndex = i;
      break;
    }
  }

  // Apply maxBurstMessages cap
  let burstStart = cutIndex;
  const burstLen = len - cutIndex;
  if (burstLen > config.maxBurstMessages) {
    burstStart = len - config.maxBurstMessages;
  }

  // Semantic chain protection: don't split at the boundary
  burstStart = protectSemanticChains(messages, burstStart);

  // Ensure minBurstMessages guarantee
  const finalBurstLen = len - burstStart;
  if (finalBurstLen < config.minBurstMessages) {
    burstStart = Math.max(0, len - config.minBurstMessages);
  }

  const burst = messages.slice(burstStart);
  const omitted = messages.slice(0, burstStart);
  return { burst: [...burst], omitted: [...omitted] };
}

/**
 * Ensure the cut point doesn't split semantic chains:
 * 1. If msg[burstStart] is a cat answer and msg[burstStart-1] is a user question → include the question
 * 2. If msg[burstStart] has tool_result and msg[burstStart-1] has matching tool_use → include the tool_use
 */
function protectSemanticChains(messages: readonly StoredMessage[], burstStart: number): number {
  if (burstStart <= 0) return burstStart;

  const firstInBurst = messages[burstStart];
  const preceding = messages[burstStart - 1];

  // Tool chain: if first-in-burst has tool_result events, check if preceding has tool_use
  if (hasToolResult(firstInBurst) && hasToolUse(preceding)) {
    return protectSemanticChains(messages, burstStart - 1);
  }

  // Q→A chain: if first-in-burst is a cat message and preceding is a user message
  if (firstInBurst.catId && !preceding.catId) {
    return protectSemanticChains(messages, burstStart - 1);
  }

  return burstStart;
}

function hasToolUse(msg: StoredMessage): boolean {
  return msg.toolEvents?.some((e) => e.type === 'tool_use') ?? false;
}

function hasToolResult(msg: StoredMessage): boolean {
  return msg.toolEvents?.some((e) => e.type === 'tool_result') ?? false;
}

// --- Tombstone ---

export interface ContextTombstone {
  omittedCount: number;
  timeRange: { from: number; to: number };
  participants: string[];
  keywords: string[];
  retrievalHints: string[];
  /**
   * F301 (Inline & Spill): exact left edge of the spilled range.
   * Without this the resume entry is a keyword guess; with it the model can
   * page back to the exact slice that left the window.
   */
  fromMessageId?: string;
  /**
   * Exact right edge — also the resume cursor handed to get_thread_context.
   */
  toMessageId?: string;
  /** Thread the spilled range lives in; required to make the pointer executable. */
  threadId?: string;
  /**
   * F301: executable resume entry, rendered ahead of the fuzzy hints.
   * `retrievalHints` stays keyword-based for search; this one lands on the
   * exact slice, so a spilled range is recoverable without a lucky match.
   */
  resumePointer?: string;
}

// Common English stopwords + short words to skip in keyword extraction
const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'could',
  'should',
  'may',
  'might',
  'shall',
  'can',
  'need',
  'must',
  'and',
  'but',
  'or',
  'not',
  'no',
  'nor',
  'so',
  'yet',
  'for',
  'in',
  'on',
  'at',
  'to',
  'of',
  'by',
  'from',
  'with',
  'as',
  'into',
  'about',
  'up',
  'out',
  'off',
  'over',
  'under',
  'then',
  'than',
  'that',
  'this',
  'these',
  'those',
  'it',
  'its',
  'i',
  'me',
  'my',
  'we',
  'us',
  'our',
  'you',
  'your',
  'he',
  'she',
  'they',
  'them',
  'what',
  'which',
  'who',
  'whom',
  'how',
  'when',
  'where',
  'why',
  'all',
  'each',
  'every',
  'both',
  'few',
  'more',
  'most',
  'some',
  'any',
  'just',
  'also',
  'very',
  'too',
  'only',
  'still',
  'here',
  'there',
  'if',
  'because',
  'while',
  'after',
  'before',
]);

/**
 * F148: Build a coverage tombstone for omitted messages.
 * Zero LLM cost — uses simple word frequency for keywords.
 */
export function buildTombstone(
  omitted: readonly StoredMessage[],
  threadTitle: string,
  config: HierarchicalContextConfig,
  threadId?: string,
): ContextTombstone | null {
  if (omitted.length === 0) return null;

  const participants = [...new Set(omitted.filter((m) => m.catId).map((m) => m.catId as string))];

  const timeRange = {
    from: omitted[0].timestamp,
    to: omitted[omitted.length - 1].timestamp,
  };

  // Keyword extraction: simple word frequency on content
  const wordCounts = new Map<string, number>();
  for (const msg of omitted) {
    const words = msg.content
      .toLowerCase()
      .split(/[^a-zA-Z0-9\u4e00-\u9fff]+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
    for (const w of words) {
      wordCounts.set(w, (wordCounts.get(w) ?? 0) + 1);
    }
  }

  const keywords = [...wordCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, config.maxTombstoneKeywords)
    .map(([word]) => word);

  const keywordHint = keywords.length > 0 ? keywords.slice(0, 2).join(' ') : threadTitle;
  const fuzzyHint = threadId
    ? `cat_cafe_search_evidence("${keywordHint}", threadId="${threadId}")`
    : `cat_cafe_search_evidence("${keywordHint}")`;

  // F301: precise resume entry — page back to the exact spilled slice instead
  // of guessing keywords. `before` is capped at 50 by get_thread_context, so
  // ranges longer than that are recovered by chaining from the oldest hit.
  const fromMessageId = omitted[0]?.id;
  const toMessageId = omitted[omitted.length - 1]?.id;
  const span = Math.min(50, omitted.length);
  const resumePointer =
    threadId && toMessageId
      ? `cat_cafe_get_thread_context(threadId="${threadId}", messageId="${toMessageId}", before=${span}, after=0)` +
        (omitted.length > span ? ' // range longer than 50: chain from the oldest returned messageId' : '')
      : undefined;

  return {
    omittedCount: omitted.length,
    timeRange,
    participants,
    keywords,
    retrievalHints: [fuzzyHint],
    ...(fromMessageId ? { fromMessageId } : {}),
    ...(toMessageId ? { toMessageId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(resumePointer ? { resumePointer } : {}),
  };
}

/** Format tombstone as compact context string (~40 tokens, +pointer when precise) */
export function formatTombstone(tombstone: ContextTombstone): string {
  const range = formatPromptTimeRange(tombstone.timeRange.from, tombstone.timeRange.to);
  const bounds =
    tombstone.fromMessageId && tombstone.toMessageId
      ? ` Range: ${tombstone.fromMessageId}..${tombstone.toMessageId}.`
      : '';
  const parts = [
    `[System: skipped ${tombstone.omittedCount} messages (${range}).`,
    `Participants: ${tombstone.participants.join(', ') || 'user'}.`,
    `Keywords: ${tombstone.keywords.join(', ') || 'N/A'}.${bounds}`,
    `Resume: ${[tombstone.resumePointer, ...tombstone.retrievalHints].filter(Boolean).join('; ')}]`,
  ];
  return parts.join(' ');
}

// --- Tool Payload Scrub ---

/**
 * F148: Scrub tool result payloads from non-terminal messages.
 * The last message's tool content is preserved verbatim.
 * Earlier messages with tool_result events get their content replaced with a digest line.
 */
export function scrubToolPayloads(messages: readonly StoredMessage[]): StoredMessage[] {
  if (messages.length === 0) return [];

  return messages.map((msg, i) => {
    // Last message: preserve verbatim
    if (i === messages.length - 1) return { ...msg };

    // Only scrub messages that have tool_result events
    if (!hasToolResult(msg)) return { ...msg };

    const toolLabel = msg.toolEvents?.find((e) => e.type === 'tool_result')?.label ?? 'tool';
    return {
      ...msg,
      content: `<tool_result truncated: ${toolLabel} executed>`,
    };
  });
}

// --- Phase C: Importance Scoring + Anchors ---

export interface ImportanceSignals {
  structural: number;
  positional: number;
  relevance: number;
}

export interface ScoredMessage {
  message: StoredMessage;
  score: number;
  signals: ImportanceSignals;
  isPrimacy: boolean;
}

/**
 * F148 Phase C: Score a single omitted message for importance.
 * Zero LLM cost — uses structural, positional, and keyword-relevance signals.
 */
export function scoreImportance(
  msg: StoredMessage,
  index: number,
  totalOmitted: number,
  queryTerms: string[],
): ScoredMessage {
  // Structural signals
  let structural = 0;
  if (/```[\s\S]*?```/.test(msg.content)) structural += 3; // code blocks
  if (msg.mentions.length > 0) structural += 2; // @-mentions
  if (msg.toolEvents && msg.toolEvents.length > 0) structural += 2; // tool events
  if (msg.content.length > 500) structural += 1; // substantial content

  // Positional signals
  let positional = 0;
  const isPrimacy = index === 0;
  if (isPrimacy) positional += 5; // thread opener

  // Relevance: count query term matches in content
  let relevance = 0;
  if (queryTerms.length > 0) {
    const lower = msg.content.toLowerCase();
    for (const term of queryTerms) {
      if (lower.includes(term)) relevance += 1;
    }
  }

  const signals: ImportanceSignals = { structural, positional, relevance };
  return { message: msg, score: structural + positional + relevance, signals, isPrimacy };
}

/**
 * F148 Phase C: Select top anchors from omitted messages.
 * Guarantees primacy anchor (index 0) is always included (AC-C3).
 * Returns anchors sorted by original index (chronological order).
 */
export function selectAnchors(
  omitted: readonly StoredMessage[],
  queryTerms: string[],
  maxAnchors = 3,
): ScoredMessage[] {
  if (omitted.length === 0 || maxAnchors <= 0) return [];

  const scored = omitted.map((msg, i) => scoreImportance(msg, i, omitted.length, queryTerms));
  const sorted = [...scored].sort((a, b) => b.score - a.score);

  // Take top N
  const selected = sorted.slice(0, maxAnchors);

  // Ensure primacy is included (AC-C3)
  const hasPrimacy = selected.some((s) => s.isPrimacy);
  if (!hasPrimacy && scored.length > 0) {
    const primacy = scored[0]; // index 0 = primacy
    selected.pop(); // remove lowest-scoring from selected
    selected.push(primacy);
  }

  // Sort by original index for chronological order in output
  const indexMap = new Map(omitted.map((m, i) => [m.id, i]));
  selected.sort((a, b) => (indexMap.get(a.message.id) ?? 0) - (indexMap.get(b.message.id) ?? 0));

  return selected;
}

/**
 * F148 Phase C: Format anchor messages as labeled context lines.
 */
export function formatAnchors(anchors: ScoredMessage[], truncateLimit: number): string[] {
  if (anchors.length === 0) return [];
  return anchors.map((a, i) => {
    const full = a.message.content;
    const truncated = full.length > truncateLimit;
    const content = truncated ? `${full.slice(0, truncateLimit)}...` : full;
    const speaker = a.message.source?.label || getSenderName(a.message.catId);
    const label = a.isPrimacy ? 'Thread opener' : `Anchor ${i + 1}/${anchors.length}`;
    // F301: a truncated anchor keeps an exact resume entry, so the full body is
    // one tool call away instead of a fuzzy re-read of the whole spilled range.
    const resume = truncated ? ` -> cat_cafe_get_message(messageId="${a.message.id}", mode="full")` : '';
    return `[${label} @${speaker}: ${a.message.id}] ${content}${resume}`;
  });
}

// --- F301 Phase 2: Context Manifest (per-invocation inline/spill ledger) ---

/**
 * F301: one spilled slice plus the call that recovers it.
 *
 * The manifest is a *record*, not a prompt section: it is written to SQLite
 * against the invocationId and never enters the model window. A later reader
 * (or an eval) can ask "what did invocation X inline, and what did it skip?"
 * without re-deriving it from the transcript.
 */
export interface ContextManifestSpill {
  kind: 'message_range';
  fromMessageId: string;
  toMessageId: string;
  count: number;
  /** True when a single get_thread_context call cannot return the whole range. */
  requiresChaining: boolean;
  /** Executable resume call — arguments, not prose. */
  expand: { tool: 'cat_cafe_get_thread_context'; args: Record<string, string | number> };
  /**
   * Why this range is not in the window.
   * - `omitted`: the smart-window cut it (tombstone territory).
   * - `burst_trim`: budget pressure shrank the burst tail; older burst heads
   *   fall out here and the tombstone never mentions them (F301 telemetry).
   */
  reason?: 'omitted' | 'burst_trim';
  /**
   * True only when the prompt actually carried a resume pointer for this range.
   * A tombstone dropped by budget pressure leaves `pointerShown: false` — such
   * spills must NOT count toward adoption, or the rate reads as "the model
   * ignored a pointer it never saw".
   */
  pointerShown: boolean;
}

export interface ContextManifest {
  v: 1;
  threadId: string;
  inline: {
    burst: { count: number; fromMessageId?: string; toMessageId?: string };
    anchors: Array<{ messageId: string; reason: 'thread_opener' | 'scored'; chars: number }>;
    pointers: Array<{ kind: 'doc' | 'thread'; id: string }>;
  };
  spill: ContextManifestSpill[];
}

export interface ContextManifestInput {
  threadId: string;
  burst: readonly StoredMessage[];
  omitted: readonly StoredMessage[];
  anchors: readonly ScoredMessage[];
  /** Content-free coordinates of recalled evidence (never candidate bodies). */
  pointers?: ReadonlyArray<{ kind: 'doc' | 'thread'; id: string }> | undefined;
  maxPointers?: number | undefined;
  /**
   * Burst messages dropped by budget trimming (oldest-first prefix of `burst`).
   * They are neither inline nor in `omitted`, so without this the ledger would
   * silently lose them — the exact blind spot the manifest exists to expose.
   */
  droppedBurst?: readonly StoredMessage[] | undefined;
  /** Whether the prompt actually showed the tombstone's resume pointer. */
  pointerShown?: boolean | undefined;
}

/**
 * F301: derive the ledger from what the assembler already computed.
 * Pure — no IO, no tokenizer. Cost is derivable from `count` + `chars`, so the
 * manifest stores addresses and boundaries only.
 */
export function buildContextManifest(input: ContextManifestInput): ContextManifest {
  const { burst, omitted, anchors, threadId } = input;
  const pointerShown = input.pointerShown !== false;

  const toSpill = (
    messages: readonly StoredMessage[],
    reason: 'omitted' | 'burst_trim',
    rangePointerShown: boolean,
  ): ContextManifestSpill | null => {
    if (messages.length === 0) return null;
    const fromMessageId = messages[0].id;
    const toMessageId = messages[messages.length - 1].id;
    const before = Math.min(50, messages.length);
    return {
      kind: 'message_range',
      fromMessageId,
      toMessageId,
      count: messages.length,
      requiresChaining: messages.length > before,
      expand: {
        tool: 'cat_cafe_get_thread_context',
        args: { threadId, messageId: toMessageId, before, after: 0 },
      },
      reason,
      pointerShown: rangePointerShown,
    };
  };

  const spill = [
    toSpill(omitted, 'omitted', pointerShown),
    // No tombstone line ever describes a trimmed burst head, so this range is
    // recorded with pointerShown:false — factual, but excluded from adoption.
    toSpill(input.droppedBurst ?? [], 'burst_trim', false),
  ].filter((entry): entry is ContextManifestSpill => entry !== null);

  return {
    v: 1,
    threadId,
    inline: {
      burst: {
        count: burst.length,
        ...(burst.length > 0 ? { fromMessageId: burst[0].id, toMessageId: burst[burst.length - 1].id } : {}),
      },
      anchors: anchors.map((anchor) => ({
        messageId: anchor.message.id,
        reason: anchor.isPrimacy ? ('thread_opener' as const) : ('scored' as const),
        chars: anchor.message.content.length,
      })),
      pointers: (input.pointers ?? []).slice(0, input.maxPointers ?? 5),
    },
    spill,
  };
}

// --- Evidence Recall ---

/** Minimal interface for evidence store search — matches IEvidenceStore.search signature */
interface EvidenceSearchable {
  search(
    query: string,
    options?: Record<string, unknown>,
  ): Promise<
    Array<{
      title: string;
      summary?: string;
      anchor: string;
      sourcePath?: string;
      kind?: string;
    }>
  >;
}

export type RecalledEvidenceCandidate = PushRecallPresentation['candidates'][number];

export interface RecallEvidenceResult {
  query: string;
  /**
   * F296 AC-A1: content-free coordinates only (anchor / rank / sourcePath /
   * docKind). Titles and summaries are dropped at the producer so no consumer
   * can inject heuristic candidate bodies into a model-facing prompt.
   */
  candidates: RecalledEvidenceCandidate[];
  /**
   * F302 A-2: how long the store actually took. Measured inside the try, so a
   * timeout records the timeout budget rather than `0` — the tail latency is
   * the thing worth watching here, and `0` would erase it.
   */
  durationMs?: number;
  /**
   * `false` when the recall threw or timed out. `undefined` means not attempted
   * (no store configured, or the query was empty) — never recorded as a failure.
   */
  ok?: boolean;
}

/**
 * F296 AC-A1: the only model-facing rendering of a heuristic recall hit.
 * Content-free: it states that history exists and how to drill it, never what
 * the candidates say.
 */
export function formatRecallPointer(input: { label: string; candidateCount: number }): string {
  return [
    `[${input.label} — pointer only]`,
    `${input.candidateCount} 条启发式候选未展开正文（未经当前适用性校验，不构成真相源）。`,
    '需要时自行检索：cat_cafe_search_evidence(mode="hybrid") 或 cat_cafe_graph_resolve(anchor)。',
    `[/${input.label}]`,
  ].join('\n');
}

/**
 * F263: Strip structural envelope blocks that carry no semantic signal for
 * evidence search queries. Without this, raw `.slice(0, 300)` on messages
 * with long L0/navigation/history prefixes captures only metadata,
 * causing push-recall to miss decision-bearing content in the tail.
 *
 * Stripping targets (well-delimited, stable across format revisions):
 *   - `[导航]...[/导航]` navigation blocks
 *   - `[对话历史...[/对话历史]` conversation history blocks
 *   - A leading `> L0 Staging Layer` block through its typed separator
 *   - Single-line metadata (`Identity:`, `📨`, `---`, `[System: ...]`)
 */
export function stripStructuralEnvelope(raw: string): string {
  const withoutL0Staging = stripTypedL0Staging(raw);
  const stripped = withoutL0Staging
    // Block-delimited sections (navigation, conversation history)
    .replace(/\[导航\][\s\S]*?\[\/导航\]/g, '')
    .replace(/\[对话历史[^\]]*\][\s\S]*?\[\/对话历史\]/g, '')
    // Single-line typed metadata patterns. Generic blockquotes are user semantics.
    .replace(/^\[System:.*\]$/gm, '')
    .replace(/^Identity:.*$/gm, '')
    .replace(/^📨.*$/gm, '')
    .replace(/^---+$/gm, '');
  if (stripped === raw) return raw;
  return stripped.replace(/\n{3,}/g, '\n\n').trim();
}

function stripTypedL0Staging(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().length > 0);
  if (start < 0 || !/^>\s*L0 Staging Layer\b/.test(lines[start] ?? '')) return raw;

  const typedSeparator = lines.findIndex((line, index) => index > start && /^---+$/.test(line.trim()));
  if (typedSeparator >= 0) {
    return [...lines.slice(0, start), ...lines.slice(typedSeparator + 1)].join('\n');
  }

  let end = start;
  while (end + 1 < lines.length && /^>/.test(lines[end + 1] ?? '')) end += 1;
  return [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
}

/**
 * F148: Best-effort evidence recall for cold-mention context.
 * Composite query from thread title + current message + recent messages.
 * Configurable timeout, fail-open (returns [] on any error).
 */
export async function recallEvidenceWithProvenance(
  evidenceStore: EvidenceSearchable | undefined,
  threadTitle: string,
  currentUserMessage: string,
  recentMessages: readonly StoredMessage[],
  config: HierarchicalContextConfig,
): Promise<RecallEvidenceResult> {
  if (!evidenceStore) return { query: '', candidates: [] };
  const startedAt = performance.now();

  try {
    // Build composite query from thread title + current message + recent non-system msgs.
    // F263: strip structural envelope (navigation/history/staging blocks) before slicing
    // to ensure semantic content is captured even when the message starts with long metadata.
    const recentContent = recentMessages
      .filter((m) => m.content.length > 0)
      .slice(-2)
      .map((m) => stripStructuralEnvelope(m.content).slice(0, 200))
      .join(' ');
    const compositeQuery = [threadTitle, stripStructuralEnvelope(currentUserMessage).slice(0, 300), recentContent]
      .filter(Boolean)
      .join(' ')
      .trim();

    if (!compositeQuery) return { query: '', candidates: [] };

    // Race with timeout
    const searchPromise = evidenceStore.search(compositeQuery, { mode: 'hybrid' });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('evidence recall timeout')), config.evidenceRecallTimeoutMs),
    );

    const hits = await Promise.race([searchPromise, timeoutPromise]);
    return {
      query: compositeQuery,
      // F296 AC-A1: hit.title / hit.summary are deliberately dropped here.
      candidates: hits.slice(0, config.maxEvidenceHits).map((hit, rank) => ({
        anchor: hit.anchor,
        rank,
        ...(hit.sourcePath ? { sourcePath: hit.sourcePath } : {}),
        ...(hit.kind ? { docKind: hit.kind } : {}),
      })),
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      ok: true,
    };
  } catch {
    // Fail-open: timeout or any error → return empty
    return {
      query: '',
      candidates: [],
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      ok: false,
    };
  }
}
