import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readWorkspaceFilePreview } from '../domains/workspace/workspace-file-read.js';
import {
  getWorktreeRoot,
  resolveWorkspaceFilesystemPath,
  WorkspaceSecurityError,
} from '../domains/workspace/workspace-security.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';

export const curationWorkspaceSourceSchema = z
  .object({
    worktreeId: z.string().min(1).max(200),
    path: z.string().min(1).max(2000),
  })
  .strict();
const previewSchema = curationWorkspaceSourceSchema.extend({ expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) });
const MAX_DOCUMENT_BYTES = 48_000;

export class CurationWorkspaceError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Read only registered local workspace files; never submit their contents to shared markers. */
export async function readCurationWorkspaceSource(input: {
  worktreeId: string;
  path: string;
  expectedSha256?: string;
  revision?: string;
}) {
  if (/^[/\\]|^[a-z]:/i.test(input.path) || input.path.split(/[/\\]/).includes('..')) {
    throw new CurationWorkspaceError(403, 'A workspace-relative document path is required');
  }
  const root = await getWorktreeRoot(input.worktreeId);
  const resolved = await resolveWorkspaceFilesystemPath(root, input.path);
  // Revalidate the canonical target with the same workspace boundary and denylist checks.
  const [canonical, canonicalRoot] = await Promise.all([realpath(resolved), realpath(root)]);
  await resolveWorkspaceFilesystemPath(canonicalRoot, canonical);
  const fileStat = await stat(canonical);
  if (!fileStat.isFile()) throw new CurationWorkspaceError(400, 'Curation source must be a regular file');
  const preview = await readWorkspaceFilePreview(canonical, { maxBytes: MAX_DOCUMENT_BYTES });
  if (preview.binary) throw new CurationWorkspaceError(415, 'Only complete text documents can be curated');
  if (preview.truncated) throw new CurationWorkspaceError(413, 'Document exceeds the curation context limit');
  if (!preview.content.trim()) throw new CurationWorkspaceError(400, 'Document is empty');
  if (input.expectedSha256 && input.expectedSha256 !== preview.sha256) {
    throw new CurationWorkspaceError(409, 'Document changed; reload the file before curating it');
  }
  const path = input.path.replaceAll('\\', '/');
  const source = `workspace:${encodeURIComponent(input.worktreeId)}:${path}`;
  const id = `workspace:${createHash('sha256')
    .update(JSON.stringify([root, path]))
    .digest('hex')}`;
  const revision = `sha256:${createHash('sha256')
    .update(JSON.stringify([canonical, source, preview.sha256]))
    .digest('hex')}`;
  if (input.revision && input.revision !== revision) {
    throw new CurationWorkspaceError(409, 'Document source changed; reload and review the task again');
  }
  return {
    id,
    revision,
    content: preview.content,
    source,
    status: 'captured' as const,
    createdAt: fileStat.mtime.toISOString(),
    reason: '用户选择的工作区文档；整理时核对触发条件、执行内容与适用范围。',
    workspaceSource: { worktreeId: input.worktreeId, path },
  };
}

export function curationWorkspaceFailure(error: unknown): { statusCode: number; error: string } {
  if (error instanceof CurationWorkspaceError) return { statusCode: error.statusCode, error: error.message };
  if (error instanceof WorkspaceSecurityError) {
    return { statusCode: error.code === 'NOT_FOUND' ? 404 : 403, error: 'Workspace source is unavailable' };
  }
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { statusCode: 404, error: 'Document is unavailable' };
  return { statusCode: 500, error: 'Failed to read curation document' };
}

export function registerWorkspaceCurationSourceRoutes(app: FastifyInstance, ownerScopeKey: (owner: string) => string) {
  app.post('/api/knowledge/curation-workspace-source', async (request, reply) => {
    const userId = resolveDirectLocalAuthorizationUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Local authenticated identity required' });
    const parsed = previewSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid workspace source reference' });
    try {
      const candidate = await readCurationWorkspaceSource(parsed.data);
      if (JSON.stringify(candidate).length > MAX_DOCUMENT_BYTES) {
        return reply.status(413).send({ error: 'Document exceeds the serialized curation context limit' });
      }
      return { ownerScopeKey: ownerScopeKey(userId), candidate };
    } catch (error) {
      const failure = curationWorkspaceFailure(error);
      return reply.status(failure.statusCode).send({ error: failure.error });
    }
  });
}
