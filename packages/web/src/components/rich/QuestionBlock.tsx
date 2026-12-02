'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RichInteractiveBlock } from '@/stores/chat-types';
import { apiFetch } from '@/utils/api-client';

interface QuestionState {
  status: 'open' | 'answered' | 'cancelled' | 'unavailable';
  selectedIds?: string[];
  text?: string;
  deliveryStatus?: 'pending' | 'queued' | 'delivered' | 'terminal';
  answerMessageId?: string;
  reason?: string;
}

interface AnswerPayload {
  content: '';
  threadId: string;
  idempotencyKey: string;
  questionAnswer: {
    messageId: string;
    blockId: string;
    version: number;
    selectedIds: string[];
    text?: string;
  };
}

async function responseError(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null);
  return new Error(typeof body?.error === 'string' ? body.error : '无法确认问题状态，请重试');
}

function parseState(body: unknown): QuestionState {
  const state = body as QuestionState | null;
  if (
    !state ||
    !['open', 'answered', 'cancelled', 'unavailable'].includes(state.status) ||
    (state.selectedIds !== undefined &&
      (!Array.isArray(state.selectedIds) || state.selectedIds.some((id) => typeof id !== 'string'))) ||
    (state.text !== undefined && typeof state.text !== 'string') ||
    (state.deliveryStatus !== undefined &&
      !['pending', 'queued', 'delivered', 'terminal'].includes(state.deliveryStatus))
  )
    throw new Error('问题状态响应不完整，请重新读取');
  return state;
}

function deliveryLabel(state: QuestionState | null): string {
  if (state?.status === 'cancelled') return '原任务已取消，此问题不能继续回答。';
  if (state?.status === 'unavailable') return '问题来源当前不可用。';
  if (state?.status !== 'answered') return '';
  switch (state.deliveryStatus) {
    case 'queued':
      return '回答已保存，已排队等待发问 Agent 处理。';
    case 'delivered':
      return '回答已送达发问 Agent。';
    case 'terminal':
      return '本次回答的执行已结束，请查看对话中的结果。';
    default:
      return '回答已保存，尚未确认投递。';
  }
}

/** A question is a server-bound continuation surface, independent of active chat selection. */
export function QuestionBlock({
  block,
  messageId,
  threadId,
}: {
  block: RichInteractiveBlock;
  messageId?: string;
  threadId?: string;
}) {
  const [state, setState] = useState<QuestionState | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [hasAttempt, setHasAttempt] = useState(false);
  const pendingRef = useRef<AnswerPayload | null>(null);
  const busyRef = useRef(false);
  const generationRef = useRef(0);
  const lifetimeRef = useRef(0);
  const question = block.question;
  const questionId = question?.id;
  const version = question?.version;
  const statePath = messageId
    ? `/api/messages/${encodeURIComponent(messageId)}/questions/${encodeURIComponent(block.id)}`
    : null;

  const readState = useCallback(async () => {
    if (!statePath || !questionId || !threadId) {
      setLoading(false);
      setError('问题来源尚未确认，请等待原消息保存后重试');
      return;
    }
    const generation = ++generationRef.current;
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch(statePath);
      if (!response.ok) throw await responseError(response);
      const next = parseState(await response.json());
      if (generation !== generationRef.current) return;
      setState(next);
      if (next.status === 'answered') {
        setSelectedIds(next.selectedIds ?? []);
        setText(next.text ?? '');
        // Durable winner may have been accepted in another tab. Retry its answer, not a local loser.
        pendingRef.current = null;
        setHasAttempt(false);
      }
    } catch (reason) {
      if (generation !== generationRef.current) return;
      setState(null);
      setError(reason instanceof Error ? reason.message : '无法读取问题状态');
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [questionId, statePath, threadId]);

  useEffect(() => {
    ++lifetimeRef.current;
    busyRef.current = false;
    setBusy(false);
    setState(null);
    setSelectedIds([]);
    setText('');
    pendingRef.current = null;
    setHasAttempt(false);
    void readState();
    return () => {
      ++generationRef.current;
      ++lifetimeRef.current;
    };
  }, [readState]);

  const pendingDelivery =
    state?.status === 'answered' && (state.deliveryStatus === 'pending' || state.deliveryStatus === undefined);
  const editable = !loading && !busy && state?.status === 'open' && !hasAttempt;
  const canSubmit =
    !loading &&
    !busy &&
    Boolean(question && messageId && threadId) &&
    (state?.status === 'open' || pendingDelivery) &&
    (hasAttempt || selectedIds.length > 0 || text.trim().length > 0);

  const submit = async () => {
    if (busyRef.current || !canSubmit || !messageId || !threadId || version === undefined) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const lifetime = lifetimeRef.current;
    pendingRef.current ??= {
      content: '',
      threadId,
      idempotencyKey: crypto.randomUUID(),
      questionAnswer: {
        messageId,
        blockId: block.id,
        version,
        selectedIds: [...selectedIds],
        ...(text.trim() ? { text: text.trim() } : {}),
      },
    };
    setHasAttempt(true);
    try {
      const response = await apiFetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pendingRef.current),
      });
      if (!response.ok) {
        const failure = await responseError(response);
        if (response.status === 409) await readState();
        throw failure;
      }
      const body = await response.json();
      if (body?.status === 'cancelled' || body?.status === 'unavailable') {
        const terminal = parseState(body);
        if (lifetime !== lifetimeRef.current) return;
        setState(terminal);
        pendingRef.current = null;
        setHasAttempt(false);
        return;
      }
      if (!body || !['answered', 'queued', 'accepted'].includes(body.status))
        throw new Error('回答提交结果未确认，请重新读取问题状态');
      if (lifetime !== lifetimeRef.current) return;
      const deliveryStatus = ['pending', 'queued', 'delivered', 'terminal'].includes(body.deliveryStatus)
        ? body.deliveryStatus
        : body.status === 'queued'
          ? 'queued'
          : 'pending';
      setState({
        status: 'answered',
        selectedIds: pendingRef.current.questionAnswer.selectedIds,
        text: pendingRef.current.questionAnswer.text,
        deliveryStatus,
        ...(typeof (body.answerMessageId ?? body.userMessageId) === 'string'
          ? { answerMessageId: body.answerMessageId ?? body.userMessageId }
          : {}),
      });
      if (deliveryStatus !== 'pending') {
        pendingRef.current = null;
        setHasAttempt(false);
      }
    } catch (reason) {
      if (lifetime === lifetimeRef.current)
        setError(reason instanceof Error ? reason.message : '回答投递未确认，请重试同一回答');
    } finally {
      if (lifetime === lifetimeRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <section aria-label="待补充信息" className="space-y-3 rounded-2xl border border-cafe p-4">
      {block.title && <h3 className="text-sm font-semibold text-cafe">{block.title}</h3>}
      {block.description && <p className="text-xs text-cafe-secondary whitespace-pre-wrap">{block.description}</p>}
      <p className="text-xs text-cafe-secondary">回答会交回发问 Agent，由它继续处理原任务。</p>
      {loading && (
        <p aria-live="polite" className="text-xs text-cafe-muted">
          正在核对问题状态…
        </p>
      )}
      <div className="space-y-2">
        {block.options
          .filter((option) => !option.customInput)
          .map((option) => {
            const selected = selectedIds.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={selected}
                disabled={!editable}
                onClick={() =>
                  setSelectedIds((previous) => {
                    if (block.interactiveType !== 'multi-select') return [option.id];
                    if (previous.includes(option.id)) return previous.filter((id) => id !== option.id);
                    return block.maxSelect && previous.length >= block.maxSelect ? previous : [...previous, option.id];
                  })
                }
                className={`w-full rounded-xl border p-3 text-left text-sm disabled:opacity-60 ${selected ? 'border-cafe-accent bg-cafe-surface-sunken' : 'border-cafe'}`}
              >
                {option.label}
                {option.description && (
                  <span className="mt-1 block text-xs text-cafe-secondary">{option.description}</span>
                )}
              </button>
            );
          })}
      </div>
      <label className="block text-xs text-cafe-secondary">
        补充说明（也可直接填写回答）
        <textarea
          rows={3}
          maxLength={5000}
          disabled={!editable}
          value={text}
          onChange={(event) => setText(event.target.value)}
          className="mt-1 w-full rounded-lg border border-cafe bg-cafe-surface p-2 text-sm text-cafe disabled:opacity-60"
        />
      </label>
      {error && (
        <p role="alert" className="text-xs text-conn-red-text">
          {error}
        </p>
      )}
      {deliveryLabel(state) && (
        <p role="status" className="text-xs text-cafe-secondary">
          {deliveryLabel(state)}
        </p>
      )}
      <div className="flex gap-3">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit()}
          className="rounded-lg bg-cafe-accent px-3 py-2 text-xs text-cafe-surface disabled:opacity-40"
        >
          {busy ? '正在提交…' : hasAttempt || pendingDelivery ? '重试发送回答' : '提交回答'}
        </button>
        {!busy && (
          <button
            type="button"
            disabled={loading || !statePath || !threadId}
            onClick={() => void readState()}
            className="text-xs text-cafe-accent underline disabled:opacity-40"
          >
            重新读取
          </button>
        )}
      </div>
    </section>
  );
}
