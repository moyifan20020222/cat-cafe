import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const CATS = [{ id: 'cat-sol', displayName: '缅因猫', variantLabel: 'sol' }];

vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    cats: CATS,
    getCatById: (id: string) => CATS.find((cat) => cat.id === id),
  }),
}));

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

import { apiFetch } from '@/utils/api-client';
import { LlmCallDashboard } from '../LlmCallDashboard';

const T0 = 1_770_000_000_000;

function overview(overrides: Record<string, unknown> = {}) {
  return {
    window: { from: T0, to: T0 + 24 * 3_600_000 },
    bucketMs: 3_600_000,
    status: {
      total: 5,
      succeeded: 4,
      failed: 1,
      canceled: 0,
      canceledByUser: 0,
      running: 0,
      staleRunning: 0,
      terminal: 5,
      successRate: 0.8,
    },
    latency: { p50: 800, p95: 1200, p99: 2000, avg: 900 },
    tokens: {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 1000,
      cacheCreationTokens: 0,
      cacheReadShare: 0.5,
    },
    cost: { totalUsd: 0.05, avgUsdPerRun: 0.05, coveredRuns: 1 },
    tools: { calls: 4, errors: 0, wallMs: 900, errorRate: 0 },
    series: [
      { bucketStart: T0, runs: 2, failed: 0, inputTokens: 400, outputTokens: 80, costUsd: 0.02, p95Ms: 1000 },
      { bucketStart: T0 + 3_600_000, runs: 3, failed: 1, inputTokens: 600, outputTokens: 120, costUsd: 0.03, p95Ms: 1200 },
    ],
    byModel: [
      {
        key: 'claude-opus-4-6',
        provider: 'claude',
        model: 'claude-opus-4-6',
        catId: null,
        runs: 5,
        failed: 1,
        successRate: 0.8,
        latency: { p50: 800, p95: 1200, p99: 2000, avg: 900 },
        inputTokens: 1000,
        outputTokens: 200,
        costUsd: 0.05,
        costCoveredRuns: 1,
      },
    ],
    byCat: [],
    failedReasons: [{ reason: 'execution_error', count: 1 }],
    recent: [
      {
        runId: 'run_1',
        catId: 'cat-sol',
        provider: 'claude',
        model: 'claude-opus-4-6',
        startedAt: T0,
        endedAt: T0 + 1200,
        durationMs: 1200,
        status: 'succeeded',
        terminalReason: null,
        inputTokens: 200,
        outputTokens: 40,
        cacheReadTokens: 100,
        costUsd: 0.01,
        toolCallCount: 2,
        toolErrorCount: 0,
        toolWallMs: 300,
        toolsScanned: true,
      },
      {
        runId: 'run_2',
        catId: 'cat-sol',
        provider: null,
        model: null,
        startedAt: T0 + 1000,
        endedAt: T0 + 2200,
        durationMs: 1200,
        status: 'failed',
        terminalReason: 'execution_error',
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        costUsd: null,
        toolCallCount: 0,
        toolErrorCount: 0,
        toolWallMs: 0,
        toolsScanned: false,
      },
    ],
    coverage: {
      scanned: 5,
      cap: 20_000,
      truncated: false,
      missingUsage: 1,
      missingCost: 4,
      missingModel: 1,
      missingDuration: 0,
      staleRunning: 0,
    },
    storeAvailable: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('LlmCallDashboard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    Object.assign(globalThis as Record<string, unknown>, { React, IS_REACT_ACT_ENVIRONMENT: true });
  });

  afterAll(() => {
    delete (globalThis as Record<string, unknown>).React;
    delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.mocked(apiFetch).mockReset();
  });

  it('renders the relay-console numbers from the overview payload', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(overview()));
    await act(async () => {
      root.render(<LlmCallDashboard />);
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('调用看板');
    expect(text).toContain('80.0%');
    expect(text).toContain('1.2s');
    expect(text).toContain('$0.050');
    expect(text).toContain('1.2K');
    expect(text).toContain('execution_error');
  });

  it('shows an em dash when cost was never reported, instead of $0', async () => {
    const payload = overview({ cost: { totalUsd: 0, avgUsdPerRun: null, coveredRuns: 0 } });
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(payload));
    await act(async () => {
      root.render(<LlmCallDashboard />);
    });
    await flush();

    const cards = [...container.querySelectorAll('div')].filter((node) =>
      node.textContent?.includes('没有一条带回成本'),
    );
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.some((node) => node.textContent?.includes('—'))).toBe(true);
  });

  it('states what the sample is missing so the numbers stay honest', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(overview()));
    await act(async () => {
      root.render(<LlmCallDashboard />);
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('样本 5 条');
    expect(text).toContain('4 条没有成本数据');
    expect(text).toContain('1 条模型未知');
  });

  it('labels a zero-tool run as unscanned when the transcript was never read', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(overview()));
    await act(async () => {
      root.render(<LlmCallDashboard />);
    });
    await flush();

    expect(container.textContent).toContain('未扫描');
  });

  it('loads the tool timeline when a call is expanded', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (String(url).startsWith('/api/eval/runs/run_1')) {
        return jsonResponse({
          run: { ...overview().recent[0], usage: { inputTokens: 200 } },
          tools: [
            { seq: 1000, phase: 'execution', name: 'Bash', ms: 120, ok: 1, resultChars: 40, hits: null },
            { seq: 0, phase: 'context', name: 'memory.thread_lookup', ms: 8, ok: 1, resultChars: 12, hits: 3 },
          ],
        });
      }
      return jsonResponse(overview());
    });

    await act(async () => {
      root.render(<LlmCallDashboard />);
    });
    await flush();

    const row = [...container.querySelectorAll('button')].find((node) =>
      node.textContent?.includes('缅因猫'),
    );
    expect(row).toBeTruthy();
    await act(async () => {
      row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('Bash');
    expect(text).toContain('memory.thread_lookup');
    expect(text).toContain('前置');
    expect(text).toContain('120ms');
  });
});
