/**
 * F302 Phase A: read-only surface for the run ledger.
 *
 * Two endpoints, deliberately narrow — the ledger is a *descriptive* store and
 * this route does not interpret it. No scores, no ranking, no verdict: those
 * belong to the F192 eval domains (Signal ≠ Truth).
 *
 *   GET /api/eval/runs       — filtered list, newest first
 *   GET /api/eval/runs/:id   — one run + its tool timeline
 *
 * Session auth for the same reason as /api/telemetry/*: a run row reveals what
 * a cat did and what it cost, which is operator-visible but not public.
 */

import type { FastifyPluginAsync } from 'fastify';
import type { EvalRunStatus, IEvalRunStore } from '../domains/memory/EvalRunStore.js';
import { computeEvalOverview } from '../domains/memory/eval-run-stats.js';

export interface EvalRunRoutesOptions {
  /** F302 run ledger. Absent in isolated test wiring — routes then answer 503. */
  evalRunStore?: IEvalRunStore | null;
}

const VALID_STATUSES: ReadonlySet<string> = new Set(['running', 'succeeded', 'failed', 'canceled', 'canceled_by_user']);

function requireSession(
  request: import('fastify').FastifyRequest,
  reply: import('fastify').FastifyReply,
): string | null {
  const userId = (request as import('fastify').FastifyRequest & { sessionUserId?: string }).sessionUserId;
  if (!userId) {
    reply.status(401).send({ error: 'Session required' });
    return null;
  }
  return userId;
}

/** Query strings are strings; NaN means "absent", not 0. */
function optionalInt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

export const evalRunRoutes: FastifyPluginAsync<EvalRunRoutesOptions> = async (app, opts) => {
  /**
   * GET /api/eval/overview — the relay-console numbers for one window.
   *
   * Query params (all optional):
   *   hours  — lookback window, 1..720, default 24
   *   since/until — explicit epoch ms window (overrides hours)
   *   catId  — one agent
   *   model  — one model id
   *   recent — rows in the tail table, 1..200, default 20
   *
   * Percentiles need the whole window, so this reads `scanRuns` (bounded at
   * 20k) rather than the 1000-row table endpoint. When the cap is hit the
   * response says `coverage.truncated` — a silently sampled p95 is a lie.
   */
  app.get<{
    Querystring: {
      hours?: string;
      since?: string;
      until?: string;
      catId?: string;
      model?: string;
      recent?: string;
    };
  }>('/api/eval/overview', async (request, reply) => {
    if (!requireSession(request, reply)) return;
    const store = opts.evalRunStore;
    if (!store) return reply.status(503).send({ error: 'Run ledger unavailable' });

    const until = optionalInt(request.query.until) ?? Date.now();
    const hours = Math.max(1, Math.min(720, optionalInt(request.query.hours) ?? 24));
    const since = optionalInt(request.query.since) ?? until - hours * 3_600_000;
    if (since >= until) return reply.status(400).send({ error: 'since must be earlier than until' });

    try {
      const cap = 20_000;
      const rows = store.scanRuns(
        {
          since,
          until,
          ...(request.query.catId ? { catId: request.query.catId } : {}),
          ...(request.query.model ? { model: request.query.model } : {}),
        },
        cap,
      );
      const overview = computeEvalOverview({
        rows,
        window: { from: since, to: until },
        cap,
        recentLimit: optionalInt(request.query.recent) ?? 20,
      });
      // A reachable store with zero rows and an unreachable one both return an
      // empty overview; only this flag tells the UI which one it is looking at.
      return { ...overview, storeAvailable: store.health() };
    } catch (err) {
      request.log.warn({ err }, '[F302] overview aggregation failed');
      return reply.status(500).send({ error: 'Run ledger read failed' });
    }
  });

  /**
   * GET /api/eval/runs — list runs.
   *
   * Query params (all optional):
   *   catId      — exact agent id
   *   status     — one status or a comma-separated set (e.g. `failed,canceled`)
   *   since/until— epoch ms, half-open [since, until)
   *   variantId  — experiment arm
   *   parentInvocationId — one request's rows (all cats of a single user turn)
   *   limit      — 1..1000, default 100
   */
  app.get<{
    Querystring: {
      catId?: string;
      status?: string;
      since?: string;
      until?: string;
      variantId?: string;
      parentInvocationId?: string;
      limit?: string;
    };
  }>('/api/eval/runs', async (request, reply) => {
    if (!requireSession(request, reply)) return;
    const store = opts.evalRunStore;
    if (!store) return reply.status(503).send({ error: 'Run ledger unavailable' });

    // "Everything that happened in this turn" is the question the ledger exists
    // to answer, and it is keyed by the request id — not by cat or by time.
    if (request.query.parentInvocationId) {
      try {
        return { runs: store.getRunsByParent(request.query.parentInvocationId) };
      } catch (err) {
        request.log.warn({ err }, '[F302] run list by parent failed');
        return reply.status(500).send({ error: 'Run ledger read failed' });
      }
    }

    const rawStatuses = (request.query.status ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const invalid = rawStatuses.filter((value) => !VALID_STATUSES.has(value));
    if (invalid.length > 0) {
      return reply.status(400).send({ error: `Unknown status: ${invalid.join(', ')}` });
    }

    try {
      const runs = store.listRuns({
        ...(request.query.catId ? { catId: request.query.catId } : {}),
        ...(rawStatuses.length > 0 ? { status: rawStatuses as EvalRunStatus[] } : {}),
        ...(optionalInt(request.query.since) !== undefined ? { since: optionalInt(request.query.since) } : {}),
        ...(optionalInt(request.query.until) !== undefined ? { until: optionalInt(request.query.until) } : {}),
        ...(request.query.variantId ? { variantId: request.query.variantId } : {}),
        limit: optionalInt(request.query.limit) ?? 100,
      });
      return { runs };
    } catch (err) {
      request.log.warn({ err }, '[F302] run list failed');
      return reply.status(500).send({ error: 'Run ledger read failed' });
    }
  });

  /** GET /api/eval/runs/:runId — one run with its tool timeline (payload-free). */
  app.get<{ Params: { runId: string } }>('/api/eval/runs/:runId', async (request, reply) => {
    if (!requireSession(request, reply)) return;
    const store = opts.evalRunStore;
    if (!store) return reply.status(503).send({ error: 'Run ledger unavailable' });

    try {
      const run = store.getRun(request.params.runId);
      if (!run) return reply.status(404).send({ error: 'Run not found' });
      return { run, tools: store.getTools(run.runId) };
    } catch (err) {
      request.log.warn({ err, runId: request.params.runId }, '[F302] run read failed');
      return reply.status(500).send({ error: 'Run ledger read failed' });
    }
  });
};
