'use client';

import { getCliEffortOptionsForProvider, normalizeModelSlug } from '@cat-cafe/shared';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

export interface CodexModelCatalogEntry {
  slug: string;
  displayName: string;
  defaultReasoningLevel?: string;
  supportedReasoningLevels: string[];
}

export interface CodexModelCatalog {
  provider: 'codex';
  source: 'codex-cli' | 'template-fallback';
  freshness: 'fresh' | 'stale' | 'fallback';
  cliVersion?: string;
  fetchedAt?: string;
  warning?: string;
  models: CodexModelCatalogEntry[];
}

export function codexReasoningOptions(catalog: CodexModelCatalog | null, model: string) {
  const entry =
    catalog?.source === 'codex-cli'
      ? catalog.models.find((item) => normalizeModelSlug(item.slug) === normalizeModelSlug(model))
      : undefined;
  return getCliEffortOptionsForProvider('openai', model, entry?.supportedReasoningLevels);
}

export function codexModelSlugs(catalog: CodexModelCatalog | null, configuredModels: readonly string[] = []): string[] {
  return [...new Set([...(catalog?.models.map((model) => model.slug) ?? []), ...configuredModels])];
}

/** Load the server-projected Codex CLI catalog only while a Codex model picker is visible. */
export function useCodexModelCatalog(enabled: boolean): CodexModelCatalog | null {
  const [catalog, setCatalog] = useState<CodexModelCatalog | null>(null);

  useEffect(() => {
    if (!enabled) {
      setCatalog(null);
      return;
    }

    let cancelled = false;
    apiFetch('/api/codex-model-catalog')
      .then(async (response) => {
        if (!response.ok) throw new Error(`Codex model catalog request failed (${response.status})`);
        return (await response.json()) as CodexModelCatalog;
      })
      .then((result) => {
        if (!cancelled && result.provider === 'codex' && Array.isArray(result.models)) setCatalog(result);
      })
      .catch(() => {
        if (!cancelled) setCatalog(null);
      });

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return catalog;
}
