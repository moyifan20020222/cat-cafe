'use client';

import { useRef, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { KnowledgeCurationDialog } from './KnowledgeCurationDialog';
import { type CurationCandidate, curationApiError, isCurationRevision } from './knowledge-curation-types';
import { WorkspaceToolbarButton } from './WorkspaceToolbarButton';

export function WorkspaceCurationButton({
  worktreeId,
  path,
  sha256,
}: {
  worktreeId: string;
  path: string;
  sha256: string;
}) {
  const [prepared, setPrepared] = useState<{ candidate: CurationCandidate; ownerScopeKey: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const open = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch('/api/knowledge/curation-workspace-source', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worktreeId, path, expectedSha256: sha256 }),
      });
      if (!response.ok) throw await curationApiError(response, '无法读取整理文档');
      const body = (await response.json()) as { candidate: CurationCandidate; ownerScopeKey: string };
      if (
        !/^[a-f0-9]{64}$/.test(body.ownerScopeKey) ||
        !body.candidate ||
        !isCurationRevision(body.candidate.revision) ||
        typeof body.candidate.id !== 'string' ||
        typeof body.candidate.content !== 'string' ||
        typeof body.candidate.source !== 'string' ||
        body.candidate.workspaceSource?.worktreeId !== worktreeId ||
        body.candidate.workspaceSource?.path !== path.replaceAll('\\', '/')
      ) {
        throw new Error('文档整理来源响应不完整，请重新加载文件');
      }
      setPrepared(body);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法读取整理文档');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <WorkspaceToolbarButton onClick={() => void open()} disabled={busy} title="从当前文件整理触发条件与执行内容">
        {busy ? '正在读取…' : '交给 Agent 整理'}
      </WorkspaceToolbarButton>
      {error && (
        <span role="alert" className="max-w-72 whitespace-normal text-xs text-conn-red-text">
          {error}
        </span>
      )}
      {prepared && (
        <KnowledgeCurationDialog
          open
          candidate={prepared.candidate}
          ownerScopeKey={prepared.ownerScopeKey}
          onClose={() => setPrepared(null)}
          onBusyChange={setBusy}
        />
      )}
    </>
  );
}
