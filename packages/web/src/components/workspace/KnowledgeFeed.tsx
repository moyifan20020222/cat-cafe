'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { KnowledgeCurationPanel } from './KnowledgeCurationPanel';
import { type CollectionOption, type FeedTab, KnowledgeCard, type Marker } from './KnowledgeFeedCard';

interface FeedData {
  needsReview: Marker[];
  settled: Marker[];
  rejected: Marker[];
  stats: { decisions: number; lessons: number; methods: number; total: number };
}

/**
 * Phase H: Knowledge Emergence Feed component.
 * Displays inside Workspace panel when "知识" mode is active.
 */
export function KnowledgeFeed() {
  const [data, setData] = useState<FeedData | null>(null);
  const [activeTab, setActiveTab] = useState<FeedTab>('review');
  const [loading, setLoading] = useState(true);
  // pendingCount reserved for badge display in mode switcher
  const [, setPendingCount] = useState(0);
  const [collections, setCollections] = useState<CollectionOption[]>([]);
  const [approveErrors, setApproveErrors] = useState<Record<string, string>>({});
  const fetchFeed = useCallback(async () => {
    try {
      const res = await apiFetch('/api/knowledge/feed');
      if (res.ok) {
        const json = (await res.json()) as Partial<FeedData>;
        const normalized: FeedData = {
          needsReview: Array.isArray(json.needsReview) ? json.needsReview : [],
          settled: Array.isArray(json.settled) ? json.settled : [],
          rejected: Array.isArray(json.rejected) ? json.rejected : [],
          stats: json.stats ?? { decisions: 0, lessons: 0, methods: 0, total: 0 },
        };
        setData(normalized);
        setPendingCount(normalized.needsReview.length);
      }
    } catch {
      // fail-open
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFeed();
    const interval = setInterval(fetchFeed, 60000);
    return () => clearInterval(interval);
  }, [fetchFeed]);

  useEffect(() => {
    (async () => {
      try {
        const res = await apiFetch('/api/library/catalog');
        if (res.ok) {
          const json = await res.json();
          const active = (json.collections ?? [])
            .filter((c: { manifest: { status?: string } }) => (c.manifest.status ?? 'active') === 'active')
            .map((c: { manifest: CollectionOption }) => ({
              id: c.manifest.id,
              displayName: c.manifest.displayName,
              sensitivity: c.manifest.sensitivity,
            }));
          setCollections(active);
        }
      } catch {
        // fail-open
      }
    })();
  }, []);

  const handleApprove = useCallback(
    async (markerId: string, targetCollectionId?: string) => {
      try {
        setApproveErrors((prev) => {
          const next = { ...prev };
          delete next[markerId];
          return next;
        });

        const payload: Record<string, unknown> = { markerId };
        if (targetCollectionId) payload.targetCollectionId = targetCollectionId;

        const res = await apiFetch('/api/knowledge/approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const err = await res.json();
          if (res.status === 400 && typeof err.error === 'string' && err.error.includes('visibility-widening')) {
            const confirmed = globalThis.confirm(err.detail ?? 'This action widens visibility. Proceed?');
            if (!confirmed) return;

            const retryRes = await apiFetch('/api/knowledge/approve', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...payload, confirmVisibilityWidening: true }),
            });
            if (!retryRes.ok) {
              const retryErr = await retryRes.json();
              setApproveErrors((prev) => ({ ...prev, [markerId]: retryErr.error ?? 'Approve failed' }));
              return;
            }
          } else {
            setApproveErrors((prev) => ({ ...prev, [markerId]: err.error ?? 'Approve failed' }));
            return;
          }
        }

        fetchFeed();
      } catch {
        // fail-open
      }
    },
    [fetchFeed],
  );

  const handleReject = useCallback(
    async (markerId: string) => {
      try {
        await apiFetch('/api/knowledge/reject', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ markerId }),
        });
        fetchFeed();
      } catch {
        // fail-open
      }
    },
    [fetchFeed],
  );

  const handleUndo = useCallback(
    async (markerId: string) => {
      try {
        await apiFetch('/api/knowledge/undo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ markerId }),
        });
        fetchFeed();
      } catch {
        // fail-open
      }
    },
    [fetchFeed],
  );

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-cafe-interactive/40 text-xs">
        Loading knowledge feed...
      </div>
    );
  }

  const tabs: Array<{ key: FeedTab; label: string; count?: number }> = [
    { key: 'review', label: '待确认', count: data?.needsReview.length },
    { key: 'settled', label: '已确认', count: data?.settled.length },
    { key: 'frequent', label: '高频' },
    { key: 'upgrade', label: '升级' },
  ];

  const currentItems =
    activeTab === 'review' ? (data?.needsReview ?? []) : activeTab === 'settled' ? (data?.settled ?? []) : []; // 高频 + 升级 tabs: data source not yet implemented

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <KnowledgeCurationPanel />
      {/* Tabs */}
      <div className="flex border-b border-cafe-subtle/40">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            className={`flex items-center gap-1 px-2 py-1.5 text-xs font-medium transition-colors ${
              activeTab === tab.key
                ? 'border-b-2 border-[var(--console-button-emphasis)] text-[var(--console-button-emphasis)]'
                : 'text-cafe-muted hover:text-cafe-secondary'
            }`}
          >
            {tab.label}
            {tab.count != null && tab.count > 0 && (
              <span
                className={`text-micro rounded-full px-1.5 py-0.5 ${
                  activeTab === tab.key
                    ? 'bg-[var(--console-active-bg)] text-[var(--console-button-emphasis)]'
                    : 'bg-cafe-surface-sunken/60 text-cafe-interactive/50'
                }`}
              >
                {tab.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Feed items */}
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-2">
        {currentItems.length === 0 ? (
          <div className="text-center text-cafe-interactive/40 text-xs py-8">
            {activeTab === 'review'
              ? '没有待确认的知识'
              : activeTab === 'frequent'
                ? '高频命中统计即将上线'
                : activeTab === 'upgrade'
                  ? '值得升级的知识即将上线'
                  : '暂无数据'}
          </div>
        ) : (
          currentItems.map((marker) => (
            <KnowledgeCard
              key={marker.id}
              marker={marker}
              tab={activeTab}
              collections={collections}
              error={approveErrors[marker.id]}
              onApprove={handleApprove}
              onReject={handleReject}
              onUndo={handleUndo}
            />
          ))
        )}
      </div>

      {/* Stats bar */}
      {data?.stats && (
        <div className="flex items-center justify-center gap-3 px-3 py-1.5 border-t border-cafe-subtle/40 bg-cafe-surface/30">
          <span className="text-micro font-semibold text-[var(--semantic-info)]">{data.stats.decisions} decisions</span>
          <span className="text-micro font-semibold text-conn-amber-text">{data.stats.lessons} lessons</span>
          <span className="text-micro font-semibold text-conn-green-text">{data.stats.methods} methods</span>
        </div>
      )}
    </div>
  );
}
