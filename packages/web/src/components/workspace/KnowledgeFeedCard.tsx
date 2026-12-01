'use client';

import { useState } from 'react';

export interface Marker {
  id: string;
  content: string;
  source: string;
  status: string;
  targetKind?: string;
  sourceCollectionId?: string;
  sourceSensitivity?: string;
  createdAt: string;
}

export interface CollectionOption {
  id: string;
  displayName: string;
  sensitivity: string;
}

export type FeedTab = 'review' | 'settled' | 'frequent' | 'upgrade';

/** Single knowledge card */
export function KnowledgeCard({
  marker,
  tab,
  collections,
  error,
  onApprove,
  onReject,
  onUndo,
}: {
  marker: Marker;
  tab: FeedTab;
  collections: CollectionOption[];
  error?: string;
  onApprove: (id: string, collectionId?: string) => void;
  onReject: (id: string) => void;
  onUndo: (id: string) => void;
}) {
  const [selectedCollection, setSelectedCollection] = useState('');
  const isPrivateSource = marker.sourceSensitivity === 'private' || marker.sourceSensitivity === 'restricted';
  // Parse kind from content: "[decision] title: claim"
  const kindMatch = marker.content.match(/^\[(decision|lesson|method)\]\s*/i);
  const kind = kindMatch?.[1]?.toLowerCase() ?? 'lesson';
  const title = marker.content.replace(/^\[(decision|lesson|method)\]\s*/i, '');

  const kindColors = {
    decision: { bg: 'bg-conn-blue-bg', text: 'text-[var(--semantic-info)]' },
    lesson: { bg: 'bg-conn-amber-bg', text: 'text-conn-amber-text' },
    method: { bg: 'bg-conn-green-bg', text: 'text-conn-green-text' },
  };
  const colors = kindColors[kind as keyof typeof kindColors] ?? kindColors.lesson;

  return (
    <div className="bg-cafe-surface rounded-lg border border-cafe-subtle/60 p-2.5 space-y-1.5">
      {/* Top row: kind badge + status */}
      <div className="flex items-center justify-between">
        <span className={`text-micro font-semibold px-1.5 py-0.5 rounded-full ${colors.bg} ${colors.text}`}>
          {kind}
        </span>
        {tab === 'settled' && (
          <span className="text-micro font-medium text-conn-green-text bg-conn-green-bg px-1.5 py-0.5 rounded-full flex items-center gap-0.5">
            <span>&#10003;</span> 已确认
          </span>
        )}
      </div>

      {/* Title */}
      <div className="text-xs font-semibold text-cafe-black leading-snug">{title}</div>

      {/* Source */}
      <div className="text-micro text-cafe-interactive/40">{marker.source}</div>

      {/* Actions */}
      {tab === 'review' && (
        <div className="space-y-1.5 pt-0.5">
          {collections.length > 0 && (
            <select
              value={selectedCollection}
              onChange={(e) => setSelectedCollection(e.target.value)}
              className="w-full text-micro bg-cafe-surface-sunken/40 border border-cafe-subtle/60 rounded px-1.5 py-1 text-cafe-interactive/70"
            >
              <option value="" disabled={isPrivateSource}>
                自动选择
              </option>
              {collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName} ({c.sensitivity})
                </option>
              ))}
            </select>
          )}
          {error && <div className="text-micro text-conn-red-text bg-conn-red-bg/30 rounded px-1.5 py-1">{error}</div>}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => onApprove(marker.id, selectedCollection || undefined)}
              className="text-micro font-semibold text-[var(--cafe-surface)] bg-cafe-accent rounded px-2 py-1 hover:opacity-90 transition-opacity"
            >
              Approve
            </button>
            <button
              type="button"
              onClick={() => onReject(marker.id)}
              className="text-micro font-medium text-cafe-interactive/50 hover:text-cafe-interactive/80 transition-colors px-1.5 py-1"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {tab === 'settled' && (
        <div className="flex items-center justify-end">
          <button
            type="button"
            onClick={() => onUndo(marker.id)}
            className="text-micro font-medium text-cafe-accent hover:underline"
          >
            撤回
          </button>
        </div>
      )}
    </div>
  );
}
