import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));

const { codexModelSlugs, useCodexModelCatalog, codexReasoningOptions } = await import('../useCodexModelCatalog');

function CatalogProbe({ enabled }: { enabled: boolean }) {
  const catalog = useCodexModelCatalog(enabled);
  return <output data-testid="models">{catalog?.models.map((model) => model.slug).join(',') ?? 'loading'}</output>;
}

describe('useCodexModelCatalog', () => {
  it('projects reasoning choices from the exact CLI model instead of an old family table', () => {
    const catalog = {
      provider: 'codex' as const,
      source: 'codex-cli' as const,
      freshness: 'fresh' as const,
      models: [{ slug: 'gpt-6.2-astra', displayName: 'Astra', supportedReasoningLevels: ['low', 'high', 'ultra'] }],
    };
    expect(codexReasoningOptions(catalog, 'openai/GPT-6.2-ASTRA')).toEqual(['low', 'high', 'ultra']);
    expect(codexReasoningOptions(null, 'gpt-6.2-astra')).toEqual(['low', 'medium', 'high', 'xhigh']);
  });
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    apiFetchMock.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('loads and exposes the backend-projected canonical slugs when enabled', async () => {
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        provider: 'codex',
        source: 'codex-cli',
        freshness: 'fresh',
        cliVersion: '0.147.0',
        models: [{ slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', supportedReasoningLevels: ['high'] }],
      }),
    });

    await act(async () => {
      root.render(<CatalogProbe enabled />);
    });

    expect(apiFetchMock).toHaveBeenCalledWith('/api/codex-model-catalog');
    expect(container.querySelector('[data-testid="models"]')?.textContent).toBe('gpt-6.1-sol');
  });

  it('does not call the API while the Codex model picker is closed', async () => {
    await act(async () => {
      root.render(<CatalogProbe enabled={false} />);
    });

    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('puts discovered canonical slugs first and keeps configured aliases as suggestions', () => {
    expect(
      codexModelSlugs(
        {
          provider: 'codex',
          source: 'codex-cli',
          freshness: 'fresh',
          models: [{ slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', supportedReasoningLevels: [] }],
        },
        ['gpt-5.6-sol', 'gpt-6.1-sol'],
      ),
    ).toEqual(['gpt-6.1-sol', 'gpt-5.6-sol']);
  });
});
