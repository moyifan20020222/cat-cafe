// @ts-check

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { ContextManifestStore } from '../dist/domains/memory/ContextManifestStore.js';
import { EvalRunStore, fingerprintPrompt } from '../dist/domains/memory/EvalRunStore.js';

async function openStore() {
  const dir = mkdtempSync(join(tmpdir(), 'F302-runs-'));
  const store = new EvalRunStore(join(dir, 'event-memory.sqlite'));
  await store.initialize();
  return store;
}

const T0 = 1_770_000_000_000;

function startInput(runId, overrides = {}) {
  return {
    runId,
    threadId: 'thr_1',
    catId: 'opus',
    provider: 'claude',
    model: 'claude-opus-4-6',
    startedAt: T0,
    promptFingerprint: 'sha256:abc',
    variantId: 'baseline',
    derivedFrom: { invocationRecord: runId },
    ...overrides,
  };
}

describe('F302: EvalRunStore', () => {
  it('opens a run as `running` with no terminal fields yet', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));

    const run = store.getRun('inv_1');
    assert.ok(run);
    assert.equal(run.status, 'running');
    assert.equal(run.startedAt, T0);
    assert.equal(run.endedAt, null);
    assert.equal(run.durationMs, null);
    assert.equal(run.usage, null);
    assert.equal(run.toolCallCount, 0);
    assert.equal(run.catId, 'opus');
    assert.equal(run.variantId, 'baseline');
  });

  it('finalizes without losing what startRun wrote', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.finalizeRun({
      runId: 'inv_1',
      status: 'succeeded',
      endedAt: T0 + 42_000,
      durationMs: 42_000,
      usage: { inputTokens: 48_210, outputTokens: 3_100, costUsd: 0.42, numTurns: 7, contextFillTokens: 51_000 },
      toolCallCount: 12,
      toolErrorCount: 1,
      toolWallMs: 18_400,
    });

    const run = store.getRun('inv_1');
    assert.ok(run);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.durationMs, 42_000);
    assert.equal(run.toolCallCount, 12);
    assert.equal(run.toolErrorCount, 1);
    assert.equal(run.usage?.inputTokens, 48_210);
    assert.equal(run.usage?.numTurns, 7);
    // Identity fields survive the update — finalize is a patch, not a replace.
    assert.equal(run.threadId, 'thr_1');
    assert.equal(run.startedAt, T0);
    assert.equal(run.promptFingerprint, 'sha256:abc');
  });

  it('is idempotent on repeated start — a retry must not create a second row', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.finalizeRun({ runId: 'inv_1', status: 'succeeded', endedAt: T0 + 1000, durationMs: 1000 });
    // Retry arrives late with a different start time; it must not resurrect the row.
    store.startRun(startInput('inv_1', { startedAt: T0 + 5000 }));

    const run = store.getRun('inv_1');
    assert.ok(run);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.startedAt, T0, 'startedAt must stay at the first observation');
    assert.equal(store.listRuns().length, 1);
  });

  it('supports a usage-only patch that leaves status untouched', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.finalizeRun({ runId: 'inv_1', status: 'succeeded', endedAt: T0 + 900, durationMs: 900 });
    store.finalizeRun({ runId: 'inv_1', usage: { inputTokens: 10 } });

    const run = store.getRun('inv_1');
    assert.ok(run);
    assert.equal(run.status, 'succeeded', 'a late usage patch must not reopen the run');
    assert.equal(run.durationMs, 900);
    assert.equal(run.usage?.inputTokens, 10);
  });

  it('treats an unknown runId as a no-op instead of throwing', async () => {
    const store = await openStore();
    assert.doesNotThrow(() =>
      store.finalizeRun({ runId: 'inv_missing', status: 'failed', endedAt: T0, durationMs: 0 }),
    );
    assert.equal(store.getRun('inv_missing'), null);
  });

  it('filters by status, catId and time window', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_a', { catId: 'opus', startedAt: T0 }));
    store.finalizeRun({ runId: 'inv_a', status: 'succeeded', endedAt: T0 + 10, durationMs: 10 });

    store.startRun(startInput('inv_b', { catId: 'opus', startedAt: T0 + 1000 }));
    store.finalizeRun({ runId: 'inv_b', status: 'failed', endedAt: T0 + 1010, durationMs: 10 });

    store.startRun(startInput('inv_c', { catId: 'sonnet', startedAt: T0 + 2000 }));
    store.finalizeRun({ runId: 'inv_c', status: 'succeeded', endedAt: T0 + 2010, durationMs: 10 });

    assert.deepEqual(
      store.listRuns({ status: 'failed' }).map((run) => run.runId),
      ['inv_b'],
    );
    assert.deepEqual(
      store.listRuns({ catId: 'opus' }).map((run) => run.runId),
      ['inv_b', 'inv_a'],
      'newest first',
    );
    assert.deepEqual(
      store.listRuns({ status: ['succeeded', 'failed'], since: T0 + 500 }).map((run) => run.runId),
      ['inv_c', 'inv_b'],
    );
    assert.deepEqual(
      store.listRuns({ until: T0 + 1500 }).map((run) => run.runId),
      ['inv_b', 'inv_a'],
    );
  });

  it('stores tool shape only — size and pointer, never the payload', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.recordTools('inv_1', [
      {
        index: 3,
        name: 'cat_cafe_get_thread_context',
        ms: 120,
        ok: true,
        argsHash: 'sha256:args',
        resultChars: 8400,
        resultEventNo: 417,
      },
      { index: 4, name: 'run_tests', ms: 9000, ok: false, exitCode: 1, resultChars: 220 },
    ]);

    const tools = store.getTools('inv_1');
    assert.equal(tools.length, 2);
    assert.equal(tools[0]?.name, 'cat_cafe_get_thread_context');
    assert.equal(tools[0]?.resultEventNo, 417);
    assert.equal(tools[0]?.ok, true);
    assert.equal(tools[1]?.ok, false);
    assert.equal(tools[1]?.exitCode, 1);
    // Default phase: these came from the transcript scan, not the assembler.
    assert.equal(tools[0]?.phase, 'execution');
    // The row shape has no body field at all — this assertion documents intent.
    assert.equal('resultBody' in (tools[0] ?? {}), false);
  });

  it('re-recording the same sequence overwrites rather than duplicating', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.recordTools('inv_1', [{ index: 1, name: 'grep', ok: true, ms: 10 }]);
    store.recordTools('inv_1', [{ index: 1, name: 'grep', ok: false, ms: 12 }]);

    const tools = store.getTools('inv_1');
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.ok, false);
    assert.equal(tools[0]?.ms, 12);
  });

  it('keeps context-phase and execution-phase calls in separate seq ranges', async () => {
    // Both phases share (runId, seq) as the primary key, so a collision would
    // silently overwrite one call with the other. `index` is phase-local and the
    // store offsets it; this test is the proof that the offset works.
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.recordTools('inv_1', [
      { index: 0, phase: 'context', name: 'memory.thread_lookup', ms: 2, ok: true, resultChars: 12, hits: 0 },
      { index: 1, phase: 'context', name: 'memory.evidence_recall', ms: 40, ok: true, hits: 3 },
      { index: 0, name: 'Bash', ms: 900, ok: true },
    ]);

    const tools = store.getTools('inv_1');
    assert.equal(tools.length, 3, 'context index 0 and execution index 0 must not collide');
    assert.deepEqual(
      tools.map((tool) => [tool.phase, tool.name, tool.seq, tool.index]),
      [
        ['context', 'memory.thread_lookup', 0, 0],
        ['context', 'memory.evidence_recall', 1, 1],
        ['execution', 'Bash', 1000, 0],
      ],
    );
    assert.equal(tools[1]?.hits, 3);
  });

  it('records a resolved sessionId without disturbing the open row', async () => {
    // The session is resolved after the row opens, so it arrives as a second
    // patch. It must not flip status or clear identity fields.
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.finalizeRun({ runId: 'inv_1', sessionId: 'sess_1' });

    const run = store.getRun('inv_1');
    assert.equal(run?.sessionId, 'sess_1');
    assert.equal(run?.status, 'running');
    assert.equal(run?.startedAt, T0);
  });

  it('lists every row of one request by parent pointer, oldest first', async () => {
    const store = await openStore();
    store.startRun(startInput('run_a', { parentInvocationId: 'req_1', catId: 'opus', startedAt: T0 }));
    store.startRun(startInput('run_b', { parentInvocationId: 'req_1', catId: 'sonnet', startedAt: T0 + 500 }));
    store.startRun(startInput('run_c', { parentInvocationId: 'req_2', catId: 'opus', startedAt: T0 + 900 }));

    const runs = store.getRunsByParent('req_1');
    assert.deepEqual(
      runs.map((run) => run.runId),
      ['run_a', 'run_b'],
    );
    assert.deepEqual(store.getRunsByParent('nope'), []);
  });

  it('merges derivedFrom instead of replacing the open-time provenance', async () => {
    const store = await openStore();
    store.startRun(startInput('inv_1'));
    store.finalizeRun({
      runId: 'inv_1',
      derivedFrom: { transcript: { sessionId: 'sess_1', fromEventNo: 0, toEventNo: 12 } },
    });

    const run = store.getRun('inv_1');
    assert.equal(run?.derivedFrom.transcript?.toEventNo, 12);
    assert.equal(run?.derivedFrom.invocationRecord, 'inv_1', 'the startRun pointer must survive');
  });

  it('shares one sqlite file with the F301 manifest ledger', async () => {
    // factory.ts wires both stores against the same event-memory.sqlite so runs
    // and manifests stay JOIN-able. Two connections, WAL — both must be writable.
    const dir = mkdtempSync(join(tmpdir(), 'F302-shared-'));
    const dbPath = join(dir, 'event-memory.sqlite');
    const manifests = new ContextManifestStore(dbPath);
    await manifests.initialize();
    const runs = new EvalRunStore(dbPath);
    await runs.initialize();

    manifests.put({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: { v: 1, threadId: 'thr_1', inline: { burst: null, anchors: [], pointers: [] }, spill: [] },
    });
    runs.startRun(startInput('inv_1'));

    assert.ok(manifests.get('inv_1'), 'manifest ledger still readable');
    assert.ok(runs.getRun('inv_1'), 'run ledger readable through its own connection');
  });

  it('fingerprints prompts stably and distinguishes different inputs', () => {
    const a = fingerprintPrompt(['system', 'user turn']);
    const b = fingerprintPrompt(['system', 'user turn']);
    const c = fingerprintPrompt(['system', 'other turn']);

    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(a, /^sha256:[0-9a-f]{64}$/);
    // Null segments are skipped, so an absent manifest does not perturb the hash.
    assert.equal(fingerprintPrompt(['system', null, 'user turn']), a);
  });

  // The rows are created per cat (registry id) but closed per request (record
  // id). These four cases pin the bridge between the two id spaces.
  it('closes every cat of one request through the parent pointer', async () => {
    const store = await openStore();
    store.startRun(startInput('run_opus', { parentInvocationId: 'req_1', catId: 'opus', startedAt: T0 }));
    store.startRun(startInput('run_sonnet', { parentInvocationId: 'req_1', catId: 'sonnet', startedAt: T0 + 3000 }));

    const closed = store.finalizeRunsByParent({ parentInvocationId: 'req_1', status: 'succeeded', endedAt: T0 + 30_000 });

    assert.equal(closed, 2);
    const opus = store.getRun('run_opus');
    const sonnet = store.getRun('run_sonnet');
    assert.equal(opus?.status, 'succeeded');
    assert.equal(sonnet?.status, 'succeeded');
    assert.equal(opus?.parentInvocationId, 'req_1');
    // Each row keeps its own wall-clock instead of inheriting one batch duration.
    assert.equal(opus?.durationMs, 30_000);
    assert.equal(sonnet?.durationMs, 27_000);
    // A parent-wide sweep writes no usage — nobody reported one.
    assert.equal(opus?.usage, null);
  });

  it('writes per-cat usage, then closes whatever is left open', async () => {
    const store = await openStore();
    store.startRun(startInput('run_opus', { parentInvocationId: 'req_1', catId: 'opus' }));
    store.startRun(startInput('run_sonnet', { parentInvocationId: 'req_1', catId: 'sonnet' }));

    store.finalizeRunsByParent({
      parentInvocationId: 'req_1',
      catId: 'opus',
      status: 'succeeded',
      endedAt: T0 + 10_000,
      usage: { inputTokens: 11, costUsd: 0.5 },
    });
    store.finalizeRunsByParent({ parentInvocationId: 'req_1', status: 'succeeded', endedAt: T0 + 10_000 });

    assert.equal(store.getRun('run_opus')?.usage?.inputTokens, 11);
    // sonnet failed before its first `done` — absent usage, not zero.
    assert.equal(store.getRun('run_sonnet')?.usage, null);
    assert.equal(store.getRun('run_sonnet')?.status, 'succeeded');
  });

  it('does not re-settle a closed run', async () => {
    const store = await openStore();
    store.startRun(startInput('run_opus', { parentInvocationId: 'req_1' }));
    assert.equal(
      store.finalizeRunsByParent({ parentInvocationId: 'req_1', status: 'succeeded', endedAt: T0 + 1000 }),
      1,
    );
    assert.equal(
      store.finalizeRunsByParent({
        parentInvocationId: 'req_1',
        status: 'failed',
        endedAt: T0 + 99_000,
        terminalReason: 'late_error',
      }),
      0,
    );

    const run = store.getRun('run_opus');
    assert.equal(run?.status, 'succeeded', 'a late terminal event must not flip the outcome');
    assert.equal(run?.durationMs, 1000, 'and must not stretch the duration');
    assert.equal(run?.terminalReason, null);
  });

  it('returns 0 when the parent id does not match — the shape of an id-space mixup', async () => {
    const store = await openStore();
    store.startRun(startInput('run_opus', { parentInvocationId: 'req_1' }));

    // This is what the pre-fix wiring did: close by the wrong identifier. It
    // reported success while leaving the row open forever.
    assert.equal(
      store.finalizeRunsByParent({ parentInvocationId: 'req_1_typo', status: 'succeeded', endedAt: T0 + 1 }),
      0,
    );
    assert.equal(store.getRun('run_opus')?.status, 'running');
  });

  it('adds the parent column to a ledger created before it existed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'F302-migrate-'));
    const dbPath = join(dir, 'event-memory.sqlite');
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE eval_runs (
        runId TEXT PRIMARY KEY, threadId TEXT NOT NULL, sessionId TEXT, catId TEXT NOT NULL,
        provider TEXT, model TEXT, startedAt INTEGER NOT NULL, endedAt INTEGER, durationMs INTEGER,
        apiDurationMs INTEGER, firstTokenMs INTEGER, status TEXT NOT NULL, terminalReason TEXT,
        usage TEXT, toolCallCount INTEGER NOT NULL DEFAULT 0, toolErrorCount INTEGER NOT NULL DEFAULT 0,
        toolWallMs INTEGER NOT NULL DEFAULT 0, contextManifestId TEXT, contextSignals TEXT,
        outcomeRef TEXT, promptFingerprint TEXT, variantId TEXT, derivedFrom TEXT NOT NULL,
        builtAt INTEGER NOT NULL
      );
    `);
    legacy.close();

    const store = new EvalRunStore(dbPath);
    await store.initialize();
    store.startRun(startInput('run_opus', { parentInvocationId: 'req_1' }));

    assert.equal(store.getRun('run_opus')?.parentInvocationId, 'req_1');
    assert.equal(
      store.finalizeRunsByParent({ parentInvocationId: 'req_1', status: 'succeeded', endedAt: T0 + 5 }),
      1,
    );
  });
});
