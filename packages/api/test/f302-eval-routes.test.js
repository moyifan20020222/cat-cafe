// @ts-check

/**
 * F302 dashboard route contract: auth first, then availability, then numbers.
 * Uses Fastify injection — no socket, no real ledger beyond a temp sqlite file.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { EvalRunStore } from '../dist/domains/memory/EvalRunStore.js';
import { evalRunRoutes } from '../dist/routes/eval-runs.js';

const T0 = 1_770_000_000_000;
const HOUR = 3_600_000;

async function makeApp(store) {
  const app = Fastify();
  // Stand-in for the session plugin: the route only reads `sessionUserId`.
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-test-user']) {
      /** @type {any} */ (request).sessionUserId = request.headers['x-test-user'];
    }
  });
  await app.register(evalRunRoutes, store === undefined ? {} : { evalRunStore: store });
  return app;
}

async function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'F302-routes-'));
  const store = new EvalRunStore(join(dir, 'event-memory.sqlite'));
  await store.initialize();
  return store;
}

function seed(store, overrides = {}) {
  const runId = overrides.runId ?? `run_${Math.random().toString(16).slice(2)}`;
  const startedAt = overrides.startedAt ?? Date.now() - HOUR;
  store.startRun({
    runId,
    parentInvocationId: 'req_1',
    threadId: 'thr_1',
    catId: overrides.catId ?? 'opus',
    provider: 'claude',
    model: overrides.model ?? 'claude-opus-4-6',
    startedAt,
  });
  store.finalizeRun({
    runId,
    status: overrides.status ?? 'succeeded',
    endedAt: startedAt + (overrides.durationMs ?? 1200),
    durationMs: overrides.durationMs ?? 1200,
    usage: overrides.usage ?? { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
    ...(overrides.terminalReason ? { terminalReason: overrides.terminalReason } : {}),
  });
  return runId;
}

describe('F302 dashboard route', () => {
  let app;
  let store;

  beforeEach(async () => {
    store = await makeStore();
    app = await makeApp(store);
  });

  after(async () => {
    await app?.close();
  });

  it('requires a session before touching the ledger', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/eval/overview' });
    assert.equal(response.statusCode, 401);
  });

  it('answers 503 when no ledger is wired', async () => {
    const bare = await makeApp(undefined);
    const response = await bare.inject({
      method: 'GET',
      url: '/api/eval/overview',
      headers: { 'x-test-user': 'u1' },
    });
    assert.equal(response.statusCode, 503);
    await bare.close();
  });

  it('aggregates the window and returns the relay-console shape', async () => {
    seed(store, { durationMs: 1000 });
    seed(store, { durationMs: 3000, status: 'failed', terminalReason: 'execution_error' });
    seed(store, { model: 'claude-haiku-4-5', usage: { inputTokens: 50, outputTokens: 5 } });

    const response = await app.inject({
      method: 'GET',
      url: '/api/eval/overview?hours=2',
      headers: { 'x-test-user': 'u1' },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.storeAvailable, true);
    assert.equal(body.status.total, 3);
    assert.equal(body.status.failed, 1);
    assert.equal(body.status.successRate, 2 / 3);
    assert.equal(body.byModel.length, 2);
    assert.equal(body.coverage.missingCost, 1);
    assert.ok(Array.isArray(body.series));
    assert.ok(body.series.length >= 1);
    assert.ok(Array.isArray(body.recent));
  });

  it('filters by cat and by model', async () => {
    seed(store, { catId: 'opus' });
    seed(store, { catId: 'sonnet', model: 'claude-sonnet-4-5' });

    const byCat = await app.inject({
      method: 'GET',
      url: '/api/eval/overview?hours=2&catId=sonnet',
      headers: { 'x-test-user': 'u1' },
    });
    assert.equal(byCat.json().status.total, 1);

    const byModel = await app.inject({
      method: 'GET',
      url: '/api/eval/overview?hours=2&model=claude-sonnet-4-5',
      headers: { 'x-test-user': 'u1' },
    });
    assert.equal(byModel.json().status.total, 1);
  });

  it('rejects an inverted window instead of returning a plausible empty chart', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/eval/overview?since=${T0 + HOUR}&until=${T0}`,
      headers: { 'x-test-user': 'u1' },
    });
    assert.equal(response.statusCode, 400);
  });

  it('keeps the run-detail endpoint intact', async () => {
    const runId = seed(store, {});
    const response = await app.inject({
      method: 'GET',
      url: `/api/eval/runs/${runId}`,
      headers: { 'x-test-user': 'u1' },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().run.runId, runId);
    assert.deepEqual(response.json().tools, []);
  });
});
