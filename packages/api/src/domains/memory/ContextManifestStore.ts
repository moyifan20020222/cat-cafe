/**
 * F301 Phase 2 — ContextManifestStore (SQLite-backed, queryable).
 *
 * Records what each invocation inlined into its window and what it spilled.
 * This is a *ledger*, not a prompt surface: the manifest never re-enters the
 * model window (the prompt keeps one compact pointer line). Making it queryable
 * is the point — an eval or a debugger can ask "what did invocation X skip?"
 * with SQL instead of re-deriving it from the transcript.
 *
 * Lives beside `event_memory` in the same SQLite file so a JOIN over
 * (invocationId, threadId) stays possible without a second database.
 *
 * F301 Step 4 adds the other half of the story: `context_spill_hits` records
 * every windowed thread read (a `get_thread_context` call carrying messageId),
 * which is the only call shape that can follow a spill pointer. Joining the two
 * tables yields an adoption rate — see `getSpillAdoption`. That rate is a
 * CORRELATION proxy, not proof the model followed our pointer, so it is only
 * safe for two judgments: "the pointer is dead" and "we spilled too much".
 */

import Database from 'better-sqlite3';
import type { ContextManifest } from '../cats/services/agents/routing/context-transport.js';

export interface ContextManifestRecord {
  invocationId: string;
  threadId: string;
  catId: string;
  createdAt: number;
  manifest: ContextManifest;
}

export interface PutContextManifestInput {
  invocationId: string;
  threadId: string;
  catId: string;
  manifest: ContextManifest;
  createdAt?: number;
}

export interface IContextManifestStore {
  initialize(): Promise<void>;
  /** Idempotent on invocationId — a retried invocation overwrites its own row. */
  put(input: PutContextManifestInput): void;
  get(invocationId: string): ContextManifestRecord | null;
  /** Newest-first, for thread-level inspection. */
  listByThread(threadId: string, limit?: number): ContextManifestRecord[];
  /**
   * F301 telemetry: record that an invocation performed a *windowed* thread read
   * (`get_thread_context` with a messageId), i.e. the only call shape that can
   * follow a spill pointer. Correlation only — a matching read is not proof the
   * model was following our pointer, so this feeds rates, never causality.
   */
  recordSpillHit(input: SpillHitInput): void;
  /** Aggregate spill adoption over a time window (manifests ⋈ hits). */
  getSpillAdoption(window: SpillAdoptionWindow): SpillAdoptionRollup;
  health(): boolean;
}

export interface SpillHitInput {
  invocationId: string;
  /** Thread the *hit* read belongs to (may differ from the manifest thread). */
  threadId: string;
  messageId: string;
  before?: number | undefined;
  after?: number | undefined;
  /** `not_found` means the pointer was followed but led nowhere — worse than ignored. */
  outcome: 'ok' | 'not_found';
  at?: number | undefined;
}

export interface SpillAdoptionWindow {
  windowStartMs: number;
  windowEndMs: number;
  /** Safety cap on manifests scanned (newest first). Default 2000. */
  limit?: number | undefined;
}

export interface SpillAdoptionRollup {
  window: { startMs: number; endMs: number };
  /** Invocations whose manifest contains at least one spilled range. */
  invocationsWithSpill: number;
  /** …of which the prompt actually showed a resume pointer (the real denominator). */
  invocationsWithVisiblePointer: number;
  /** Followed the pointer verbatim: same thread, `messageId === spill.toMessageId`. */
  exactPointerFollows: number;
  /** Paged inside the spilled range but not from its right edge. */
  inRangeFollows: number;
  /** Read the manifest's thread somewhere outside every spilled range. */
  unrelatedThreadReads: number;
  /** `not_found` attempts on a visible pointer target. */
  failedPointerAttempts: number;
  /** Window reads whose invocation has no manifest (wiring signal, not a rate). */
  orphanHits: number;
  /** exactPointerFollows / invocationsWithVisiblePointer (0 when denominator 0). */
  pointerAdoptionRate: number;
  /** (exact + inRange) / invocationsWithVisiblePointer. */
  rangeAdoptionRate: number;
}

interface Row {
  invocationId: string;
  threadId: string;
  catId: string;
  createdAt: number;
  manifest: string;
}

export class ContextManifestStore implements IContextManifestStore {
  private readonly dbPath: string;
  private db: InstanceType<typeof Database> | undefined;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  async initialize(): Promise<void> {
    const db = new Database(this.dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    db.exec(`
      CREATE TABLE IF NOT EXISTS context_manifests (
        invocationId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        catId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        manifest TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ctxmanifest_thread ON context_manifests(threadId, createdAt);
      CREATE INDEX IF NOT EXISTS idx_ctxmanifest_created ON context_manifests(createdAt);
      -- F301 telemetry: one row per windowed thread read (a get_thread_context
      -- call carrying messageId). Joined to context_manifests by invocationId.
      CREATE TABLE IF NOT EXISTS context_spill_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invocationId TEXT NOT NULL,
        threadId TEXT NOT NULL,
        messageId TEXT NOT NULL,
        beforeN INTEGER,
        afterN INTEGER,
        outcome TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spillhit_inv ON context_spill_hits(invocationId);
      CREATE INDEX IF NOT EXISTS idx_spillhit_at ON context_spill_hits(at);
    `);
    this.db = db;
  }

  private ensureOpen(): InstanceType<typeof Database> {
    if (!this.db) throw new Error('ContextManifestStore not initialized — call initialize() first');
    return this.db;
  }

  put(input: PutContextManifestInput): void {
    if (!input.invocationId) throw new Error('ContextManifestStore.put: invocationId is required');
    const db = this.ensureOpen();
    db.prepare(
      `INSERT INTO context_manifests (invocationId, threadId, catId, createdAt, manifest)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(invocationId) DO UPDATE SET
         threadId = excluded.threadId,
         catId = excluded.catId,
         createdAt = excluded.createdAt,
         manifest = excluded.manifest`,
    ).run(
      input.invocationId,
      input.threadId,
      input.catId,
      input.createdAt ?? Date.now(),
      JSON.stringify(input.manifest),
    );
  }

  get(invocationId: string): ContextManifestRecord | null {
    const row = this.ensureOpen()
      .prepare(`SELECT invocationId, threadId, catId, createdAt, manifest FROM context_manifests WHERE invocationId = ?`)
      .get(invocationId) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  listByThread(threadId: string, limit = 20): ContextManifestRecord[] {
    const rows = this.ensureOpen()
      .prepare(
        `SELECT invocationId, threadId, catId, createdAt, manifest
           FROM context_manifests WHERE threadId = ? ORDER BY createdAt DESC LIMIT ?`,
      )
      .all(threadId, Math.max(1, Math.min(200, limit))) as Row[];
    return rows.map(toRecord);
  }

  health(): boolean {
    try {
      this.ensureOpen().prepare('SELECT 1').get();
      return true;
    } catch {
      return false;
    }
  }

  recordSpillHit(input: SpillHitInput): void {
    if (!input.invocationId || !input.messageId) return;
    this.ensureOpen()
      .prepare(
        `INSERT INTO context_spill_hits (invocationId, threadId, messageId, beforeN, afterN, outcome, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.invocationId,
        input.threadId,
        input.messageId,
        input.before ?? null,
        input.after ?? null,
        input.outcome,
        input.at ?? Date.now(),
      );
  }

  getSpillAdoption(window: SpillAdoptionWindow): SpillAdoptionRollup {
    const db = this.ensureOpen();
    const limit = Math.max(1, Math.min(10_000, window.limit ?? 2000));
    const rows = db
      .prepare(
        `SELECT m.invocationId AS invocationId,
                m.threadId AS manifestThreadId,
                m.manifest AS manifest,
                h.messageId AS hitMessageId,
                h.threadId AS hitThreadId,
                h.outcome AS hitOutcome
           FROM (SELECT invocationId, threadId, manifest, createdAt
                   FROM context_manifests
                  WHERE createdAt >= ? AND createdAt < ?
                  ORDER BY createdAt DESC
                  LIMIT ?) m
           LEFT JOIN context_spill_hits h ON h.invocationId = m.invocationId
          ORDER BY m.createdAt ASC`,
      )
      .all(window.windowStartMs, window.windowEndMs, limit) as AdoptionRow[];

    const byInvocation = new Map<string, InvocationAggregate>();
    for (const row of rows) {
      let entry = byInvocation.get(row.invocationId);
      if (!entry) {
        entry = { threadId: row.manifestThreadId, manifest: null, hits: [] };
        try {
          entry.manifest = JSON.parse(row.manifest) as ContextManifest;
        } catch {
          entry.manifest = null; // corrupt row: counted as a spill-less invocation
        }
        byInvocation.set(row.invocationId, entry);
      }
      if (row.hitMessageId) {
        entry.hits.push({ messageId: row.hitMessageId, threadId: row.hitThreadId, outcome: row.hitOutcome });
      }
    }

    let invocationsWithSpill = 0;
    let invocationsWithVisiblePointer = 0;
    let exactPointerFollows = 0;
    let inRangeFollows = 0;
    let unrelatedThreadReads = 0;
    let failedPointerAttempts = 0;

    for (const entry of byInvocation.values()) {
      const spills = entry.manifest?.spill ?? [];
      if (spills.length === 0) continue;
      invocationsWithSpill++;

      // "Unrelated" means the read landed outside EVERY spilled range — a hidden
      // (pointerShown:false) range still occupies real address space, so a read
      // inside it is not an unrelated read, it is just not measurable adoption.
      let unrelated = false;
      for (const hit of entry.hits) {
        if (hit.threadId !== entry.threadId) continue;
        // Message IDs are sortable (lexicographic === insertion order), so a
        // string compare is a valid range test for ranges built from real rows.
        const insideAnyRange = spills.some(
          (spill) => hit.messageId >= spill.fromMessageId && hit.messageId <= spill.toMessageId,
        );
        if (!insideAnyRange) unrelated = true;
      }
      if (unrelated) unrelatedThreadReads++;

      // Only ranges whose pointer actually reached the prompt are measurable.
      const visible = spills.filter((spill) => spill.pointerShown !== false);
      if (visible.length === 0) continue;
      invocationsWithVisiblePointer++;

      let exact = false;
      let inRange = false;
      for (const hit of entry.hits) {
        if (hit.threadId !== entry.threadId) continue;
        const target = visible.find((spill) => hit.messageId === spill.toMessageId);
        if (target) {
          exact = true;
          if (hit.outcome === 'not_found') failedPointerAttempts++;
          continue;
        }
        if (visible.some((spill) => hit.messageId >= spill.fromMessageId && hit.messageId <= spill.toMessageId)) {
          inRange = true;
        }
      }

      if (exact) exactPointerFollows++;
      else if (inRange) inRangeFollows++;
    }

    const orphanRow = db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM context_spill_hits h
           LEFT JOIN context_manifests m ON m.invocationId = h.invocationId
          WHERE h.at >= ? AND h.at < ? AND m.invocationId IS NULL`,
      )
      .get(window.windowStartMs, window.windowEndMs) as { n: number } | undefined;

    const denominator = invocationsWithVisiblePointer;
    return {
      window: { startMs: window.windowStartMs, endMs: window.windowEndMs },
      invocationsWithSpill,
      invocationsWithVisiblePointer,
      exactPointerFollows,
      inRangeFollows,
      unrelatedThreadReads,
      failedPointerAttempts,
      orphanHits: orphanRow?.n ?? 0,
      pointerAdoptionRate: denominator > 0 ? round4(exactPointerFollows / denominator) : 0,
      rangeAdoptionRate: denominator > 0 ? round4((exactPointerFollows + inRangeFollows) / denominator) : 0,
    };
  }
}

function toRecord(row: Row): ContextManifestRecord {
  return {
    invocationId: row.invocationId,
    threadId: row.threadId,
    catId: row.catId,
    createdAt: row.createdAt,
    manifest: JSON.parse(row.manifest) as ContextManifest,
  };
}

interface AdoptionRow {
  invocationId: string;
  manifestThreadId: string;
  manifest: string;
  hitMessageId: string | null;
  hitThreadId: string | null;
  hitOutcome: string | null;
}

interface InvocationAggregate {
  threadId: string;
  manifest: ContextManifest | null;
  hits: Array<{ messageId: string; threadId: string | null; outcome: string | null }>;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
