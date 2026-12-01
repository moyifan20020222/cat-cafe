'use client';

import { useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { CurationSuggestionPanel } from './CurationSuggestionPanel';
import { KnowledgeCurationDialog } from './KnowledgeCurationDialog';
import { type CurationCandidate, curationApiError } from './knowledge-curation-types';
import { notifyCurationUpdated, useKnowledgeCurationCandidates } from './useKnowledgeCurationCandidates';

export function KnowledgeCurationPanel() {
  const [includeHidden, setIncludeHidden] = useState(false);
  const { data, error, loading, refresh } = useKnowledgeCurationCandidates(includeHidden);
  const [candidate, setCandidate] = useState<CurationCandidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);

  const savePreference = async (item: CurationCandidate, dismissed: boolean, snoozedUntil: string | null) => {
    setPreferenceError(null);
    try {
      const response = await apiFetch('/api/knowledge/curation-preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markerId: item.id, expectedRevision: item.revision, dismissed, snoozedUntil }),
      });
      if (!response.ok) throw await curationApiError(response, '无法保存提醒设置，请重试');
      notifyCurationUpdated();
    } catch (reason) {
      setPreferenceError(reason instanceof Error ? reason.message : '无法保存提醒设置，请重试');
      void refresh();
    }
  };

  if (loading)
    return (
      <p aria-live="polite" className="px-3 py-2 text-xs text-cafe-muted">
        正在加载待整理资料…
      </p>
    );
  return (
    <div className="max-h-[45%] shrink-0 overflow-y-auto">
      <CurationSuggestionPanel
        candidates={data?.candidates ?? []}
        pendingCount={data?.pendingCount ?? 0}
        error={error}
        busy={busy}
        onRetry={() => void refresh()}
        onOpen={setCandidate}
        onSnooze={savePreference}
        includeHidden={includeHidden}
        onToggleHidden={() => setIncludeHidden((value) => !value)}
      />
      {preferenceError && (
        <p role="alert" className="mx-2 mb-2 rounded-lg bg-conn-red-bg/30 px-3 py-2 text-xs text-conn-red-text">
          {preferenceError}
        </p>
      )}
      {candidate && (
        <KnowledgeCurationDialog
          open
          candidate={candidate}
          ownerScopeKey={data?.ownerScopeKey ?? ''}
          onClose={() => setCandidate(null)}
          onBusyChange={setBusy}
        />
      )}
    </div>
  );
}
