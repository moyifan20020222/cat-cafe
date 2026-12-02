'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { type Thread, useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { pushThreadRouteWithHistory } from '../ThreadSidebar/thread-navigation';
import {
  CURATION_OUTPUT_LABELS,
  type CurationCandidate,
  type CurationOutputKind,
  curationApiError,
  isCurationRevision,
  type PreparedCurationContext,
} from './knowledge-curation-types';

interface SubmissionInput {
  candidate: CurationCandidate;
  ownerScopeKey: string;
  catId?: string;
  canSubmit: boolean;
  outputKind: CurationOutputKind;
  instructions: string;
  onBusyChange: (busy: boolean) => void;
  onComplete: () => void;
}

interface PendingSubmission {
  threadId: string;
  prompt: string;
  catId: string;
  idempotencyKey: string;
  attemptStorageKey: string;
}

export interface CreationAttempt {
  status: 'creating' | 'uncertain' | 'created';
  idempotencyKey: string;
  candidateId: string;
  revision: string;
  ownerScopeKey: string;
}

function attemptStorageKey(candidate: CurationCandidate, ownerScopeKey: string): string {
  return `catcafe:curation-attempt:${ownerScopeKey}:${encodeURIComponent(candidate.id)}:${encodeURIComponent(candidate.revision)}`;
}

function readCreationAttempt(key: string, candidate: CurationCandidate, ownerScopeKey: string): CreationAttempt | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? 'null') as CreationAttempt | null;
    if (
      !parsed ||
      !['creating', 'uncertain', 'created'].includes(parsed.status) ||
      typeof parsed.idempotencyKey !== 'string' ||
      typeof parsed.revision !== 'string' ||
      parsed.ownerScopeKey !== ownerScopeKey ||
      (parsed.candidateId !== undefined && parsed.candidateId !== candidate.id) ||
      parsed.revision !== candidate.revision
    )
      return null;
    return {
      status: parsed.status,
      idempotencyKey: parsed.idempotencyKey,
      candidateId: candidate.id,
      revision: parsed.revision,
      ownerScopeKey,
    };
  } catch {
    return null;
  }
}

function writeCreationAttempt(key: string, attempt: CreationAttempt): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(attempt));
    return true;
  } catch {
    return false;
  }
}

function sameContext(left: PreparedCurationContext, right: PreparedCurationContext): boolean {
  return left.prompt === right.prompt && JSON.stringify(left.sources) === JSON.stringify(right.sources);
}

async function prepareContext(input: SubmissionInput): Promise<PreparedCurationContext> {
  if (!isCurationRevision(input.candidate.revision)) throw new Error('来源版本尚未确认，请刷新资料后重试');
  const response = await apiFetch('/api/knowledge/curation-context', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      outputKind: input.outputKind,
      ...(input.candidate.workspaceSource
        ? { workspaceSource: { ...input.candidate.workspaceSource, revision: input.candidate.revision } }
        : { markerIds: [input.candidate.id], sourceRevisions: { [input.candidate.id]: input.candidate.revision } }),
      ...(input.instructions.trim() ? { instructions: input.instructions.trim() } : {}),
    }),
  });
  if (!response.ok) throw await curationApiError(response, '无法读取整理来源，请重新选择资料');
  const context = (await response.json()) as PreparedCurationContext;
  if (input.candidate.workspaceSource && context.ownerScopeKey !== input.ownerScopeKey) {
    throw new Error('当前账号已变化，请重新打开文档整理入口');
  }
  const source = context.sources?.[0];
  if (
    typeof context.prompt !== 'string' ||
    !context.prompt.trim() ||
    context.prompt.length > 100000 ||
    !Array.isArray(context.sources) ||
    context.sources.length !== 1 ||
    !source ||
    source.id !== input.candidate.id ||
    source.revision !== input.candidate.revision ||
    typeof source.summary !== 'string' ||
    typeof source.source !== 'string' ||
    typeof source.truncated !== 'boolean'
  ) {
    throw new Error('整理上下文响应不完整，请刷新资料后重试');
  }
  return context;
}

async function createSubmission(
  input: SubmissionInput,
  prompt: string,
  catId: string,
  idempotencyKey: string,
): Promise<PendingSubmission> {
  const projectPath = useChatStore.getState().currentProjectPath;
  const storageKey = attemptStorageKey(input.candidate, input.ownerScopeKey);
  const attempt: CreationAttempt = {
    status: 'creating',
    idempotencyKey,
    candidateId: input.candidate.id,
    revision: input.candidate.revision,
    ownerScopeKey: input.ownerScopeKey,
  };
  if (!writeCreationAttempt(storageKey, attempt)) {
    throw new Error('浏览器无法保存整理任务的重试标记，因此没有创建对话。请检查浏览器存储后重试。');
  }
  let response: Response;
  try {
    response = await apiFetch('/api/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `记忆整理 · ${CURATION_OUTPUT_LABELS[input.outputKind]}`,
        preferredCats: [catId],
        ...(projectPath && projectPath !== 'default' ? { projectPath } : {}),
      }),
    });
  } catch {
    writeCreationAttempt(storageKey, { ...attempt, status: 'uncertain' });
    throw new Error('创建对话结果未确认。请先查看对话列表；若没有新对话，再明确允许重试。');
  }
  if (!response.ok) {
    writeCreationAttempt(storageKey, { ...attempt, status: 'uncertain' });
    throw new Error(`创建对话结果未确认（HTTP ${response.status}）。请先查看对话列表，再明确允许重试。`);
  }
  const thread = (await response.json()) as Thread;
  if (!thread.id) {
    writeCreationAttempt(storageKey, { ...attempt, status: 'uncertain' });
    throw new Error('创建对话响应不完整。请先查看对话列表，再明确允许重试。');
  }
  writeCreationAttempt(storageKey, { ...attempt, status: 'created' });
  const state = useChatStore.getState();
  state.setThreads([thread, ...state.threads.filter((item) => item.id !== thread.id)]);
  return { threadId: thread.id, prompt, catId, idempotencyKey, attemptStorageKey: storageKey };
}

async function deliverSubmission(submission: PendingSubmission): Promise<void> {
  const response = await apiFetch('/api/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: submission.prompt,
      threadId: submission.threadId,
      idempotencyKey: submission.idempotencyKey,
      visibility: 'whisper',
      whisperTo: [submission.catId],
    }),
  });
  if (!response.ok) throw await curationApiError(response, '整理任务发送失败，请重试');
}

async function prepareConfirmedContext(input: {
  submission: SubmissionInput;
  prepared: PreparedCurationContext | null;
  pending: PendingSubmission | null;
  signature: string;
  isMounted: boolean;
  setPreview: (value: PreparedCurationContext & { signature: string }) => void;
}): Promise<PreparedCurationContext | null> {
  const context = await prepareContext(input.submission);
  if (!input.isMounted) return null;
  if (!input.prepared && !input.pending) {
    input.setPreview({ ...context, signature: input.signature });
    return null;
  }
  if (input.pending && input.pending.prompt !== context.prompt) {
    throw new Error('来源内容已变化，请先查看已创建的对话，再重新选择资料。');
  }
  if (input.prepared && !sameContext(input.prepared, context)) {
    input.setPreview({ ...context, signature: input.signature });
    throw new Error('整理预览已更新，请确认后再开始。');
  }
  return context;
}

async function createPendingSubmission(input: {
  submission: SubmissionInput;
  prompt: string;
  catId: string;
  storageKey: string;
  setCreationAttempt: (value: CreationAttempt | null) => void;
}): Promise<PendingSubmission> {
  const idempotencyKey = crypto.randomUUID();
  try {
    const pending = await createSubmission(input.submission, input.prompt, input.catId, idempotencyKey);
    input.setCreationAttempt(
      readCreationAttempt(input.storageKey, input.submission.candidate, input.submission.ownerScopeKey),
    );
    return pending;
  } catch (reason) {
    input.setCreationAttempt(
      readCreationAttempt(input.storageKey, input.submission.candidate, input.submission.ownerScopeKey),
    );
    throw reason;
  }
}

export function useKnowledgeCurationSubmission(input: SubmissionInput) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [preview, setPreview] = useState<(PreparedCurationContext & { signature: string }) | null>(null);
  const pendingRef = useRef<PendingSubmission | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const storageKey = attemptStorageKey(input.candidate, input.ownerScopeKey);
  const [creationAttempt, setCreationAttempt] = useState<CreationAttempt | null>(null);
  const [attemptLoaded, setAttemptLoaded] = useState(false);
  const signature = JSON.stringify([
    input.candidate.id,
    input.candidate.revision,
    input.candidate.workspaceSource,
    input.catId,
    input.outputKind,
    input.instructions,
  ]);
  const prepared = preview?.signature === signature ? preview : null;

  useEffect(() => {
    setCreationAttempt(readCreationAttempt(storageKey, input.candidate, input.ownerScopeKey));
    setAttemptLoaded(true);
  }, [input.candidate, input.ownerScopeKey, storageKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const execute = useCallback(
    async (catId: string) => {
      if (!attemptLoaded) return;
      if (!pendingRef.current && creationAttempt) {
        throw new Error('上一次整理任务仍待核实。请检查当前对话列表后，再明确选择是否重新创建。');
      }
      const context = await prepareConfirmedContext({
        submission: input,
        prepared,
        pending: pendingRef.current,
        signature,
        isMounted: mountedRef.current,
        setPreview,
      });
      if (!context || !mountedRef.current) return;
      pendingRef.current ??= await createPendingSubmission({
        submission: input,
        prompt: context.prompt,
        catId,
        storageKey,
        setCreationAttempt,
      });
      if (!mountedRef.current) return;
      const submission = pendingRef.current;
      setThreadId(submission.threadId);
      await deliverSubmission(submission);
      try {
        window.localStorage.removeItem(submission.attemptStorageKey);
      } catch {
        // A completed message may leave a harmless thread link in the next dialog.
      }
      setCreationAttempt(null);
      if (!mountedRef.current) return;
      pushThreadRouteWithHistory(submission.threadId, window);
      input.onComplete();
    },
    [input, prepared, signature, attemptLoaded, creationAttempt, storageKey],
  );

  const acknowledgeUncertainCreate = useCallback(() => {
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // Continue with an in-memory clear when storage is restricted.
    }
    setCreationAttempt(null);
    pendingRef.current = null;
  }, [storageKey]);

  const submit = useCallback(async () => {
    if (busyRef.current || !input.catId || !input.canSubmit) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    input.onBusyChange(true);
    try {
      await execute(input.catId);
    } catch (reason) {
      if (mountedRef.current) setError(reason instanceof Error ? reason.message : '无法启动整理，请重试');
    } finally {
      busyRef.current = false;
      input.onBusyChange(false);
      if (mountedRef.current) setBusy(false);
    }
  }, [input, execute]);

  return {
    busy,
    busyRef,
    error,
    threadId,
    prepared,
    creationAttempt,
    attemptLoaded,
    acknowledgeUncertainCreate,
    submit,
  };
}
