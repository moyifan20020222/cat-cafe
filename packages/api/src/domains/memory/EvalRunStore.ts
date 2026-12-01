/**
 * F302 Phase A — EvalRunStore (SQLite-backed run ledger).
 *
 * One row per invocation: what it cost, how long it took, which tools it
 * called, and how it ended. This is the *descriptive* plane only — it answers
 * "what happened", never "was it good" (that stays with the F192 eval domains,
 * Signal ≠ Truth).
 *
 * Two design constraints inherited from the repo's house rules:
 *
 * 1. **No second source of truth** (LL-099). A run row is a rebuildable
 *    projection of the canonical transcript, which is why every row carries
 *    `derivedFrom`: the session id + eventNo range it was built from. Nothing
 *    here is authoritative — delete the table and the backfill can rebuild it.
 *
 * 2. **No body text.** `eval_run_tools` stores `resultChars` and
 *    `resultEventNo` instead of the tool's return payload; reading the body
 *    goes back through the transcript with existing permissions. Prompts are
 *    reduced to a sha256 fingerprint — enough to answer "were these two turns
 *    the same input", impossible to invert.
 *
 * Lives in the same `event-memory.sqlite` file as F301's ledger so runs,
 * manifests and spill hits stay JOIN-able without a second database.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';

/** Terminal statuses mirror `InvocationFinalStatus` without importing the domain types. */
export type EvalRunStatus = 'running' | 'succeeded' | 'failed' | 'canceled' | 'canceled_by_user';

export type EvalRunTerminalStatus = Exclude<EvalRunStatus, 'running'>;

export interface EvalRunUsage {
  /** CLI-reported wall time; separate from the host's end-to-end run duration. */
  providerDurationMs?: number;
  /** CLI-reported aggregate model API time, when exposed by the provider. */
  providerApiDurationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  numTurns?: number;
  contextFillTokens?: number;
}

/**
 * Addresses the row was derived from. Absent members are `null`, not `0` —
 * "we could not read the transcript range" must stay distinguishable from
 * "the range was empty".
 */
export interface EvalRunDerivedFrom {
  transcript?: {
    sessionId: string;
    fromEventNo?: number;
    toEventNo?: number;
    /**
     * How the terminal state was established. Only the offline backfill writes
     * this: the transcript proves *that* a run ended, but not always *why*.
     * `incomplete` means the stream ended without a `done` event — a crashed
     * process, never "still running", because backfill only reads sealed
     * sessions.
     */
    statusBasis?: 'done' | 'error' | 'incomplete';
    /** epoch ms of the rebuild, so a backfilled row is never mistaken for an observed one. */
    backfilledAt?: number;
  };
  invocationRecord?: string;
  manifest?: string;
}

export interface StartEvalRunInput {
  /** = the per-cat execution invocationId (registry-issued). */
  runId: string;
  /**
   * The *request-level* invocationId this run belongs to. One user turn can
   * start several cats, so N rows share one parent. Terminal writes locate
   * rows by this column — the registry id and the record id are different
   * identifier spaces and must never be compared.
   */
  parentInvocationId?: string | null;
  threadId: string;
  sessionId?: string | null;
  catId: string;
  provider?: string | null;
  model?: string | null;
  startedAt: number;
  /** sha256 over the assembled prompt; null when not computed. */
  promptFingerprint?: string | null;
  /** Experiment arm. `baseline` in production, a variant id in an experiment. */
  variantId?: string | null;
  contextManifestId?: string | null;
  derivedFrom?: EvalRunDerivedFrom;
}

export interface FinalizeEvalRunInput {
  runId: string;
  /** Omit to leave the current status untouched (e.g. a later usage-only patch). */
  status?: EvalRunTerminalStatus;
  endedAt?: number;
  durationMs?: number;
  terminalReason?: string | null;
  /** Provider-reported time; `null` when the provider does not tell us. */
  apiDurationMs?: number | null;
  firstTokenMs?: number | null;
  usage?: EvalRunUsage | null;
  /**
   * Logical session the run belongs to. Usually unknown when the row is opened
   * (the session record is resolved later in the invocation), so it is written
   * by a second patch once known — without it the transcript cannot be found
   * and tool backfill has nothing to scan.
   */
  sessionId?: string | null;
  toolCallCount?: number;
  toolErrorCount?: number;
  toolWallMs?: number;
  contextSignals?: Record<string, unknown> | null;
  outcomeRef?: string | null;
  /**
   * Merged into the row's existing provenance rather than replacing it — a
   * backfill adds the transcript range it read, and the invocation-record
   * pointer written at open time must survive that.
   */
  derivedFrom?: EvalRunDerivedFrom;
}

/**
 * Two kinds of "tool" share this table, and they are discovered by different
 * mechanisms:
 *
 * - `context`: what the router called to *build* the prompt (thread memory,
 *   evidence recall). Measured inline by the assembler.
 * - `execution`: what the agent called *during* the turn. Recovered after the
 *   fact by scanning the transcript.
 *
 * They must not share a seq space, or a context call and a tool call would
 * collide on the primary key. `index` is phase-local; the store offsets it.
 */
export type EvalRunToolPhase = 'context' | 'execution';

export const TOOL_SEQ_BASE: Record<EvalRunToolPhase, number> = {
  context: 0,
  execution: 1000,
};

export interface EvalRunToolInput {
  /** 0-based position within its phase. Stored seq = TOOL_SEQ_BASE[phase] + index. */
  index: number;
  /** Defaults to `execution`; only the context assembler writes `context`. */
  phase?: EvalRunToolPhase;
  name: string;
  ms?: number | null;
  ok: boolean;
  exitCode?: number | null;
  argsHash?: string | null;
  resultChars?: number | null;
  resultEventNo?: number | null;
  /**
   * How many usable items came back. For context calls this is the thing that
   * matters (sessions folded in, evidence candidates); for execution tools it
   * stays null — a CLI tool's "hits" is not a meaningful quantity.
   */
  hits?: number | null;
}

/**
 * Close every still-open run under one request-level invocation.
 * Rows already terminal are left untouched: a retried close must not stretch
 * `durationMs` or flip a succeeded run to failed.
 */
export interface FinalizeEvalRunsByParentInput {
  parentInvocationId: string;
  /** Narrow to one cat. Omit to close whatever is still open. */
  catId?: string | undefined;
  status: EvalRunTerminalStatus;
  endedAt: number;
  terminalReason?: string | null;
  usage?: EvalRunUsage | null;
}

export interface EvalRunToolRecord {
  runId: string;
  seq: number;
  phase: EvalRunToolPhase;
  /** seq with the phase base removed — what the writer passed in. */
  index: number;
  name: string;
  ms: number | null;
  ok: boolean;
  exitCode: number | null;
  argsHash: string | null;
  resultChars: number | null;
  resultEventNo: number | null;
  hits: number | null;
}

export interface EvalRunRecord {
  runId: string;
  parentInvocationId: string | null;
  threadId: string;
  sessionId: string | null;
  catId: string;
  provider: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  apiDurationMs: number | null;
  firstTokenMs: number | null;
  status: EvalRunStatus;
  terminalReason: string | null;
  usage: EvalRunUsage | null;
  toolCallCount: number;
  toolErrorCount: number;
  toolWallMs: number;
  contextManifestId: string | null;
  contextSignals: Record<string, unknown> | null;
  outcomeRef: string | null;
  promptFingerprint: string | null;
  variantId: string | null;
  derivedFrom: EvalRunDerivedFrom;
  builtAt: number;
}

export interface ListEvalRunsFilter {
  catId?: string;
  status?: EvalRunStatus | EvalRunStatus[];
  since?: number;
  until?: number;
  variantId?: string;
  /** Model id as recorded by the provider (e.g. `claude-opus-4-6`). */
  model?: string;
  limit?: number;
}

export interface IEvalRunStore {
  initialize(): Promise<void>;
  /** Idempotent: a retried invocation must not create a second row. */
  startRun(input: StartEvalRunInput): void;
  /** Idempotent: re-finalizing the same run yields the same row. */
  finalizeRun(input: FinalizeEvalRunInput): void;
  /**
   * Close all open runs belonging to one request. Returns the number of rows
   * actually transitioned — `0` is a legitimate answer (nothing was open) and
   * the only way to notice a parent/child identifier mismatch.
   */
  finalizeRunsByParent(input: FinalizeEvalRunsByParentInput): number;
  recordTools(runId: string, tools: readonly EvalRunToolInput[]): void;
  getRun(runId: string): EvalRunRecord | null;
  getTools(runId: string): EvalRunToolRecord[];
  /**
   * Every row opened by one request. Used by the terminal write to locate the
   * per-cat rows it has to close and backfill — the caller knows the request id,
   * never the per-cat ids.
   */
  getRunsByParent(parentInvocationId: string): EvalRunRecord[];
  listRuns(filter?: ListEvalRunsFilter): EvalRunRecord[];
  /**
   * Bounded read for aggregate views. `listRuns` caps at 1000 because it feeds a
   * table; a dashboard needs the whole window to compute a percentile, so the
   * cap here is a separate, much larger number and the caller is told when it
   * was hit (`truncated`) instead of silently averaging a truncated sample.
   */
  scanRuns(filter?: ListEvalRunsFilter, cap?: number): EvalRunRecord[];
  health(): boolean;
}

interface RunRow {
  runId: string;
  parentInvocationId: string | null;
  threadId: string;
  sessionId: string | null;
  catId: string;
  provider: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  apiDurationMs: number | null;
  firstTokenMs: number | null;
  status: string;
  terminalReason: string | null;
  usage: string | null;
  toolCallCount: number | null;
  toolErrorCount: number | null;
  toolWallMs: number | null;
  contextManifestId: string | null;
  contextSignals: string | null;
  outcomeRef: string | null;
  promptFingerprint: string | null;
  variantId: string | null;
  derivedFrom: string;
  builtAt: number;
}

interface ToolRow {
  runId: string;
  seq: number;
  phase: string;
  name: string;
  ms: number | null;
  ok: number;
  exitCode: number | null;
  argsHash: string | null;
  resultChars: number | null;
  resultEventNo: number | null;
  hits: number | null;
}

export class EvalRunStore implements IEvalRunStore {
  private readonly dbPath: string;
  /**
   * Read-only mode exists for the backfill verifier: a `--verify` run must not
   * create the database, must not migrate the schema, and must not be able to
   * write even by accident. Watching a ledger and mutating it are different
   * jobs, and the CLI that checks AC-A3 should only be able to do the first.
   */
  private readonly readonlyMode: boolean;
  private db: InstanceType<typeof Database> | undefined;

  constructor(dbPath: string, options: { readonly?: boolean } = {}) {
    this.dbPath = dbPath;
    this.readonlyMode = options.readonly === true;
  }

  async initialize(): Promise<void> {
    if (this.readonlyMode) {
      // A missing file is a legitimate answer: "no ledger yet, every row is a
      // hole". Creating it here would turn a check into a mutation.
      if (!existsSync(this.dbPath)) return;
      const db = new Database(this.dbPath, { readonly: true });
      db.pragma('busy_timeout = 5000');
      // A ledger written before this feature exists as a file but has no run
      // tables. Treat that as "no rows" instead of letting every read throw
      // SQLITE_ERROR: the callers (case freeze, backfill --verify) already
      // handle emptiness, and wrapping each query would just spread the same
      // try/catch around. A real schema mismatch still surfaces as an error.
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('eval_runs', 'eval_run_tools')")
        .all() as Array<{ name: string }>;
      if (tables.length < 2) {
        db.close();
        return;
      }
      this.db = db;
      return;
    }
    const db = new Database(this.dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    db.exec(`
      CREATE TABLE IF NOT EXISTS eval_runs (
        runId TEXT PRIMARY KEY,
        parentInvocationId TEXT,
        threadId TEXT NOT NULL,
        sessionId TEXT,
        catId TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        startedAt INTEGER NOT NULL,
        endedAt INTEGER,
        durationMs INTEGER,
        apiDurationMs INTEGER,
        firstTokenMs INTEGER,
        status TEXT NOT NULL,
        terminalReason TEXT,
        usage TEXT,
        toolCallCount INTEGER NOT NULL DEFAULT 0,
        toolErrorCount INTEGER NOT NULL DEFAULT 0,
        toolWallMs INTEGER NOT NULL DEFAULT 0,
        contextManifestId TEXT,
        contextSignals TEXT,
        outcomeRef TEXT,
        promptFingerprint TEXT,
        variantId TEXT,
        derivedFrom TEXT NOT NULL,
        builtAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evalruns_started ON eval_runs(startedAt);
      CREATE INDEX IF NOT EXISTS idx_evalruns_cat_started ON eval_runs(catId, startedAt);
      CREATE INDEX IF NOT EXISTS idx_evalruns_status_started ON eval_runs(status, startedAt);

      -- One row per tool call. The return payload is deliberately absent:
      -- only its size and the transcript pointer that can fetch it.
      CREATE TABLE IF NOT EXISTS eval_run_tools (
        runId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        phase TEXT NOT NULL DEFAULT 'execution',
        name TEXT NOT NULL,
        ms INTEGER,
        ok INTEGER NOT NULL,
        exitCode INTEGER,
        argsHash TEXT,
        resultChars INTEGER,
        resultEventNo INTEGER,
        hits INTEGER,
        PRIMARY KEY (runId, seq)
      );
    `);
    // Migration: tables created before the phase split have no column for it.
    // The table was never written to before this change, so the default is a
    // truthful backfill rather than a guess.
    const toolColumns = db.prepare('PRAGMA table_info(eval_run_tools)').all() as Array<{ name?: string }>;
    if (!toolColumns.some((column) => column.name === 'phase')) {
      db.exec("ALTER TABLE eval_run_tools ADD COLUMN phase TEXT NOT NULL DEFAULT 'execution'");
    }
    if (!toolColumns.some((column) => column.name === 'hits')) {
      db.exec('ALTER TABLE eval_run_tools ADD COLUMN hits INTEGER');
    }
    // Migration: tables created before the parent pointer existed have no
    // column for it. Without this the terminal write silently matches 0 rows,
    // which is exactly the failure this column was added to make visible.
    const columns = db.prepare('PRAGMA table_info(eval_runs)').all() as Array<{ name?: string }>;
    if (!columns.some((column) => column.name === 'parentInvocationId')) {
      db.exec('ALTER TABLE eval_runs ADD COLUMN parentInvocationId TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_evalruns_parent ON eval_runs(parentInvocationId)');
    this.db = db;
  }

  private ensureOpen(): InstanceType<typeof Database> {
    if (!this.db) throw new Error('EvalRunStore not initialized — call initialize() first');
    return this.db;
  }

  /** Reads tolerate an absent database (read-only mode, empty ledger); writes do not. */
  private readable(): InstanceType<typeof Database> | undefined {
    return this.db;
  }

  private assertWritable(): InstanceType<typeof Database> {
    if (this.readonlyMode) throw new Error('EvalRunStore is read-only');
    return this.ensureOpen();
  }

  startRun(input: StartEvalRunInput): void {
    if (!input.runId) throw new Error('EvalRunStore.startRun: runId is required');
    if (!input.threadId) throw new Error('EvalRunStore.startRun: threadId is required');
    if (!input.catId) throw new Error('EvalRunStore.startRun: catId is required');
    this.assertWritable()
      .prepare(
        `INSERT INTO eval_runs (
           runId, parentInvocationId, threadId, sessionId, catId, provider, model,
           startedAt, status, contextManifestId, promptFingerprint, variantId,
           derivedFrom, builtAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
         ON CONFLICT(runId) DO NOTHING`,
      )
      .run(
        input.runId,
        input.parentInvocationId ?? null,
        input.threadId,
        input.sessionId ?? null,
        input.catId,
        input.provider ?? null,
        input.model ?? null,
        input.startedAt,
        input.contextManifestId ?? null,
        input.promptFingerprint ?? null,
        input.variantId ?? null,
        JSON.stringify(input.derivedFrom ?? {}),
        Date.now(),
      );
  }

  /**
   * Partial update: only columns whose key is present are written. This is what
   * makes multi-point finalization safe — the invocation can close the row with
   * status + wall-clock, and QueueProcessor can later add authoritative usage
   * without zeroing what the first writer already knew.
   */
  finalizeRun(input: FinalizeEvalRunInput): void {
    if (!input.runId) throw new Error('EvalRunStore.finalizeRun: runId is required');
    const db = this.assertWritable();
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null): void => {
      sets.push(`${column} = ?`);
      params.push(value);
    };

    // Table-driven on purpose: a dozen `if (x !== undefined)` branches encode
    // the same rule and hide the two that do not (rounding, JSON).
    const passThrough: Array<[string, string | number | null | undefined]> = [
      ['status', input.status],
      ['endedAt', input.endedAt],
      ['terminalReason', input.terminalReason],
      ['apiDurationMs', input.apiDurationMs],
      ['firstTokenMs', input.firstTokenMs],
      ['sessionId', input.sessionId],
      ['outcomeRef', input.outcomeRef],
    ];
    for (const [column, value] of passThrough) {
      if (value !== undefined) set(column, value);
    }

    const rounded: Array<[string, number | undefined]> = [
      ['durationMs', input.durationMs],
      ['toolCallCount', input.toolCallCount],
      ['toolErrorCount', input.toolErrorCount],
      ['toolWallMs', input.toolWallMs],
    ];
    for (const [column, value] of rounded) {
      if (value !== undefined) set(column, Math.max(0, Math.round(value)));
    }

    if (input.usage !== undefined) set('usage', input.usage ? JSON.stringify(input.usage) : null);
    if (input.contextSignals !== undefined) {
      set('contextSignals', input.contextSignals ? JSON.stringify(input.contextSignals) : null);
    }
    if (input.derivedFrom !== undefined) {
      set('derivedFrom', this.mergeDerivedFrom(db, input.runId, input.derivedFrom));
    }
    set('builtAt', Date.now());

    params.push(input.runId);
    db.prepare(`UPDATE eval_runs SET ${sets.join(', ')} WHERE runId = ?`).run(...params);
  }

  /**
   * Provenance is additive, never replacing: the open-time writer records the
   * invocation id, the tool backfill adds the transcript range, and neither may
   * delete the other's pointer.
   */
  private mergeDerivedFrom(db: InstanceType<typeof Database>, runId: string, incoming: EvalRunDerivedFrom): string {
    const current = db.prepare('SELECT derivedFrom FROM eval_runs WHERE runId = ?').get(runId) as
      | { derivedFrom?: string }
      | undefined;
    const previous = parseJson<EvalRunDerivedFrom>(current?.derivedFrom ?? null) ?? {};
    return JSON.stringify({ ...previous, ...incoming });
  }

  /**
   * Close open runs by request id. `durationMs` is computed in SQL from each
   * row's own `startedAt`, so cats that started at different times each get
   * their true wall-clock instead of one batch duration copy.
   *
   * `status = 'running'` in the WHERE is the idempotency guard: a duplicate
   * close (retry, double terminal event) matches 0 rows rather than rewriting
   * an already-settled run.
   */
  finalizeRunsByParent(input: FinalizeEvalRunsByParentInput): number {
    if (!input.parentInvocationId) return 0;
    const result = this.assertWritable()
      .prepare(
        `UPDATE eval_runs SET
           status = ?,
           endedAt = ?,
           durationMs = CASE WHEN ? >= startedAt THEN ? - startedAt ELSE 0 END,
           terminalReason = COALESCE(?, terminalReason),
           usage = COALESCE(?, usage),
           builtAt = ?
         WHERE parentInvocationId = ?
           AND status = 'running'
           AND (? IS NULL OR catId = ?)`,
      )
      .run(
        input.status,
        input.endedAt,
        input.endedAt,
        input.endedAt,
        input.terminalReason ?? null,
        input.usage ? JSON.stringify(input.usage) : null,
        Date.now(),
        input.parentInvocationId,
        input.catId ?? null,
        input.catId ?? null,
      );
    return result.changes;
  }

  recordTools(runId: string, tools: readonly EvalRunToolInput[]): void {
    if (!runId || tools.length === 0) return;
    const db = this.assertWritable();
    const stmt = db.prepare(
      `INSERT INTO eval_run_tools (runId, seq, phase, name, ms, ok, exitCode, argsHash, resultChars, resultEventNo, hits)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(runId, seq) DO UPDATE SET
         phase = excluded.phase,
         name = excluded.name,
         ms = excluded.ms,
         ok = excluded.ok,
         exitCode = excluded.exitCode,
         argsHash = excluded.argsHash,
         resultChars = excluded.resultChars,
         resultEventNo = excluded.resultEventNo,
         hits = excluded.hits`,
    );
    const tx = db.transaction((rows: readonly EvalRunToolInput[]) => {
      for (const row of rows) {
        const phase: EvalRunToolPhase = row.phase ?? 'execution';
        stmt.run(
          runId,
          TOOL_SEQ_BASE[phase] + row.index,
          phase,
          row.name,
          row.ms ?? null,
          row.ok ? 1 : 0,
          row.exitCode ?? null,
          row.argsHash ?? null,
          row.resultChars ?? null,
          row.resultEventNo ?? null,
          row.hits ?? null,
        );
      }
    });
    tx(tools);
  }

  getRunsByParent(parentInvocationId: string): EvalRunRecord[] {
    if (!parentInvocationId) return [];
    const db = this.readable();
    if (!db) return [];
    const rows = db
      .prepare('SELECT * FROM eval_runs WHERE parentInvocationId = ? ORDER BY startedAt ASC')
      .all(parentInvocationId) as RunRow[];
    return rows.map(toRunRecord);
  }

  getRun(runId: string): EvalRunRecord | null {
    const db = this.readable();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM eval_runs WHERE runId = ?').get(runId) as RunRow | undefined;
    return row ? toRunRecord(row) : null;
  }

  getTools(runId: string): EvalRunToolRecord[] {
    const db = this.readable();
    if (!db) return [];
    const rows = db.prepare('SELECT * FROM eval_run_tools WHERE runId = ? ORDER BY seq ASC').all(runId) as ToolRow[];
    return rows.map(toToolRecord);
  }

  listRuns(filter: ListEvalRunsFilter = {}): EvalRunRecord[] {
    const db = this.readable();
    if (!db) return [];
    const { clause, params } = runWhere(filter);
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 100));
    const sql = `SELECT * FROM eval_runs${clause} ORDER BY startedAt DESC LIMIT ?`;
    const rows = db.prepare(sql).all(...params, limit) as RunRow[];
    return rows.map(toRunRecord);
  }

  scanRuns(filter: ListEvalRunsFilter = {}, cap = 20_000): EvalRunRecord[] {
    const db = this.readable();
    if (!db) return [];
    const { clause, params } = runWhere(filter);
    const limit = Math.max(1, Math.min(cap, filter.limit ?? cap));
    const rows = db
      .prepare(`SELECT * FROM eval_runs${clause} ORDER BY startedAt DESC LIMIT ?`)
      .all(...params, limit) as RunRow[];
    return rows.map(toRunRecord);
  }

  health(): boolean {
    try {
      if (this.readonlyMode && !this.db) return true;
      this.ensureOpen().prepare('SELECT 1').get();
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Fingerprint the assembled prompt. Hashes only — the prompt itself never
 * lands in this table, but two turns with the same fingerprint provably got
 * the same input, which is the minimum needed for A/B attribution.
 */
export function fingerprintPrompt(parts: readonly (string | null | undefined)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    if (!part) continue;
    hash.update(part);
    hash.update('\u0000');
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Shared WHERE builder. Keeping one copy matters: a dashboard that filters
 * differently from the table it summarizes is worse than no dashboard.
 */
function runWhere(filter: ListEvalRunsFilter): { clause: string; params: Array<string | number> } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (filter.catId) {
    where.push('catId = ?');
    params.push(filter.catId);
  }
  const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status : [filter.status];
  if (statuses.length > 0) {
    where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (filter.since !== undefined) {
    where.push('startedAt >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    where.push('startedAt < ?');
    params.push(filter.until);
  }
  if (filter.variantId) {
    where.push('variantId = ?');
    params.push(filter.variantId);
  }
  if (filter.model) {
    where.push('model = ?');
    params.push(filter.model);
  }
  return { clause: where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '', params };
}

function toRunRecord(row: RunRow): EvalRunRecord {
  return {
    runId: row.runId,
    parentInvocationId: row.parentInvocationId ?? null,
    threadId: row.threadId,
    sessionId: row.sessionId,
    catId: row.catId,
    provider: row.provider,
    model: row.model,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    durationMs: row.durationMs,
    apiDurationMs: row.apiDurationMs,
    firstTokenMs: row.firstTokenMs,
    status: row.status as EvalRunStatus,
    terminalReason: row.terminalReason,
    usage: parseJson<EvalRunUsage>(row.usage),
    toolCallCount: row.toolCallCount ?? 0,
    toolErrorCount: row.toolErrorCount ?? 0,
    toolWallMs: row.toolWallMs ?? 0,
    contextManifestId: row.contextManifestId,
    contextSignals: parseJson<Record<string, unknown>>(row.contextSignals),
    outcomeRef: row.outcomeRef,
    promptFingerprint: row.promptFingerprint,
    variantId: row.variantId,
    derivedFrom: parseJson<EvalRunDerivedFrom>(row.derivedFrom) ?? {},
    builtAt: row.builtAt,
  };
}

function toToolRecord(row: ToolRow): EvalRunToolRecord {
  const phase = (row.phase === 'context' ? 'context' : 'execution') as EvalRunToolPhase;
  return {
    runId: row.runId,
    seq: row.seq,
    phase,
    index: row.seq - TOOL_SEQ_BASE[phase],
    name: row.name,
    ms: row.ms,
    ok: row.ok === 1,
    exitCode: row.exitCode,
    argsHash: row.argsHash,
    resultChars: row.resultChars,
    resultEventNo: row.resultEventNo,
    hits: row.hits,
  };
}

/** Corrupt JSON degrades to null rather than throwing — a bad row must not break a query. */
function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
