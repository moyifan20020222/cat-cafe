// @invariant Curation requires a reviewed authorized source revision, one task identity, and truthful error states.
// @covers packages/web/src/components/workspace/KnowledgeCurationDialog.tsx
// @covers packages/web/src/components/workspace/KnowledgeCurationPanel.tsx
// @covers packages/web/src/components/workspace/CurationSuggestionPanel.tsx
// @covers packages/web/src/components/workspace/useKnowledgeCurationCandidates.ts
// @covers packages/web/src/components/workspace/useKnowledgeCurationSubmission.ts
// @covers packages/web/src/components/workspace/WorkspaceCurationButton.tsx
// @covers packages/web/src/components/workspace/WorkspaceFileViewer.tsx
// @covers packages/web/src/components/memory/MemoryNav.tsx
// @mutation packages/web/src/components/workspace/useKnowledgeCurationCandidates.ts :: !isCurationRevision(item.revision) :: false
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryNav } from '../../memory/MemoryNav';
import { KnowledgeFeed } from '../KnowledgeFeed';
import { WorkspaceCurationButton } from '../WorkspaceCurationButton';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  navigate: vi.fn(),
  setThreads: vi.fn(),
  available: true,
  ownerScopeKey: 'a'.repeat(64),
}));
vi.mock('@/utils/api-client', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    cats: [
      { id: 'codex', displayName: '缅因猫', mentionPatterns: ['@缅因猫'], roster: { available: mocks.available } },
    ],
    isLoading: false,
    hasFetched: true,
    refresh: vi.fn(),
  }),
}));
vi.mock('@/stores/chatStore', () => ({
  useChatStore: Object.assign((selector: (state: unknown) => unknown) => selector({ currentProjectPath: 'default' }), {
    getState: () => ({ threads: [], setThreads: mocks.setThreads, currentProjectPath: 'default' }),
  }),
}));
vi.mock('@/components/ThreadSidebar/thread-navigation', () => ({ pushThreadRouteWithHistory: mocks.navigate }));

const candidate = {
  id: 'marker-1',
  revision: `sha256:${'a'.repeat(64)}`,
  content: '[lesson] CLI 返回需要核验',
  source: 'opus:thread-42',
  status: 'captured',
  createdAt: '2026-12-01T00:00:00Z',
  reason: '已有原始候选，需要核对适用范围。',
  snoozedUntil: null,
  dismissed: false,
  hidden: false,
};
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Knowledge curation entry', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    mocks.available = true;
    mocks.ownerScopeKey = 'a'.repeat(64);
    mocks.apiFetch.mockReset();
    mocks.navigate.mockReset();
    mocks.setThreads.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.apiFetch.mockImplementation((path: string) => {
      if (path === '/api/knowledge/feed')
        return Promise.resolve(
          response({
            needsReview: [],
            settled: [],
            rejected: [],
            stats: { decisions: 0, lessons: 0, methods: 0, total: 0 },
          }),
        );
      if (path === '/api/knowledge/curation-candidates')
        return Promise.resolve(
          response({ candidates: [candidate], ownerScopeKey: mocks.ownerScopeKey, pendingCount: 1 }),
        );
      if (path === '/api/knowledge/curation-context')
        return Promise.resolve(
          response({
            outputKind: 'method',
            prompt: '整理成草稿并核对原文',
            sources: [
              {
                id: candidate.id,
                revision: candidate.revision,
                summary: '服务端确认的来源摘要',
                source: candidate.source,
                truncated: false,
              },
            ],
          }),
        );
      if (path === '/api/threads') return Promise.resolve(response({ id: 'curation-thread', title: '整理资料' }));
      if (path === '/api/messages')
        return Promise.resolve(response({ status: 'accepted', invocationId: 'inv-1' }, 202));
      return Promise.resolve(response({}));
    });
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });
  async function render(strict = false) {
    await act(async () => {
      root.render(
        strict ? (
          <StrictMode>
            <KnowledgeFeed />
          </StrictMode>
        ) : (
          <KnowledgeFeed />
        ),
      );
    });
  }
  async function click(label: string) {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
    expect(button, `button ${label}`).toBeTruthy();
    if (!button) throw new Error(`Missing button ${label}`);
    await act(async () => {
      button.click();
    });
  }
  function requestBodies(path: string) {
    return mocks.apiFetch.mock.calls
      .filter(([calledPath]) => calledPath === path)
      .map(([, init]) => JSON.parse(init.body));
  }
  async function prepareAndSubmit() {
    await click('预览整理任务');
    expect(document.body.textContent).toContain('服务端确认的来源摘要');
    expect(requestBodies('/api/threads')).toHaveLength(0);
    await click('确认并开始整理');
  }

  it('shows authorized candidates with their reason and a source preview', async () => {
    await render();
    expect(container.textContent).toContain('待整理');
    expect(container.textContent).toContain(candidate.reason);
    await click('查看原始内容');
    expect(container.textContent).toContain(candidate.content);
    expect(container.textContent).toContain(candidate.source);
  });

  it('curates a server-verified workspace document with separate trigger and execution requirements', async () => {
    const workspaceDocument = {
      ...candidate,
      id: 'workspace-document',
      source: 'workspace:fixture:docs/guide.md',
      workspaceSource: { worktreeId: 'fixture', path: 'docs/guide.md' },
    };
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/knowledge/curation-workspace-source') {
        return Promise.resolve(response({ ownerScopeKey: mocks.ownerScopeKey, candidate: workspaceDocument }));
      }
      if (path === '/api/knowledge/curation-context') {
        return Promise.resolve(
          response({
            prompt: '整理文档：触发条件与执行内容',
            ownerScopeKey: mocks.ownerScopeKey,
            sources: [
              {
                id: workspaceDocument.id,
                revision: workspaceDocument.revision,
                source: workspaceDocument.source,
                summary: '服务端确认的来源摘要',
                truncated: false,
              },
            ],
          }),
        );
      }
      return original(path, init);
    });
    await act(async () => {
      root.render(<WorkspaceCurationButton worktreeId="fixture" path="docs/guide.md" sha256={'a'.repeat(64)} />);
    });
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('触发条件');
    expect(document.body.textContent).toContain('执行内容');
    expect(requestBodies('/api/knowledge/curation-workspace-source')).toEqual([
      { worktreeId: 'fixture', path: 'docs/guide.md', expectedSha256: 'a'.repeat(64) },
    ]);
    await prepareAndSubmit();
    expect(requestBodies('/api/knowledge/curation-context')).toEqual([
      {
        outputKind: 'method',
        workspaceSource: { ...workspaceDocument.workspaceSource, revision: workspaceDocument.revision },
      },
      {
        outputKind: 'method',
        workspaceSource: { ...workspaceDocument.workspaceSource, revision: workspaceDocument.revision },
      },
    ]);
    expect(requestBodies('/api/messages')[0].content).toBe('整理文档：触发条件与执行内容');
  });

  it('shows a stale workspace source error before opening a curation dialog or creating a Thread', async () => {
    mocks.apiFetch.mockResolvedValue(response({ error: 'Document changed; reload the file' }, 409));
    await act(async () => {
      root.render(<WorkspaceCurationButton worktreeId="fixture" path="docs/guide.md" sha256={'a'.repeat(64)} />);
    });
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('Document changed');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(requestBodies('/api/threads')).toHaveLength(0);
  });

  it('rejects a workspace preview from a changed authenticated owner before creating a Thread', async () => {
    const workspaceDocument = { ...candidate, workspaceSource: { worktreeId: 'fixture', path: 'docs/guide.md' } };
    mocks.apiFetch.mockImplementation((path: string) => {
      if (path === '/api/knowledge/curation-workspace-source') {
        return Promise.resolve(response({ ownerScopeKey: mocks.ownerScopeKey, candidate: workspaceDocument }));
      }
      return Promise.resolve(
        response({
          ownerScopeKey: 'b'.repeat(64),
          prompt: 'Other owner task',
          sources: [
            {
              id: candidate.id,
              revision: candidate.revision,
              source: candidate.source,
              summary: 'Source',
              truncated: false,
            },
          ],
        }),
      );
    });
    await act(async () => {
      root.render(<WorkspaceCurationButton worktreeId="fixture" path="docs/guide.md" sha256={'a'.repeat(64)} />);
    });
    await click('交给 Agent 整理');
    await click('预览整理任务');
    expect(document.body.textContent).toContain('当前账号已变化');
    expect(requestBodies('/api/threads')).toHaveLength(0);
  });

  it('prepares a draft and launches a normal Thread/message for the selected Agent', async () => {
    await render();
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('产物先作为草稿');
    await prepareAndSubmit();
    expect(requestBodies('/api/knowledge/curation-context')).toEqual([
      { markerIds: ['marker-1'], outputKind: 'method', sourceRevisions: { 'marker-1': candidate.revision } },
      { markerIds: ['marker-1'], outputKind: 'method', sourceRevisions: { 'marker-1': candidate.revision } },
    ]);
    expect(requestBodies('/api/threads')[0]).toMatchObject({ preferredCats: ['codex'] });
    expect(requestBodies('/api/messages')[0]).toMatchObject({
      threadId: 'curation-thread',
      content: '整理成草稿并核对原文',
      visibility: 'whisper',
      whisperTo: ['codex'],
    });
    expect(requestBodies('/api/messages')[0].idempotencyKey).toMatch(/^[a-f0-9-]{36}$/i);
    expect(mocks.navigate).toHaveBeenCalledWith('curation-thread', window);
  });

  it('keeps the created Thread and idempotency key when message delivery needs retry', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    let deliveries = 0;
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/messages' && deliveries++ === 0)
        return Promise.resolve(response({ error: '暂时无法发送' }, 503));
      return original(path, init);
    });
    await render();
    await click('交给 Agent 整理');
    await prepareAndSubmit();
    expect(document.body.textContent).toContain('暂时无法发送');
    expect(mocks.navigate).not.toHaveBeenCalled();
    await click('重试发送');
    expect(mocks.apiFetch.mock.calls.filter(([path]) => path === '/api/threads')).toHaveLength(1);
    const sends = requestBodies('/api/messages');
    expect(sends).toHaveLength(2);
    expect(sends[0]).toEqual(sends[1]);
    expect(mocks.navigate).toHaveBeenCalledOnce();
  });

  it('does not blindly create a second Thread after an ambiguous create response, including after reopening', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/threads'
        ? Promise.resolve(response({ error: 'response lost after persistence' }, 502))
        : original(path, init),
    );
    await render();
    await click('交给 Agent 整理');
    await prepareAndSubmit();
    expect(document.body.textContent).toContain('结果未确认');
    expect(requestBodies('/api/threads')).toHaveLength(1);
    const uncertainAttempt = JSON.parse(
      window.localStorage.getItem(
        Object.keys(window.localStorage).find((key) => key.startsWith('catcafe:curation-attempt:')) ?? '',
      ) ?? 'null',
    );
    expect(uncertainAttempt).toMatchObject({
      status: 'uncertain',
      candidateId: candidate.id,
      revision: candidate.revision,
    });
    expect(uncertainAttempt).not.toHaveProperty('threadId');
    expect(JSON.stringify(uncertainAttempt)).not.toContain(candidate.content);
    await click('取消');
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('查看对话列表');
    const submit = [...document.querySelectorAll('button')].find((item) => item.textContent === '请先核实上次任务');
    expect(submit?.disabled).toBe(true);
    expect(requestBodies('/api/threads')).toHaveLength(1);
    await click('我已检查列表且没有新对话，允许重新创建');
    await click('预览整理任务');
    await click('确认并开始整理');
    expect(requestBodies('/api/threads')).toHaveLength(2);
  });

  it('keeps ambiguous create markers isolated when accounts change in the same browser', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/threads'
        ? Promise.resolve(response({ error: 'response lost after persistence' }, 502))
        : original(path, init),
    );

    await render();
    await click('交给 Agent 整理');
    await prepareAndSubmit();
    expect(document.body.textContent).toContain('结果未确认');
    const ownerKey = Object.keys(window.localStorage).find((key) => key.startsWith('catcafe:curation-attempt:'));
    expect(ownerKey).toContain('a'.repeat(64));
    await click('取消');

    mocks.ownerScopeKey = 'b'.repeat(64);
    await act(async () => {
      window.dispatchEvent(new Event('catcafe:knowledge-curation-updated'));
      await Promise.resolve();
    });
    await click('交给 Agent 整理');
    expect(document.body.textContent).not.toContain('结果未确认');
    await click('预览整理任务');
    await click('确认并开始整理');
    expect(document.body.textContent).toContain('结果未确认');
    const scopedKeys = Object.keys(window.localStorage).filter((key) => key.startsWith('catcafe:curation-attempt:'));
    expect(scopedKeys).toHaveLength(2);
    expect(scopedKeys.some((key) => key.includes('a'.repeat(64)))).toBe(true);
    expect(scopedKeys.some((key) => key.includes('b'.repeat(64)))).toBe(true);
    await click('取消');

    mocks.ownerScopeKey = 'a'.repeat(64);
    await act(async () => {
      window.dispatchEvent(new Event('catcafe:knowledge-curation-updated'));
      await Promise.resolve();
    });
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('无法确认当前账号对应的对话');
    expect(requestBodies('/api/threads')).toHaveLength(2);
  });

  it('does not create a Thread if the browser cannot persist its duplicate-prevention marker', async () => {
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage denied');
    });
    await render();
    await click('交给 Agent 整理');
    await click('预览整理任务');
    await click('确认并开始整理');
    expect(document.body.textContent).toContain('没有创建对话');
    expect(requestBodies('/api/threads')).toHaveLength(0);
    storageWrite.mockRestore();
  });

  it('redacts a legacy persisted Thread ID and treats its marker as unresolved', async () => {
    const key = `catcafe:curation-attempt:${mocks.ownerScopeKey}:${encodeURIComponent(candidate.id)}:${encodeURIComponent(candidate.revision)}`;
    window.localStorage.setItem(
      key,
      JSON.stringify({
        status: 'created',
        idempotencyKey: 'old-attempt',
        candidateId: candidate.id,
        revision: candidate.revision,
        ownerScopeKey: mocks.ownerScopeKey,
        threadId: 'another-account-thread',
      }),
    );
    await render();
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('无法确认当前账号对应的对话');
    expect(document.body.textContent).not.toContain('another-account-thread');
    expect(document.querySelector('a[href*="another-account-thread"]')).toBeNull();
    const submit = [...document.querySelectorAll('button')].find((item) => item.textContent === '请先核实上次任务');
    expect(submit?.disabled).toBe(true);
    expect(requestBodies('/api/threads')).toHaveLength(0);
  });

  it('does not persist a known Thread ID across dialog close, and blocks recreation until acknowledged', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/messages' ? Promise.resolve(response({ error: 'delivery failure' }, 503)) : original(path, init),
    );
    await render();
    await click('交给 Agent 整理');
    await prepareAndSubmit();
    expect(document.body.textContent).toContain('delivery failure');
    await click('取消');
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('无法确认当前账号对应的对话');
    expect(document.body.textContent).toContain('查看对话列表');
    expect(requestBodies('/api/threads')).toHaveLength(1);
    const submit = [...document.querySelectorAll('button')].find((item) => item.textContent === '请先核实上次任务');
    expect(submit?.disabled).toBe(true);
    const storedAttempt = JSON.parse(
      window.localStorage.getItem(
        Object.keys(window.localStorage).find((key) => key.startsWith('catcafe:curation-attempt:')) ?? '',
      ) ?? 'null',
    );
    expect(storedAttempt).not.toHaveProperty('threadId');
    expect(JSON.stringify(storedAttempt)).not.toContain('整理成草稿并核对原文');
    await click('我已检查列表且没有新对话，允许重新创建');
    await click('预览整理任务');
    await click('确认并开始整理');
    expect(requestBodies('/api/threads')).toHaveLength(2);
  });

  it('shows a fetch error instead of an empty or zero-candidate claim', async () => {
    mocks.apiFetch.mockResolvedValue(response({ error: 'Forbidden' }, 403));
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('待整理资料');
    expect(container.textContent).not.toContain('暂无待整理');
    expect(container.textContent).toContain('重试');
  });

  it('saves snooze in the server preferences and refreshes the candidate projection', async () => {
    await render();
    await click('24 小时后提醒');
    const body = requestBodies('/api/knowledge/curation-preferences')[0];
    expect(body.markerId).toBe('marker-1');
    expect(body.expectedRevision).toBe(candidate.revision);
    expect(Date.parse(body.snoozedUntil)).toBeGreaterThan(Date.now());
    expect(
      mocks.apiFetch.mock.calls.filter(([path]) => path === '/api/knowledge/curation-candidates').length,
    ).toBeGreaterThan(1);
  });

  it('keeps the candidate visible and shows an error when dismissing fails', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-preferences'
        ? Promise.resolve(response({ error: '保存失败' }, 503))
        : original(path, init),
    );
    await render();
    await click('忽略');
    expect(container.textContent).toContain('保存失败');
    expect(container.textContent).toContain(candidate.reason);
    expect(requestBodies('/api/knowledge/curation-preferences')[0]).toEqual({
      markerId: candidate.id,
      expectedRevision: candidate.revision,
      dismissed: true,
      snoozedUntil: null,
    });
  });

  it('refreshes candidates after a stale reminder preference is rejected', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    let candidateReads = 0;
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/knowledge/curation-candidates') {
        candidateReads += 1;
        return Promise.resolve(
          response({
            candidates: [candidateReads > 1 ? { ...candidate, content: '新版来源内容' } : candidate],
            ownerScopeKey: mocks.ownerScopeKey,
            pendingCount: 1,
          }),
        );
      }
      if (path === '/api/knowledge/curation-preferences') {
        return Promise.resolve(response({ error: '来源已更新，请刷新候选' }, 409));
      }
      return original(path, init);
    });
    await render();
    await click('忽略');
    expect(container.textContent).toContain('来源已更新');
    expect(container.textContent).toContain('新版来源内容');
    expect(requestBodies('/api/knowledge/curation-preferences')[0].expectedRevision).toBe(candidate.revision);
  });

  it('does not create a Thread when the source cannot be prepared', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-context'
        ? Promise.resolve(response({ error: '来源不可用' }, 404))
        : original(path, init),
    );
    await render();
    await click('交给 Agent 整理');
    await click('预览整理任务');
    expect(document.body.textContent).toContain('来源不可用');
    expect(requestBodies('/api/threads')).toHaveLength(0);
    expect(requestBodies('/api/messages')).toHaveLength(0);
  });

  it('blocks closing and duplicate submission while a request is pending', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    let finish: ((result: Response) => void) | undefined;
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-context'
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : original(path, init),
    );
    await render();
    await click('交给 Agent 整理');
    const prepareButton = [...document.querySelectorAll('button')].find((item) => item.textContent === '预览整理任务');
    expect(prepareButton).toBeTruthy();
    await act(async () => {
      prepareButton?.click();
      prepareButton?.click();
    });
    await click('取消');
    const dialog = document.querySelector('[role="dialog"]');
    await act(async () => {
      dialog?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(requestBodies('/api/knowledge/curation-context')).toHaveLength(1);
    await act(async () => {
      finish?.(
        response({
          prompt: '整理成草稿并核对原文',
          sources: [
            {
              id: candidate.id,
              revision: candidate.revision,
              summary: '服务端确认的来源摘要',
              source: candidate.source,
              truncated: false,
            },
          ],
        }),
      );
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('服务端确认的来源摘要');
  });

  it('survives StrictMode replay and clears parent busy state after success unmounts the dialog', async () => {
    await render(true);
    await click('交给 Agent 整理');
    await prepareAndSubmit();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const reopen = [...container.querySelectorAll('button')].find((item) => item.textContent === '交给 Agent 整理');
    expect(reopen?.disabled).toBe(false);
    await click('交给 Agent 整理');
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
  });

  it('rechecks the source at confirmation and creates no Thread when access was revoked', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    let preparations = 0;
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-context' && preparations++ > 0
        ? Promise.resolve(response({ error: '来源版本或权限已变化' }, 409))
        : original(path, init),
    );
    await render();
    await click('交给 Agent 整理');
    await click('预览整理任务');
    expect(document.body.textContent).toContain('服务端确认的来源摘要');
    await click('确认并开始整理');
    expect(document.body.textContent).toContain('来源版本或权限已变化');
    expect(requestBodies('/api/threads')).toHaveLength(0);
    expect(requestBodies('/api/messages')).toHaveLength(0);
  });

  it('requires confirmation again when the prepared task changes', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    let preparations = 0;
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-context' && preparations++ > 0
        ? Promise.resolve(
            response({
              prompt: '更新后的受控草稿任务',
              sources: [
                {
                  id: candidate.id,
                  revision: candidate.revision,
                  source: candidate.source,
                  summary: '更新后的摘要',
                  truncated: false,
                },
              ],
            }),
          )
        : original(path, init),
    );
    await render();
    await click('交给 Agent 整理');
    await click('预览整理任务');
    await click('确认并开始整理');
    expect(document.body.textContent).toContain('整理预览已更新');
    expect(document.body.textContent).toContain('更新后的摘要');
    expect(requestBodies('/api/threads')).toHaveLength(0);
    await click('确认并开始整理');
    expect(requestBodies('/api/messages')[0].content).toBe('更新后的受控草稿任务');
  });

  it('keeps launch disabled when no Agent is available', async () => {
    mocks.available = false;
    await render();
    await click('交给 Agent 整理');
    expect(document.body.textContent).toContain('没有可用成员');
    const start = [...document.querySelectorAll('button')].find((item) => item.textContent === '预览整理任务');
    expect(start?.disabled).toBe(true);
    await click('预览整理任务');
    expect(requestBodies('/api/knowledge/curation-context')).toHaveLength(0);
  });

  it('rejects missing source revision instead of submitting an unchecked snapshot', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-candidates'
        ? Promise.resolve(
            response({
              candidates: [{ ...candidate, revision: undefined }],
              ownerScopeKey: mocks.ownerScopeKey,
              pendingCount: 1,
            }),
          )
        : original(path, init),
    );
    await render();
    expect(container.textContent).toContain('响应不完整');
    expect(container.textContent).not.toContain('交给 Agent 整理');
  });

  it('shows an unknown badge when the authorized candidate count cannot be read', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-candidates'
        ? Promise.resolve(response({ error: 'offline' }, 503))
        : original(path, init),
    );
    await act(async () => {
      root.render(<MemoryNav active="feed" />);
    });
    expect(container.querySelector('[data-testid="feed-badge-unknown"]')?.textContent).toBe('?');
    expect(container.querySelector('[data-testid="feed-badge"]')).toBeNull();
  });

  it('shows hidden suggestions on request and restores their reminder preference', async () => {
    const original = mocks.apiFetch.getMockImplementation();
    if (!original) throw new Error('Expected API mock');
    mocks.apiFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/knowledge/curation-candidates?includeHidden=true'
        ? Promise.resolve(
            response({
              candidates: [{ ...candidate, hidden: true, dismissed: true }],
              ownerScopeKey: mocks.ownerScopeKey,
              pendingCount: 0,
            }),
          )
        : original(path, init),
    );
    await render();
    await click('查看已忽略 / 稍后提醒');
    expect(container.textContent).toContain('已忽略');
    await click('恢复提醒');
    expect(requestBodies('/api/knowledge/curation-preferences')[0]).toEqual({
      markerId: candidate.id,
      expectedRevision: candidate.revision,
      dismissed: false,
      snoozedUntil: null,
    });
  });

  it('shows pending curation count in the existing memory navigation', async () => {
    await act(async () => {
      root.render(<MemoryNav active="feed" />);
    });
    expect(container.querySelector('[data-testid="feed-badge"]')?.textContent).toBe('1');
  });
});
