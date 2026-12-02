// @invariant Bound answers use the original question reference, remain retryable, and never enter generic interactive routing.
// @covers packages/web/src/components/rich/QuestionBlock.tsx
// @covers packages/web/src/components/rich/RichBlocks.tsx
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RichInteractiveBlock } from '@/stores/chat-types';
import { QuestionBlock } from '../rich/QuestionBlock';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/api-client', () => ({ apiFetch }));

const block: RichInteractiveBlock = {
  id: 'block-1',
  kind: 'interactive',
  v: 1,
  interactiveType: 'select',
  title: '选择资料范围',
  options: [
    { id: 'project', label: '当前项目' },
    { id: 'all', label: '全部项目' },
  ],
  question: {
    id: 'question-1',
    version: 1,
    ownerCatId: 'codex',
    sourceInvocationId: 'worker-1',
    sourceParentInvocationId: 'parent-1',
  },
};
const statePath = '/api/messages/message-1/questions/block-1';
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe('bound question interaction', () => {
  let container: HTMLDivElement;
  let root: Root;
  const eventHandler = vi.fn();
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    apiFetch.mockReset();
    eventHandler.mockReset();
    apiFetch.mockImplementation((path: string) =>
      Promise.resolve(
        response(
          path === statePath ? { status: 'open' } : { status: 'queued', messageId: 'answer-1' },
          path === statePath ? 200 : 202,
        ),
      ),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    window.addEventListener('cat-cafe:interactive-send', eventHandler);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.removeEventListener('cat-cafe:interactive-send', eventHandler);
  });
  async function render() {
    await act(async () => {
      root.render(<QuestionBlock block={block} messageId="message-1" threadId="original-thread" />);
    });
  }
  async function click(label: string) {
    const target = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
    expect(target).toBeTruthy();
    await act(async () => {
      target?.click();
    });
  }
  function sends() {
    return apiFetch.mock.calls.filter(([path]) => path === '/api/messages').map(([, init]) => JSON.parse(init.body));
  }
  it('loads the durable state and routes a structured answer to the original Thread only', async () => {
    await render();
    await click('当前项目');
    await click('提交回答');
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({
      content: '',
      threadId: 'original-thread',
      questionAnswer: { messageId: 'message-1', blockId: 'block-1', version: 1, selectedIds: ['project'] },
    });
    expect(sends()[0]).not.toHaveProperty('whisperTo');
    expect(sends()[0]).not.toHaveProperty('mentions');
    expect(eventHandler).not.toHaveBeenCalled();
    expect(container.textContent).toContain('已排队');
  });
  it('treats an unavailable state read as unknown and allows a state-read retry', async () => {
    apiFetch.mockResolvedValueOnce(response({ error: '状态读取失败' }, 503));
    await render();
    expect(container.textContent).toContain('状态读取失败');
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === '提交回答')?.disabled).toBe(true);
    await click('重新读取');
    await click('当前项目');
    await click('提交回答');
    expect(sends()).toHaveLength(1);
  });
  it('preserves the exact payload and key after an ambiguous delivery error', async () => {
    let attempts = 0;
    apiFetch.mockImplementation((path: string) =>
      path === statePath
        ? Promise.resolve(response({ status: 'open' }))
        : attempts++ === 0
          ? Promise.reject(new Error('响应丢失'))
          : Promise.resolve(response({ status: 'queued' }, 202)),
    );
    await render();
    await click('当前项目');
    await click('提交回答');
    expect(container.textContent).toContain('响应丢失');
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === '全部项目')?.disabled).toBe(true);
    await click('重试发送回答');
    expect(sends()).toHaveLength(2);
    expect(sends()[0]).toEqual(sends()[1]);
  });
  it('keeps a durable answered question closed after reload', async () => {
    apiFetch.mockResolvedValue(
      response({
        status: 'answered',
        selectedIds: ['project'],
        text: '只处理这个项目',
        deliveryStatus: 'delivered',
        answerMessageId: 'answer-1',
      }),
    );
    await render();
    expect(container.textContent).toContain('只处理这个项目');
    expect(container.textContent).toContain('已送达');
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === '当前项目')?.disabled).toBe(true);
    expect(sends()).toHaveLength(0);
  });
  it('retries a saved pending answer rather than enabling a different answer', async () => {
    apiFetch.mockImplementation((path: string) =>
      Promise.resolve(
        response(
          path === statePath
            ? {
                status: 'answered',
                selectedIds: ['all'],
                text: '已有答案',
                deliveryStatus: 'pending',
                answerMessageId: 'answer-1',
              }
            : { status: 'queued' },
          path === statePath ? 200 : 202,
        ),
      ),
    );
    await render();
    expect(container.textContent).toContain('已保存');
    await click('重试发送回答');
    expect(sends()[0].questionAnswer).toMatchObject({ selectedIds: ['all'], text: '已有答案' });
  });
  it('disables cancelled questions and exposes the reason', async () => {
    apiFetch.mockResolvedValue(response({ status: 'cancelled', reason: '原任务已取消' }));
    await render();
    expect(container.textContent).toContain('原任务已取消');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
  });
  it('reloads the canonical winner after a conflicting answer and leaves the UI usable', async () => {
    let reads = 0;
    apiFetch.mockImplementation((path: string) =>
      path === statePath
        ? Promise.resolve(
            response(
              reads++ === 0
                ? { status: 'open' }
                : { status: 'answered', selectedIds: ['all'], text: '其他标签页已回答', deliveryStatus: 'queued' },
            ),
          )
        : Promise.resolve(response({ error: 'Question already has a different answer' }, 409)),
    );
    await render();
    await click('当前项目');
    await click('提交回答');
    expect(container.textContent).toContain('其他标签页已回答');
    expect(container.textContent).toContain('已排队');
    expect(container.textContent).not.toContain('正在提交');
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === '重新读取')?.disabled).toBe(false);
  });
  it('keeps the unconfirmed state on an unexpected successful response body', async () => {
    apiFetch.mockImplementation((path: string) =>
      Promise.resolve(response(path === statePath ? { status: 'open' } : { status: 'unexpected' })),
    );
    await render();
    await click('当前项目');
    await click('提交回答');
    expect(container.textContent).toContain('提交结果未确认');
    expect(container.textContent).not.toContain('已保存');
  });
  it('adopts a cancelled canonical answer after a lost response without offering another retry', async () => {
    let attempts = 0;
    apiFetch.mockImplementation((path: string) =>
      path === statePath
        ? Promise.resolve(response({ status: 'open' }))
        : attempts++ === 0
          ? Promise.reject(new Error('响应丢失'))
          : Promise.resolve(response({ status: 'cancelled', deliveryStatus: 'terminal' })),
    );
    await render();
    await click('当前项目');
    await click('提交回答');
    await click('重试发送回答');
    expect(container.textContent).toContain('原任务已取消');
    expect(container.textContent).not.toContain('提交结果未确认');
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === '提交回答')?.disabled).toBe(true);
  });
  it('does not issue requests without an original message and Thread reference', async () => {
    await act(async () => {
      root.render(<QuestionBlock block={block} />);
    });
    expect(container.textContent).toContain('问题来源尚未确认');
    expect(apiFetch).not.toHaveBeenCalled();
  });
  it('guards duplicate submission while a request is in flight', async () => {
    let finish: ((r: Response) => void) | undefined;
    apiFetch.mockImplementation((path: string) =>
      path === statePath
        ? Promise.resolve(response({ status: 'open' }))
        : new Promise<Response>((resolve) => {
            finish = resolve;
          }),
    );
    await render();
    await click('当前项目');
    const submit = [...container.querySelectorAll('button')].find((b) => b.textContent === '提交回答');
    await act(async () => {
      submit?.click();
      submit?.click();
    });
    expect(sends()).toHaveLength(1);
    await act(async () => {
      finish?.(response({ status: 'queued' }, 202));
    });
  });
});
