'use client';

import { useState } from 'react';
import type { CurationCandidate } from './knowledge-curation-types';
export function CurationSuggestionPanel({
  candidates,
  pendingCount,
  error,
  busy,
  onRetry,
  onOpen,
  onSnooze,
  includeHidden,
  onToggleHidden,
}: {
  candidates: CurationCandidate[];
  pendingCount: number;
  error: string | null;
  busy: boolean;
  onRetry: () => void;
  onOpen: (candidate: CurationCandidate) => void;
  onSnooze: (candidate: CurationCandidate, dismissed: boolean, snoozedUntil: string | null) => Promise<void>;
  includeHidden: boolean;
  onToggleHidden: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (error) {
    return (
      <div
        role="alert"
        className="mx-2 mb-2 rounded-lg border border-conn-red-bg bg-conn-red-bg/20 px-3 py-2 text-xs text-conn-red-text"
      >
        待整理资料暂时不可用：{error}
        <button type="button" onClick={onRetry} className="ml-2 underline">
          重试
        </button>
      </div>
    );
  }
  const visible = expanded ? candidates : candidates.slice(0, 3);
  return (
    <section aria-label="待整理资料" className="mx-2 mb-2 border-b border-[var(--console-border)] p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-cafe">
            待整理{' '}
            <span className="ml-1 rounded-full bg-[var(--console-active-bg)] px-1.5 py-0.5 text-micro text-[var(--console-button-emphasis)]">
              {pendingCount}
            </span>
          </h2>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onToggleHidden}
          className="text-xs text-cafe-accent underline disabled:opacity-40"
        >
          {includeHidden ? '只看待整理' : '查看已忽略 / 稍后提醒'}
        </button>
        {candidates.length > 3 && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="text-xs text-cafe-accent underline"
          >
            {expanded ? '收起' : '查看全部'}
          </button>
        )}
      </div>
      {visible.length === 0 ? (
        <p className="mt-3 text-xs text-cafe-muted">暂无待整理资料</p>
      ) : (
        <div className="mt-3 space-y-2">
          {visible.map((candidate) => (
            <CurationCandidateCard
              key={candidate.id}
              candidate={candidate}
              busy={busy}
              onOpen={onOpen}
              onSnooze={onSnooze}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function CurationCandidateCard({
  candidate,
  busy,
  onOpen,
  onSnooze,
}: {
  candidate: CurationCandidate;
  busy: boolean;
  onOpen: (candidate: CurationCandidate) => void;
  onSnooze: (candidate: CurationCandidate, dismissed: boolean, snoozedUntil: string | null) => Promise<void>;
}) {
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const snooze = async (dismissed: boolean, until: string | null) => {
    setSaving(true);
    try {
      await onSnooze(candidate, dismissed, until);
    } finally {
      setSaving(false);
    }
  };
  return (
    <article className="rounded-lg border border-cafe-subtle/70 bg-cafe-surface p-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-cafe">
            {candidate.content.replace(/^\[[^\]]+\]\s*/, '').slice(0, 150)}
          </p>
          <p className="mt-1 break-all text-micro text-cafe-muted">{candidate.source}</p>
        </div>
        <span className="shrink-0 text-micro text-cafe-muted">{candidate.status}</span>
      </div>
      <p className="mt-2 text-xs text-cafe-secondary">{candidate.reason}</p>
      {candidate.hidden && (
        <p className="mt-1 text-micro text-cafe-muted">{candidate.dismissed ? '已忽略' : '稍后提醒'}</p>
      )}
      {preview && (
        <div className="mt-2 rounded bg-cafe-surface-sunken/50 p-2 text-xs text-cafe">
          <p className="whitespace-pre-wrap break-words">{candidate.content}</p>
          <p className="mt-1 break-all text-micro text-cafe-muted">来源：{candidate.source}</p>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {candidate.hidden ? (
          <button
            type="button"
            disabled={busy || saving}
            onClick={() => void snooze(false, null)}
            className="text-micro text-cafe-accent underline disabled:opacity-40"
          >
            恢复提醒
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setPreview((value) => !value)}
              className="text-micro text-cafe-secondary underline"
            >
              {preview ? '收起原始内容' : '查看原始内容'}
            </button>
            <button
              type="button"
              disabled={busy || saving}
              onClick={() => onOpen(candidate)}
              className="rounded bg-cafe-accent px-2 py-1 text-micro font-semibold text-[var(--cafe-surface)] disabled:opacity-40"
            >
              交给 Agent 整理
            </button>
            <button
              type="button"
              disabled={busy || saving}
              onClick={() => void snooze(false, new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString())}
              className="text-micro text-cafe-muted underline disabled:opacity-40"
            >
              24 小时后提醒
            </button>
            <button
              type="button"
              disabled={busy || saving}
              onClick={() => void snooze(true, null)}
              className="text-micro text-cafe-muted underline disabled:opacity-40"
            >
              忽略
            </button>
          </>
        )}
      </div>
    </article>
  );
}
