'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCatData } from '@/hooks/useCatData';
import { CURATION_OUTPUT_LABELS, type CurationCandidate, type CurationOutputKind } from './knowledge-curation-types';
import { type CreationAttempt, useKnowledgeCurationSubmission } from './useKnowledgeCurationSubmission';

interface Props {
  open: boolean;
  candidate: CurationCandidate;
  ownerScopeKey: string;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
}

function submissionLabel(busy: boolean, threadId: string | null, prepared: boolean): string {
  if (busy) return prepared || threadId ? '正在提交…' : '正在准备…';
  return threadId ? '重试发送' : prepared ? '确认并开始整理' : '预览整理任务';
}

function CreationAttemptNotice({
  attempt,
  threadId,
  onAcknowledge,
}: {
  attempt: CreationAttempt | null;
  threadId: string | null;
  onAcknowledge: () => void;
}) {
  if (!attempt) return null;
  if (threadId) {
    return (
      <section className="rounded-lg border border-cafe bg-cafe-surface-sunken/40 p-3 text-sm text-cafe">
        已有整理对话，避免重复创建。
        <a className="ml-1 text-cafe-accent underline" href={`/thread/${encodeURIComponent(threadId)}`}>
          打开该对话
        </a>
        <button type="button" onClick={onAcknowledge} className="ml-3 text-xs text-cafe-muted underline">
          我已查看，创建另一份整理任务
        </button>
      </section>
    );
  }
  return (
    <section role="alert" className="space-y-2 rounded-lg bg-conn-amber-bg/40 p-3 text-sm text-cafe">
      <p>浏览器记录到此前启动过整理任务，但无法确认当前账号对应的对话。请先检查当前对话列表，避免重复创建。</p>
      <a href="/" className="text-xs text-cafe-accent underline">
        查看对话列表
      </a>
      <button type="button" onClick={onAcknowledge} className="text-xs text-cafe-accent underline">
        我已检查列表且没有新对话，允许重新创建
      </button>
    </section>
  );
}

export function KnowledgeCurationDialog({ open, candidate, ownerScopeKey, onClose, onBusyChange }: Props) {
  const { cats, isLoading, hasFetched, refresh } = useCatData();
  const availableCats = cats.filter((cat) => cat.roster?.available !== false);
  const [catId, setCatId] = useState('');
  const [outputKind, setOutputKind] = useState<CurationOutputKind>('method');
  const [instructions, setInstructions] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);
  const selectedCat = availableCats.find((cat) => cat.id === catId) ?? availableCats[0];
  const {
    busy,
    busyRef,
    error,
    threadId,
    prepared,
    creationAttempt,
    attemptLoaded,
    acknowledgeUncertainCreate,
    submit,
  } = useKnowledgeCurationSubmission({
    candidate,
    ownerScopeKey,
    catId: selectedCat?.id,
    canSubmit: hasFetched,
    outputKind,
    instructions,
    onBusyChange,
    onComplete: onClose,
  });

  useEffect(() => {
    if (!open) return;
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.querySelector<HTMLElement>('button:not(:disabled), select:not(:disabled)')?.focus();
    return () => returnFocus?.focus();
  }, [open]);
  useEffect(() => {
    if (busy) panelRef.current?.focus();
  }, [busy]);

  const close = () => {
    if (!busyRef.current) onClose();
  };
  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--console-overlay-medium)] p-3 backdrop-blur-sm">
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="curation-dialog-title"
        className="flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-cafe bg-[var(--console-panel-bg)] shadow-xl"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
          if (event.key !== 'Tab') return;
          const focusable = panelRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]',
          );
          if (!focusable?.length) {
            event.preventDefault();
            return;
          }
          const first = focusable?.[0];
          const last = focusable?.[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <header className="flex items-start justify-between gap-4 border-b border-cafe px-5 py-4">
          <div>
            <h2 id="curation-dialog-title" className="font-semibold text-cafe">
              交给 Agent 整理
            </h2>
            <p className="mt-1 text-xs text-cafe-secondary">产物先作为草稿，审阅后再决定入库或启用。</p>
            <p className="mt-1 text-xs text-cafe-secondary">
              整理结果将分别列出触发条件、执行内容、适用范围、来源及验证方式。
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            disabled={busy}
            className="text-sm text-cafe-secondary disabled:opacity-40"
          >
            关闭
          </button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <section className="rounded-lg border border-cafe bg-cafe-surface-sunken/40 p-3">
            <p className="text-xs font-semibold text-cafe">本次资料</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm text-cafe">{candidate.content.slice(0, 600)}</p>
            <p className="mt-2 break-all text-xs text-cafe-muted">来源：{candidate.source}</p>
          </section>
          <fieldset disabled={busy || threadId !== null} className="space-y-4 disabled:opacity-70">
            <label className="block text-sm text-cafe">
              整理为
              <select
                value={outputKind}
                onChange={(event) => setOutputKind(event.target.value as CurationOutputKind)}
                className="mt-1 w-full rounded-lg border border-cafe bg-cafe-surface p-2 text-cafe"
              >
                {Object.entries(CURATION_OUTPUT_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm text-cafe">
              执行 Agent
              <select
                value={selectedCat?.id ?? ''}
                onChange={(event) => setCatId(event.target.value)}
                disabled={isLoading || !hasFetched || availableCats.length === 0}
                className="mt-1 w-full rounded-lg border border-cafe bg-cafe-surface p-2 text-cafe"
              >
                {availableCats.length === 0 && <option value="">{isLoading ? '正在加载成员…' : '没有可用成员'}</option>}
                {availableCats.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.displayName}
                    {cat.variantLabel ? `（${cat.variantLabel}）` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm text-cafe">
              补充要求（可选）
              <textarea
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                maxLength={3000}
                rows={3}
                className="mt-1 w-full resize-y rounded-lg border border-cafe bg-cafe-surface p-2 text-cafe"
                placeholder="例如：只适用于这个项目，保留尚未核实的部分。"
              />
            </label>
          </fieldset>
          <CreationAttemptNotice
            attempt={creationAttempt}
            threadId={threadId}
            onAcknowledge={acknowledgeUncertainCreate}
          />
          {prepared && (
            <section
              aria-label="已核验整理来源"
              className="space-y-2 rounded-lg border border-cafe bg-cafe-surface-sunken/40 p-3"
            >
              <p className="text-xs font-semibold text-cafe">请确认本次发送的来源摘要</p>
              {prepared.sources.map((source) => (
                <div key={source.id} className="text-xs text-cafe-secondary">
                  <p className="whitespace-pre-wrap break-words">
                    {source.summary}
                    {source.truncated ? '…（摘要，完整内容将随任务发送）' : ''}
                  </p>
                  <p className="mt-1 break-all text-cafe-muted">
                    来源：{source.source} · {source.id}
                  </p>
                </div>
              ))}
            </section>
          )}
          {!isLoading && !hasFetched && (
            <p role="alert" className="text-sm text-conn-red-text">
              成员列表尚未确认。
              <button type="button" onClick={() => void refresh()} className="ml-2 underline">
                重新加载成员
              </button>
            </p>
          )}
          <p className="text-xs text-cafe-muted">
            将创建一个整理对话，仅向所选 Agent 发送这些资料。执行过程、补充问题和草稿都在该对话中查看。
          </p>
          {threadId && (
            <p className="text-xs text-cafe-secondary">
              已创建对话，重试会继续使用它。
              <a className="ml-2 text-cafe-accent underline" href={`/thread/${encodeURIComponent(threadId)}`}>
                查看整理对话
              </a>
            </p>
          )}
          {error && (
            <p role="alert" className="rounded-lg bg-conn-red-bg/30 p-3 text-sm text-conn-red-text">
              {error}
            </p>
          )}
        </div>
        <footer className="flex shrink-0 items-center justify-end gap-3 border-t border-cafe px-5 py-4">
          {busy && <output className="text-xs text-cafe-muted">正在提交，请稍候…</output>}
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className="rounded-lg px-3 py-2 text-sm text-cafe-secondary disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={
              busy ||
              !attemptLoaded ||
              isLoading ||
              !hasFetched ||
              !selectedCat ||
              Boolean(creationAttempt && !threadId)
            }
            onClick={() => void submit()}
            className="rounded-lg bg-cafe-accent px-4 py-2 text-sm font-semibold text-[var(--cafe-surface)] disabled:opacity-40"
          >
            {creationAttempt && !threadId ? '请先核实上次任务' : submissionLabel(busy, threadId, Boolean(prepared))}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
