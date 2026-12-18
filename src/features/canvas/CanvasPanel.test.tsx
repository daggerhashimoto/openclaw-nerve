import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { demoTiming as page } from '../../../server/lib/demo-timing';
import { MessageBubble } from '../chat/MessageBubble';
import type { ChatMsg } from '../chat/types';
import { MarkdownRenderer } from '../markdown/MarkdownRenderer';
import { CanvasPanel } from './CanvasPanel';
import { demoTiming } from './catalog';
import { OpenCanvas } from './useCanvas';

const link = '[Demo timing](' + demoTiming.path + ')';
const open = vi.fn();
const workspace = vi.fn();
function bubble(overrides: Partial<ChatMsg> = {}) {
  const msg: ChatMsg = { role: 'assistant', html: '', timestamp: new Date(), rawText: link, ...overrides };
  return (
    <OpenCanvas.Provider value={open}>
      <MessageBubble msg={msg} index={0} isCollapsed={false} isMemoryCollapsed={false}
        onToggleCollapse={vi.fn()} onToggleMemory={vi.fn()} onOpenWorkspacePath={workspace} />
    </OpenCanvas.Provider>
  );
}

const showModal = vi.fn();
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: showModal });
});

afterEach(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('opts in only the final assistant body without hijacking the link', async () => {
  const { rerender } = render(bubble());
  const action = await screen.findByRole('button', { name: 'Preview' });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(action);
  expect(open).toHaveBeenCalledWith(action);
  expect(workspace).not.toHaveBeenCalled();
  for (const overrides of [
    { role: 'system' }, { role: 'user' }, { role: 'event' }, { intermediate: true },
    { streaming: true }, { failed: true }, { pending: true }, { rawText: '~~~html\n' + link + '\n~~~' },
  ] as Partial<ChatMsg>[]) {
    rerender(bubble(overrides));
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
  }
  rerender(<OpenCanvas.Provider value={open}><MarkdownRenderer content={link} onOpenWorkspacePath={workspace} /></OpenCanvas.Provider>);
  expect(screen.getByRole('link')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
});

it('matches the parsed href before decoding, stripping fragments or resolving paths', async () => {
  const path = demoTiming.path;
  const paths = [path + '?x', path + '#intro', path + '.txt', path.toUpperCase(),
    path.replace('demo', '../nerve-artifacts/demo'), path.replace('demo', '%2e%2e/demo')];
  render(bubble({ rawText: paths.map(p => '[Other](' + p + ')').join('\n\n') }));
  expect(await screen.findAllByRole('link')).toHaveLength(paths.length);
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
});

it('verifies the page without WebCrypto, which plain HTTP does not have', async () => {
  vi.stubGlobal('crypto', {});
  vi.stubGlobal('fetch', vi.fn(async () => new Response(page, { headers: { 'Content-Type': 'text/html' } })));
  const { unmount } = render(<CanvasPanel compact={false} close={vi.fn()} />);
  expect(await screen.findByTitle(demoTiming.title)).toHaveAttribute('src', '/api/canvas/' + demoTiming.digest);
  unmount();

  vi.stubGlobal('fetch', vi.fn(async () => new Response(page + ' ', { headers: { 'Content-Type': 'text/html' } })));
  render(<CanvasPanel compact={false} close={vi.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('does not match the reviewed version');
  expect(screen.queryByTitle(demoTiming.title)).toBeNull();
});

it('is a modal dialog that the guards of shortcuts and swipes can find', () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  render(<CanvasPanel compact close={vi.fn()} />);
  expect(showModal).toHaveBeenCalledOnce();
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
  expect(dialog).toHaveAttribute('aria-label', 'Canvas preview');
  expect(dialog).toHaveClass('pt-safe', 'px-safe', 'pb-safe');
});

it.each([[401, 'Session expired'], [404, 'unavailable'], [503, 'service unavailable']] as const)(
  'explains HTTP %i, allows retry and never mounts an unverified document', async (status, message) => {
    const request = vi.fn(async () => new Response('', { status }));
    vi.stubGlobal('fetch', request);
    const close = vi.fn();
    const { container } = render(<CanvasPanel compact={false} close={close} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(container.querySelector('iframe')).toBeNull();
    fireEvent.click(screen.getByText('Retry'));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(request).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(screen.getByText('Close'), { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  },
);

it('opens workspace HTML only on request and passes the decoded relative path', async () => {
  render(bubble({ rawText: '[Report](/workspace/projects/My%20report.HTML)' }));
  const action = await screen.findByRole('button', { name: 'Preview' });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(action);
  expect(open).toHaveBeenCalledWith(action, 'projects/My report.HTML');
});

it('previews an empty workspace HTML file as an empty page', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'HEAD'
    ? new Response(null, { headers: { 'Content-Type': 'text/html' } })
    : new Response(JSON.stringify({ ok: true, content: '' }), { headers: { 'Content-Type': 'application/json' } })));
  const { container } = render(<CanvasPanel compact={false} close={vi.fn()} path="docs/empty.html" agentId="main" />);
  await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
  expect(container.querySelector('iframe')!.getAttribute('src')).toBe('/api/files/read?path=docs%2Fempty.html&agentId=main&preview=' +
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Source' })).toBeEnabled();
});

it('refuses a workspace file without its agent, so the main workspace never stands in', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const { container } = render(<CanvasPanel compact={false} close={vi.fn()} path="reports/r.html" agentId="" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Waiting for the agent list');
  expect(request).not.toHaveBeenCalled();
  expect(container.querySelector('iframe')).toBeNull();
});

it('drops the frame when the page navigates away from the file', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'HEAD'
    ? new Response(null, { headers: { 'Content-Type': 'text/html' } })
    : new Response(JSON.stringify({ ok: true, content: '<a href="https://example.com">out</a>' }),
      { headers: { 'Content-Type': 'application/json' } })));
  const { container } = render(<CanvasPanel compact={false} close={vi.fn()} path="reports/r.html" agentId="research" />);
  await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
  const frame = container.querySelector('iframe')!;
  expect(frame.getAttribute('src')).toContain('agentId=research');
  fireEvent.load(frame);
  await waitFor(() => expect(frame.hidden).toBe(false));
  fireEvent.load(frame);
  expect(await screen.findByRole('alert')).toHaveTextContent('The page left this file');
  expect(container.querySelector('iframe')).toBeNull();
});
