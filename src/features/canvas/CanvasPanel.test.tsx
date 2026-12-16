import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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

afterEach(() => {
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
  const paths = [path + '?x', path + '#intro', path + '.html', path.toUpperCase(),
    path.replace('demo', '../nerve-artifacts/demo'), path.replace('demo', '%64emo')];
  render(bubble({ rawText: paths.map(p => '[Other](' + p + ')').join('\n\n') }));
  expect(await screen.findAllByRole('link')).toHaveLength(paths.length);
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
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
