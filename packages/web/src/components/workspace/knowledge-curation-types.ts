export type CurationOutputKind = 'observation' | 'method' | 'reminder' | 'guard' | 'workflow';

export interface CurationCandidate {
  id: string;
  revision: string;
  content: string;
  source: string;
  status: string;
  createdAt: string;
  reason: string;
  sourceCollectionId?: string;
  sourceSensitivity?: string;
  snoozedUntil?: string | null;
  dismissed?: boolean;
  hidden?: boolean;
  workspaceSource?: { worktreeId: string; path: string };
}

export interface CurationCandidates {
  ownerScopeKey: string;
  candidates: CurationCandidate[];
  pendingCount: number;
}

export interface CurationSourcePreview {
  id: string;
  revision: string;
  summary: string;
  source: string;
  truncated: boolean;
}

export interface PreparedCurationContext {
  ownerScopeKey?: string;
  prompt: string;
  sources: CurationSourcePreview[];
}

export function isCurationRevision(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

export const CURATION_OUTPUT_LABELS: Record<CurationOutputKind, string> = {
  observation: '事实记录 / 待调查观察',
  method: '经验 / 方法',
  reminder: '执行提醒草稿',
  guard: 'Guard 建议草稿',
  workflow: '固定工作流草稿',
};

export async function curationApiError(response: Response, fallback: string): Promise<Error> {
  const body = await response.json().catch(() => null);
  const detail = body?.detail ?? body?.error;
  return new Error(typeof detail === 'string' ? detail : fallback);
}
