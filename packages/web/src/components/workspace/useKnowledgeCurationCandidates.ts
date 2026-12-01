'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { type CurationCandidates, curationApiError, isCurationRevision } from './knowledge-curation-types';

const CURATION_UPDATED_EVENT = 'catcafe:knowledge-curation-updated';

async function fetchCandidates(signal: AbortSignal, includeHidden: boolean): Promise<CurationCandidates> {
  const response = await apiFetch(`/api/knowledge/curation-candidates${includeHidden ? '?includeHidden=true' : ''}`, {
    signal,
  });
  if (!response.ok) throw await curationApiError(response, '无法加载待整理资料');
  const body = (await response.json()) as CurationCandidates;
  if (
    typeof body.ownerScopeKey !== 'string' ||
    !/^[a-f0-9]{64}$/.test(body.ownerScopeKey) ||
    !Array.isArray(body.candidates) ||
    !Number.isInteger(body.pendingCount) ||
    body.pendingCount < 0 ||
    body.candidates.some(
      (item) =>
        !item ||
        typeof item.id !== 'string' ||
        !isCurationRevision(item.revision) ||
        typeof item.content !== 'string' ||
        typeof item.source !== 'string' ||
        typeof item.reason !== 'string',
    )
  ) {
    throw new Error('待整理资料响应不完整，请重试');
  }
  return body;
}

export function notifyCurationUpdated(): void {
  window.dispatchEvent(new Event(CURATION_UPDATED_EVENT));
}

export function useKnowledgeCurationCandidates(includeHidden = false) {
  const [data, setData] = useState<CurationCandidates | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const requestNumber = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    const requestId = ++requestNumber.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const body = await fetchCandidates(controller.signal, includeHidden);
      if (requestId !== requestNumber.current) return;
      setData(body);
      setError(null);
    } catch (reason) {
      if (requestId !== requestNumber.current || controller.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : '无法加载待整理资料');
    } finally {
      if (requestId === requestNumber.current) setLoading(false);
    }
  }, [includeHidden]);

  useEffect(() => {
    void refresh();
    const onUpdated = () => void refresh();
    const interval = setInterval(onUpdated, 60_000);
    window.addEventListener(CURATION_UPDATED_EVENT, onUpdated);
    return () => {
      ++requestNumber.current;
      abortRef.current?.abort();
      clearInterval(interval);
      window.removeEventListener(CURATION_UPDATED_EVENT, onUpdated);
    };
  }, [refresh]);

  return { data, error, loading, refresh };
}
