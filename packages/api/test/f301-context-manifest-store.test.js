// @ts-check

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ContextManifestStore } from '../dist/domains/memory/ContextManifestStore.js';

function makeManifest(threadId, overrides = {}) {
  return {
    v: 1,
    threadId,
    inline: {
      burst: { count: 2, fromMessageId: 'msg-b0', toMessageId: 'msg-b1' },
      anchors: [{ messageId: 'msg-a0', reason: 'thread_opener', chars: 120 }],
      pointers: [],
    },
    spill: [
      {
        kind: 'message_range',
        fromMessageId: 'msg-o0',
        toMessageId: 'msg-o9',
        count: 10,
        requiresChaining: false,
        expand: {
          tool: 'cat_cafe_get_thread_context',
          args: { threadId, messageId: 'msg-o9', before: 10, after: 0 },
        },
      },
    ],
    ...overrides,
  };
}

async function openStore() {
  const dir = mkdtempSync(join(tmpdir(), 'F301-manifest-'));
  const store = new ContextManifestStore(join(dir, 'event-memory.sqlite'));
  await store.initialize();
  return store;
}

describe('F301: ContextManifestStore', () => {
  it('round-trips a manifest keyed by invocationId', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_1', threadId: 'thr_1', catId: 'opus', manifest: makeManifest('thr_1') });

    const record = store.get('inv_1');
    assert.ok(record);
    assert.equal(record.threadId, 'thr_1');
    assert.equal(record.catId, 'opus');
    assert.equal(record.manifest.spill[0].fromMessageId, 'msg-o0');
    assert.deepEqual(record.manifest.spill[0].expand.args, {
      threadId: 'thr_1',
      messageId: 'msg-o9',
      before: 10,
      after: 0,
    });
  });

  it('returns null for an invocation that never spilled anything', async () => {
    const store = await openStore();
    assert.equal(store.get('inv_missing'), null);
  });

  it('overwrites the same invocation instead of duplicating (retry-safe)', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_1', threadId: 'thr_1', catId: 'opus', manifest: makeManifest('thr_1') });
    store.put({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: makeManifest('thr_1', {
        spill: [],
        inline: {
          burst: { count: 9, fromMessageId: 'msg-b0', toMessageId: 'msg-b8' },
          anchors: [],
          pointers: [],
        },
      }),
    });

    const record = store.get('inv_1');
    assert.equal(record.manifest.spill.length, 0);
    assert.equal(store.listByThread('thr_1').length, 1);
  });

  it('lists newest-first per thread and isolates threads', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_a', threadId: 'thr_1', catId: 'opus', manifest: makeManifest('thr_1'), createdAt: 10 });
    store.put({
      invocationId: 'inv_b',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: makeManifest('thr_1'),
      createdAt: 20,
    });
    store.put({ invocationId: 'inv_c', threadId: 'thr_2', catId: 'opus', manifest: makeManifest('thr_2') });

    const listed = store.listByThread('thr_1');
    assert.deepEqual(
      listed.map((r) => r.invocationId),
      ['inv_b', 'inv_a'],
    );
    assert.equal(store.listByThread('thr_2').length, 1);
  });

  it('reports health after initialize', async () => {
    const store = await openStore();
    assert.equal(store.health(), true);
  });
});

describe('F301: spill adoption rollup', () => {
  const NOW = 1_800_000_000_000;
  const HOUR = 3_600_000;
  const window = { windowStartMs: NOW - HOUR, windowEndMs: NOW + HOUR };

  /** Padded IDs so lexicographic order matches numeric order (sortable-ID contract). */
  function manifestWithSpill(threadId, { pointerShown = true, from = 'm-000', to = 'm-009' } = {}) {
    return {
      v: 1,
      threadId,
      inline: { burst: { count: 2, fromMessageId: 'm-010', toMessageId: 'm-011' }, anchors: [], pointers: [] },
      spill: [
        {
          kind: 'message_range',
          fromMessageId: from,
          toMessageId: to,
          count: 10,
          requiresChaining: false,
          expand: { tool: 'cat_cafe_get_thread_context', args: { threadId, messageId: to, before: 10, after: 0 } },
          reason: 'omitted',
          pointerShown,
        },
      ],
    };
  }

  it('counts an exact pointer follow', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_1', threadId: 'thr_1', catId: 'opus', manifest: manifestWithSpill('thr_1'), createdAt: NOW });
    store.recordSpillHit({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      messageId: 'm-009',
      before: 10,
      after: 0,
      outcome: 'ok',
      at: NOW + 100,
    });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.invocationsWithSpill, 1);
    assert.equal(rollup.invocationsWithVisiblePointer, 1);
    assert.equal(rollup.exactPointerFollows, 1);
    assert.equal(rollup.inRangeFollows, 0);
    assert.equal(rollup.pointerAdoptionRate, 1);
  });

  it('separates in-range paging from an exact follow', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_1', threadId: 'thr_1', catId: 'opus', manifest: manifestWithSpill('thr_1'), createdAt: NOW });
    store.recordSpillHit({ invocationId: 'inv_1', threadId: 'thr_1', messageId: 'm-004', outcome: 'ok', at: NOW + 1 });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.exactPointerFollows, 0);
    assert.equal(rollup.inRangeFollows, 1);
    assert.equal(rollup.pointerAdoptionRate, 0);
    assert.equal(rollup.rangeAdoptionRate, 1);
  });

  it('does not count a read outside every spilled range as adoption', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_1', threadId: 'thr_1', catId: 'opus', manifest: manifestWithSpill('thr_1'), createdAt: NOW });
    store.recordSpillHit({ invocationId: 'inv_1', threadId: 'thr_1', messageId: 'm-999', outcome: 'ok', at: NOW + 1 });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.unrelatedThreadReads, 1);
    assert.equal(rollup.pointerAdoptionRate, 0);
    assert.equal(rollup.rangeAdoptionRate, 0);
  });

  it('does not call a read inside a hidden range "unrelated"', async () => {
    const store = await openStore();
    // A burst_trim range has real address space but no pointer in the prompt.
    store.put({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: manifestWithSpill('thr_1', { pointerShown: false }),
      createdAt: NOW,
    });
    store.recordSpillHit({ invocationId: 'inv_1', threadId: 'thr_1', messageId: 'm-004', outcome: 'ok', at: NOW + 1 });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.unrelatedThreadReads, 0);
    assert.equal(rollup.invocationsWithVisiblePointer, 0);
    assert.equal(rollup.rangeAdoptionRate, 0);
  });

  it('excludes a pointer the prompt never showed from the denominator', async () => {
    const store = await openStore();
    store.put({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: manifestWithSpill('thr_1', { pointerShown: false }),
      createdAt: NOW,
    });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.invocationsWithSpill, 1);
    // Without this split the rate would read "ignored a pointer it never saw".
    assert.equal(rollup.invocationsWithVisiblePointer, 0);
    assert.equal(rollup.pointerAdoptionRate, 0);
  });

  it('flags a followed-but-dead pointer', async () => {
    const store = await openStore();
    store.put({ invocationId: 'inv_1', threadId: 'thr_1', catId: 'opus', manifest: manifestWithSpill('thr_1'), createdAt: NOW });
    store.recordSpillHit({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      messageId: 'm-009',
      outcome: 'not_found',
      at: NOW + 1,
    });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.failedPointerAttempts, 1);
    assert.equal(rollup.exactPointerFollows, 1);
  });

  it('counts window reads whose invocation has no manifest as orphans', async () => {
    const store = await openStore();
    store.recordSpillHit({ invocationId: 'inv_ghost', threadId: 'thr_1', messageId: 'm-001', outcome: 'ok', at: NOW });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.invocationsWithSpill, 0);
    assert.equal(rollup.orphanHits, 1);
  });

  it('ignores invocations that never spilled anything', async () => {
    const store = await openStore();
    store.put({
      invocationId: 'inv_1',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: makeManifest('thr_1', { spill: [] }),
      createdAt: NOW,
    });
    store.recordSpillHit({ invocationId: 'inv_1', threadId: 'thr_1', messageId: 'm-001', outcome: 'ok', at: NOW });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.invocationsWithSpill, 0);
    assert.equal(rollup.orphanHits, 0);
  });

  it('ignores manifests outside the window', async () => {
    const store = await openStore();
    store.put({
      invocationId: 'inv_old',
      threadId: 'thr_1',
      catId: 'opus',
      manifest: manifestWithSpill('thr_1'),
      createdAt: NOW - 10 * HOUR,
    });

    const rollup = store.getSpillAdoption(window);
    assert.equal(rollup.invocationsWithSpill, 0);
  });
});
