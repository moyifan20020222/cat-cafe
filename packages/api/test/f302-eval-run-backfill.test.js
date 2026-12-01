// @ts-check

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EvalRunStore } from '../dist/domains/memory/EvalRunStore.js';
import {
  compareRun,
  derivedFromFor,
  formatPlanPreview,
  planBackfill,
  rebuildRuns,
  UNPROVABLE_FIELDS,
} from '../dist/scripts/eval-run-backfill/core.js';
import { discoverSessions, runBackfill } from '../dist/scripts/eval-run-backfill.js';

const T0 = 1_770_000_000_000;

/** One `events.jsonl` line, shaped exactly like TranscriptWriter's envelope. */
function ev(eventNo, t, invocationId, event, overrides = {}) {
  return {
    v: 1,
    t,
    threadId: 'thr_1',
    catId: 'opus',
    sessionId: 'sess_1',
    invocationId,
    eventNo,
    event,
    ...overrides,
  };
}

function successfulInvocation(invocationId, start = T0, overrides = {}, eventNoBase = 0) {
  return [
    ev(eventNoBase, start, invocationId, { type: 'text', content: 'hi' }),
    ev(eventNoBase + 1, start + 100, invocationId, {
      type: 'tool_use',
      toolName: 'Bash',
      toolUseId: 'u1',
      toolInput: { cmd: 'ls' },
    }),
    ev(eventNoBase + 2, start + 220, invocationId, { type: 'tool_result', toolUseId: 'u1', content: 'a\nb' }),
    ev(eventNoBase + 3, start + 300, invocationId, {
      type: 'done',
      metadata: { usage: { inputTokens: 100, outputTokens: 20, lastTurnInputTokens: 90, costUsd: 0.01 } },
    }),
  ].map((entry) => ({ ...entry, ...overrides }));
}

function onlineRow(run, overrides = {}) {
  return {
    runId: run.runId,
    parentInvocationId: null,
    threadId: run.threadId,
    sessionId: run.sessionId,
    catId: run.catId,
    provider: 'claude',
    model: 'claude-opus-4-6',
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    apiDurationMs: null,
    firstTokenMs: null,
    status: run.status,
    terminalReason: run.terminalReason,
    usage: run.usage,
    toolCallCount: run.summary.count,
    toolErrorCount: run.summary.errorCount,
    toolWallMs: run.summary.wallMs,
    contextManifestId: null,
    contextSignals: null,
    outcomeRef: null,
    promptFingerprint: 'sha256:abc',
    variantId: 'baseline',
    derivedFrom: { invocationRecord: run.runId },
    builtAt: T0,
    ...overrides,
  };
}

describe('F302 backfill: rebuild from transcript', () => {
  it('groups events by invocation and keeps transcript order inside each group', () => {
    const events = [...successfulInvocation('inv_a', T0), ...successfulInvocation('inv_b', T0 + 10_000)];
    const { runs } = rebuildRuns(events);
    assert.equal(runs.length, 2);
    assert.deepEqual(
      runs.map((run) => run.runId),
      ['inv_a', 'inv_b'],
    );
  });

  it('drops events with no invocationId instead of attributing them to a neighbour', () => {
    const events = [
      ev(0, T0, undefined, { type: 'system_info', content: 'boot' }),
      ...successfulInvocation('inv_a', T0 + 5, {}, 1),
    ];
    const { runs } = rebuildRuns(events);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].eventRange.fromEventNo, 1, 'the orphan event did not join the run');
  });

  it('a run that ends with `done` is succeeded and carries wall-clock', () => {
    const [run] = rebuildRuns(successfulInvocation('inv_a')).runs;
    assert.equal(run.status, 'succeeded');
    assert.equal(run.statusBasis, 'done');
    assert.equal(run.terminalReason, null);
    assert.equal(run.durationMs, 300);
    assert.equal(run.startedAt, T0);
    assert.equal(run.endedAt, T0 + 300);
  });

  it('an error immediately before the end is a terminal failure', () => {
    const events = [
      ev(0, T0, 'inv_a', { type: 'text', content: 'working' }),
      ev(1, T0 + 40, 'inv_a', { type: 'error', error: 'provider blew up' }),
      ev(2, T0 + 41, 'inv_a', { type: 'done' }),
    ];
    const [run] = rebuildRuns(events).runs;
    assert.equal(run.status, 'failed');
    assert.equal(run.statusBasis, 'error');
    assert.equal(run.terminalReason, 'provider_error');
  });

  it('an error that was followed by more output is a recovered retry, not a failure', () => {
    const events = [
      ev(0, T0, 'inv_a', { type: 'error', error: 'stream reset' }),
      ev(1, T0 + 10, 'inv_a', { type: 'text', content: 'retrying' }),
      ev(2, T0 + 20, 'inv_a', { type: 'done' }),
    ];
    const [run] = rebuildRuns(events).runs;
    assert.equal(run.status, 'succeeded');
    assert.equal(run.statusBasis, 'done');
  });

  it('a sealed session with no `done` is `incomplete`, and its usage is withheld', () => {
    const events = [
      ev(0, T0, 'inv_a', { type: 'text', content: 'half a thought' }),
      ev(1, T0 + 50, 'inv_a', {
        type: 'text',
        content: 'more',
        metadata: { usage: { inputTokens: 10, outputTokens: 2 } },
      }),
    ];
    const [run] = rebuildRuns(events).runs;
    assert.equal(run.status, 'failed');
    assert.equal(run.statusBasis, 'incomplete');
    assert.equal(run.terminalReason, 'incomplete_transcript');
    // A truncated run's usage is a lower bound; writing it would under-report cost.
    assert.equal(run.usage, null);
  });

  it('folds metadata.usage like the online writer: sums cumulative fields, keeps the latest fill', () => {
    const events = [
      ev(0, T0, 'inv_a', { type: 'done', metadata: { usage: { inputTokens: 100, outputTokens: 20, numTurns: 1 } } }),
      ev(1, T0 + 10, 'inv_a', { type: 'text', content: 'x' }),
      ev(2, T0 + 20, 'inv_a', {
        type: 'done',
        metadata: { usage: { inputTokens: 50, outputTokens: 5, numTurns: 1, lastTurnInputTokens: 140 } },
      }),
    ];
    const [run] = rebuildRuns(events).runs;
    assert.deepEqual(run.usage, {
      inputTokens: 150,
      outputTokens: 25,
      numTurns: 2,
      contextFillTokens: 140,
    });
  });

  it('recovers tools and their summary from the same events the online scan reads', () => {
    const [run] = rebuildRuns(successfulInvocation('inv_a')).runs;
    assert.equal(run.summary.count, 1);
    assert.equal(run.summary.wallMs, 120);
    assert.equal(run.tools[0].name, 'Bash');
    assert.equal(run.tools[0].resultChars, 3);
  });

  it('skips invocations whose window falls outside --from/--to', () => {
    const events = [...successfulInvocation('inv_old', T0), ...successfulInvocation('inv_new', T0 + 60_000)];
    const { runs } = rebuildRuns(events, { from: T0 + 1, to: T0 + 120_000 });
    assert.deepEqual(
      runs.map((run) => run.runId),
      ['inv_new'],
    );
  });
});

describe('F302 backfill: planning', () => {
  const [run] = rebuildRuns(successfulInvocation('inv_a')).runs;

  it('inserts when the ledger has no row for the invocation', () => {
    const plan = planBackfill({ runs: [run], online: new Map(), mode: 'fill' });
    assert.equal(plan.entries[0].action, 'insert');
    assert.equal(plan.summary.insert, 1);
  });

  it('fills tools when the row has no transcript pointer yet', () => {
    const online = new Map([[run.runId, onlineRow(run, { toolCallCount: 0, toolWallMs: 0 })]]);
    const plan = planBackfill({ runs: [run], online, mode: 'fill' });
    assert.equal(plan.entries[0].action, 'fill-tools');
    assert.equal(plan.summary.fillTools, 1);
  });

  it('leaves a row that was already scanned alone', () => {
    const online = new Map([
      [run.runId, onlineRow(run, { derivedFrom: { transcript: { sessionId: run.sessionId } } })],
    ]);
    const plan = planBackfill({ runs: [run], online, mode: 'fill' });
    assert.equal(plan.entries[0].action, 'skip-complete');
    assert.equal(plan.summary.fillTools, 0);
  });

  it('offers a usage fill when the row has no usage but the transcript proves one', () => {
    const online = new Map([[run.runId, onlineRow(run, { usage: null, toolCallCount: 0 })]]);
    const plan = planBackfill({ runs: [run], online, mode: 'fill' });
    assert.equal(plan.entries[0].action, 'fill-usage');
    assert.equal(plan.summary.fillUsage, 1);
  });

  it('does not offer a usage fill when the transcript itself has no proof', () => {
    // A truncated transcript withholds usage by design; `null` there is "cannot
    // prove", and writing it would be indistinguishable from "cost nothing".
    const [incomplete] = rebuildRuns(successfulInvocation('inv_a').filter((entry) => entry.event.type !== 'done')).runs;
    const online = new Map([[incomplete.runId, onlineRow(incomplete, { usage: null, toolCallCount: 0 })]]);
    const plan = planBackfill({ runs: [incomplete], online, mode: 'fill' });
    assert.equal(plan.entries[0].action, 'fill-tools');
  });

  it('fill mode never looks at status, so a settled-but-different row is not rewritten', () => {
    const online = new Map([[run.runId, onlineRow(run, { status: 'canceled', toolCallCount: 0 })]]);
    const plan = planBackfill({ runs: [run], online, mode: 'fill' });
    assert.equal(plan.entries[0].action, 'fill-tools');
  });

  it('verify mode reports a status disagreement as a mismatch', () => {
    const online = new Map([[run.runId, onlineRow(run, { status: 'canceled' })]]);
    const plan = planBackfill({ runs: [run], online, mode: 'verify' });
    assert.equal(plan.entries[0].action, 'mismatch');
    assert.equal(plan.entries[0].mismatches[0].field, 'status');
  });

  it('verify mode counts a missing row as an insert, not a match', () => {
    const plan = planBackfill({ runs: [run], online: new Map(), mode: 'verify' });
    assert.equal(plan.summary.insert, 1);
    assert.equal(plan.summary.mismatch, 0);
  });
});

describe('F302 backfill: comparison', () => {
  const [run] = rebuildRuns(successfulInvocation('inv_a')).runs;

  it('an identical row has no mismatches and reports unprovable fields separately', () => {
    const comparison = compareRun(onlineRow(run), run);
    assert.deepEqual(comparison.mismatches, []);
    assert.ok(comparison.unprovable.includes('provider'));
    assert.deepEqual(comparison.unprovable, [...UNPROVABLE_FIELDS]);
  });

  it('flags a different tool count', () => {
    const comparison = compareRun(onlineRow(run, { toolCallCount: 7 }), run);
    assert.equal(comparison.mismatches.length, 1);
    assert.equal(comparison.mismatches[0].field, 'toolCallCount');
  });

  it('tolerates transcript-vs-writer clock skew but not multi-second drift', () => {
    assert.deepEqual(compareRun(onlineRow(run, { startedAt: T0 + 300, endedAt: T0 + 600 }), run).mismatches, []);
    const drifted = compareRun(onlineRow(run, { startedAt: T0 + 60_000 }), run);
    assert.ok(drifted.mismatches.some((diff) => diff.field === 'startedAt'));
  });

  it('marks usage present on only one side instead of pretending it matches', () => {
    const comparison = compareRun(onlineRow(run, { usage: null }), run);
    assert.ok(comparison.mismatches.every((diff) => diff.kind === 'only-rebuilt'));
    assert.ok(comparison.mismatches.some((diff) => diff.field === 'usage.inputTokens'));
  });

  it('compares money at micro-dollar precision', () => {
    const usage = { ...run.usage, costUsd: 0.01 + 1e-9 };
    assert.deepEqual(compareRun(onlineRow(run, { usage }), run).mismatches, []);
  });
});

describe('F302 backfill: preview', () => {
  it('prints counters and one line per actionable entry', () => {
    const [run] = rebuildRuns(successfulInvocation('inv_a')).runs;
    const plan = planBackfill({ runs: [run], online: new Map(), mode: 'fill' });
    const preview = formatPlanPreview(plan);
    assert.match(preview, /scanned=1/);
    assert.match(preview, /insert=1/);
    assert.match(preview, /basis=done/);
  });

  it('carries the status basis into derivedFrom so a rebuilt row is auditable', () => {
    const [run] = rebuildRuns(successfulInvocation('inv_a')).runs;
    const derived = derivedFromFor(run, T0);
    assert.equal(derived.transcript.sessionId, 'sess_1');
    assert.equal(derived.transcript.statusBasis, 'done');
    assert.equal(derived.transcript.fromEventNo, 0);
    assert.equal(derived.transcript.toEventNo, 3);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: real files, real sqlite.
// ---------------------------------------------------------------------------

function writeSession(dataDir, { threadId = 'thr_1', catId = 'opus', sessionId, events, liveOnly = false }) {
  const dir = join(dataDir, 'threads', threadId, catId, 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const body = `${events.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
  // `liveOnly` models a session that never sealed: TranscriptWriter only creates
  // events.jsonl at seal time, so an in-flight session has the live copy alone.
  if (!liveOnly) writeFileSync(join(dir, 'events.jsonl'), body, 'utf-8');
  if (liveOnly) writeFileSync(join(dir, 'events.live.jsonl'), body, 'utf-8');
  return dir;
}

function withEnvelope(events, { threadId = 'thr_1', catId = 'opus', sessionId = 'sess_1' }) {
  return events.map((entry) => ({ ...entry, threadId, catId, sessionId }));
}

const WINDOW = ['--from', String(T0 - 60_000), '--to', String(T0 + 86_400_000)];

describe('F302 backfill: CLI against a temp transcript tree', () => {
  it('dry-run writes nothing, --apply inserts rows and tools, and a re-run is a no-op', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-backfill-'));
    const dataDir = join(root, 'transcripts');
    const dbPath = join(root, 'event-memory.sqlite');

    writeSession(dataDir, {
      sessionId: 'sess_1',
      events: withEnvelope(successfulInvocation('inv_a', T0), {}),
    });
    writeSession(dataDir, {
      sessionId: 'sess_live',
      liveOnly: true,
      events: withEnvelope(successfulInvocation('inv_live', T0 + 2000), { sessionId: 'sess_live' }),
    });

    const baseArgs = ['--data-dir', dataDir, '--db', dbPath, ...WINDOW];

    assert.equal(await runBackfill(baseArgs), 0);
    // A dry run must not create the database, let alone migrate its schema:
    // watching a ledger and mutating it are separate jobs.
    assert.equal(existsSync(dbPath), false, 'dry run must not create the ledger file');

    assert.equal(await runBackfill([...baseArgs, '--apply']), 0);

    const store = new EvalRunStore(dbPath);
    await store.initialize();
    const row = store.getRun('inv_a');
    assert.ok(row, 'inserted row');
    assert.equal(row.status, 'succeeded');
    assert.equal(row.sessionId, 'sess_1');
    assert.equal(row.threadId, 'thr_1');
    assert.equal(row.catId, 'opus');
    assert.equal(row.durationMs, 300);
    assert.equal(row.toolCallCount, 1);
    assert.equal(row.derivedFrom.transcript.statusBasis, 'done');
    assert.deepEqual(
      store.getTools('inv_a').map((tool) => tool.name),
      ['Bash'],
    );

    // A live (unsealed) session has no `done` yet — it must not become a failure.
    assert.equal(store.getRun('inv_live'), null);

    assert.equal(await runBackfill([...baseArgs, '--apply']), 0);
    assert.equal(store.listRuns({}).length, 1, 'second apply must not duplicate');
    assert.equal(store.getTools('inv_a').length, 1, 'tools are upserted, not duplicated');
  });

  it('verify passes when the ledger matches, and fails when it does not', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-backfill-verify-'));
    const dataDir = join(root, 'transcripts');
    const dbPath = join(root, 'event-memory.sqlite');

    writeSession(dataDir, {
      sessionId: 'sess_1',
      events: withEnvelope(successfulInvocation('inv_a', T0), {}),
    });

    const baseArgs = ['--data-dir', dataDir, '--db', dbPath, ...WINDOW];
    assert.equal(await runBackfill([...baseArgs, '--apply']), 0);
    assert.equal(await runBackfill([...baseArgs, '--verify']), 0);

    const store = new EvalRunStore(dbPath);
    await store.initialize();
    store.finalizeRun({ runId: 'inv_a', toolCallCount: 9 });

    assert.equal(await runBackfill([...baseArgs, '--verify']), 1, 'drift must fail verification');
  });

  it('fills the tool scan for a row that was written online but never scanned', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-backfill-fill-'));
    const dataDir = join(root, 'transcripts');
    const dbPath = join(root, 'event-memory.sqlite');

    writeSession(dataDir, {
      sessionId: 'sess_1',
      events: withEnvelope(successfulInvocation('inv_a', T0), {}),
    });

    const store = new EvalRunStore(dbPath);
    await store.initialize();
    store.startRun({
      runId: 'inv_a',
      parentInvocationId: 'req_1',
      threadId: 'thr_1',
      sessionId: 'sess_1',
      catId: 'opus',
      startedAt: T0,
      derivedFrom: { invocationRecord: 'inv_a' },
    });
    store.finalizeRunsByParent({
      parentInvocationId: 'req_1',
      status: 'succeeded',
      endedAt: T0 + 310,
      usage: { inputTokens: 100 },
    });

    const baseArgs = ['--data-dir', dataDir, '--db', dbPath, ...WINDOW];
    assert.equal(await runBackfill([...baseArgs, '--apply']), 0);

    const row = store.getRun('inv_a');
    assert.equal(row.toolCallCount, 1);
    assert.equal(row.toolWallMs, 120);
    // Usage came from the online writer and must survive a tool-only repair.
    assert.equal(row.usage.inputTokens, 100);
    assert.equal(row.status, 'succeeded');
    assert.ok(row.derivedFrom.transcript, 'pointer written so the row is provably scanned');
  });

  it('fills the usage a failed run never reported, without touching its terminal status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-backfill-usage-'));
    const dataDir = join(root, 'transcripts');
    const dbPath = join(root, 'event-memory.sqlite');

    // A provider that dies mid-turn: tokens were billed on the turn that did
    // finish, then no `done` ever arrived.
    writeSession(dataDir, {
      sessionId: 'sess_1',
      events: withEnvelope(
        [
          ev(0, T0, 'inv_f', { type: 'text', content: 'start' }),
          ev(1, T0 + 40, 'inv_f', { type: 'tool_use', toolName: 'Bash', toolUseId: 'u1', toolInput: { cmd: 'ls' } }),
          ev(2, T0 + 160, 'inv_f', { type: 'tool_result', toolUseId: 'u1', content: 'ok' }),
          ev(3, T0 + 200, 'inv_f', {
            type: 'text',
            content: 'partial',
            metadata: { usage: { inputTokens: 80, outputTokens: 10, costUsd: 0.004 } },
          }),
          ev(4, T0 + 260, 'inv_f', { type: 'error', error: 'provider exploded' }),
        ],
        {},
      ),
    });

    const store = new EvalRunStore(dbPath);
    await store.initialize();
    store.startRun({
      runId: 'inv_f',
      parentInvocationId: 'req_f',
      threadId: 'thr_1',
      sessionId: 'sess_1',
      catId: 'opus',
      startedAt: T0,
      derivedFrom: { invocationRecord: 'inv_f' },
    });
    // The online failure path has no `done` to read usage from.
    store.finalizeRunsByParent({
      parentInvocationId: 'req_f',
      status: 'failed',
      endedAt: T0 + 260,
      terminalReason: 'execution_error',
    });
    assert.equal(store.getRun('inv_f').usage, null);

    const baseArgs = ['--data-dir', dataDir, '--db', dbPath, ...WINDOW];
    assert.equal(await runBackfill([...baseArgs, '--apply']), 0);

    const row = store.getRun('inv_f');
    assert.equal(row.status, 'failed', 'the terminal status stays the online truth');
    assert.equal(row.terminalReason, 'execution_error');
    assert.equal(row.usage.inputTokens, 80);
    assert.equal(row.usage.outputTokens, 10);
    assert.equal(row.usage.costUsd, 0.004);
    assert.equal(row.toolCallCount, 1);
    assert.equal(row.derivedFrom.transcript.statusBasis, 'error');
    assert.equal(await runBackfill([...baseArgs, '--verify']), 0, 'a filled row is consistent afterwards');
  });

  it('reports rows the ledger never had as missing during verify', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-backfill-missing-'));
    const dataDir = join(root, 'transcripts');
    const dbPath = join(root, 'event-memory.sqlite');

    writeSession(dataDir, {
      sessionId: 'sess_1',
      events: withEnvelope(successfulInvocation('inv_a', T0), {}),
    });

    const baseArgs = ['--data-dir', dataDir, '--db', dbPath, ...WINDOW];
    // No ledger row at all: verify is informational about the hole, and the
    // exit code stays 0 so a pre-feature window does not fail CI.
    assert.equal(await runBackfill([...baseArgs, '--verify']), 0);
    assert.equal(existsSync(dbPath), false, 'verify must not create the ledger file');
  });
});

// ---------------------------------------------------------------------------
// Session discovery: unsealed sessions
// ---------------------------------------------------------------------------

describe('F302 session discovery', () => {
  it('skips a live-only session by default and finds it with includeLive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-discover-'));
    const dataDir = join(root, 'transcripts');
    // A session that never sealed: only events.live.jsonl exists. This is what
    // a Ctrl-C or a crashed dev server leaves behind — often the run worth
    // freezing.
    writeSession(dataDir, {
      sessionId: 'sess_live',
      events: withEnvelope(successfulInvocation('inv_live', T0), { sessionId: 'sess_live' }),
      liveOnly: true,
    });
    writeSession(dataDir, {
      sessionId: 'sess_sealed',
      events: withEnvelope(successfulInvocation('inv_sealed', T0), { sessionId: 'sess_sealed' }),
    });

    const sealedOnly = await discoverSessions(dataDir, {});
    assert.deepEqual(
      sealedOnly.sessions.map((session) => session.sessionId),
      ['sess_sealed'],
    );

    const withLive = await discoverSessions(dataDir, { includeLive: true });
    const byId = new Map(withLive.sessions.map((session) => [session.sessionId, session]));
    assert.equal(byId.size, 2);
    assert.equal(byId.get('sess_live')?.file, 'events.live.jsonl');
    assert.equal(byId.get('sess_live')?.live, true, 'an unsealed session is marked live');
    assert.equal(byId.get('sess_sealed')?.file, 'events.jsonl');
    assert.equal(byId.get('sess_sealed')?.live, false);

    // The file field is what readers must use: events.jsonl does not exist here.
    assert.equal(existsSync(join(byId.get('sess_live')?.dir, 'events.jsonl')), false);
  });

  it('backfills an unsealed session instead of reporting an empty window', async () => {
    const root = mkdtempSync(join(tmpdir(), 'F302-backfill-live-'));
    const dataDir = join(root, 'transcripts');
    const dbPath = join(root, 'event-memory.sqlite');
    writeSession(dataDir, {
      sessionId: 'sess_live',
      events: withEnvelope(successfulInvocation('inv_live', T0), { sessionId: 'sess_live' }),
      liveOnly: true,
    });

    const baseArgs = ['--data-dir', dataDir, '--db', dbPath, ...WINDOW, '--apply', '--include-live'];
    assert.equal(await runBackfill(baseArgs), 0);

    const store = new EvalRunStore(dbPath);
    await store.initialize();
    const row = store.getRun('inv_live');
    assert.ok(row, 'the live-only run must land in the ledger');
    assert.equal(row.status, 'succeeded');
  });
});
