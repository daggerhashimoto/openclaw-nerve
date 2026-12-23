/** What a streamed word costs: only the turn it arrives in is drawn again. */
import { render, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ChatPanel } from './ChatPanel';
import type { ChatMsg } from './types';

const drawn = vi.hoisted(() => [] as string[]);
vi.mock('./InputBar', () => ({ InputBar: () => <div /> }));
vi.mock('./components/ModelEffortMenus', () => ({ ModelEffortMenus: () => null }));
vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => {
    drawn.push(content);
    return <div>{content}</div>;
  },
}));

const at = (second: number) => new Date(Date.UTC(2026, 4, 20, 10, 0, second));
const messages: ChatMsg[] = Array.from({ length: 40 }, (_, i) => ({
  msgId: `h-${i}`, role: i % 2 ? 'assistant' as const : 'user' as const, html: '', rawText: i % 2 ? `Answer ${i}` : `Ask ${i}`, timestamp: at(i),
}));
const asked: ChatMsg = { msgId: 'h-last', role: 'user', html: '', rawText: 'The last one', timestamp: at(50) };
const base = { onSend: vi.fn(), onAbort: vi.fn(), historyLoaded: true, roomKey: 'room', agentName: 'Ada', messages: [...messages, asked] };
const panel = (text: string, more = {}) => <ChatPanel {...base} isGenerating processingStage="streaming" stream={{ html: text && 'x', text }} {...more} />;

beforeEach(() => { drawn.length = 0; });

/** The words stand there before the renderer has loaded, so wait for the renderer itself. */
const allDrawn = (root: HTMLElement) => waitFor(() => expect(root.querySelector('[data-loading-reply]')).toBeNull());

it('draws only the last block of the arriving text for a new word', async () => {
  const view = render(panel('One paragraph.\n\nAnd a'));
  await allDrawn(view.container);
  drawn.length = 0;
  view.rerender(panel('One paragraph.\n\nAnd another'));
  view.rerender(panel('One paragraph.\n\nAnd another word'));
  expect(drawn).toEqual(['And another', 'And another word']);
});

it('draws only the turn that changed when a message comes in', async () => {
  const view = render(panel('', { isGenerating: false }));
  await allDrawn(view.container);
  drawn.length = 0;
  view.rerender(panel('', { isGenerating: false, messages: [...messages, asked, { msgId: 'h-new', role: 'assistant', html: '', rawText: 'Here it is', timestamp: at(55) }] }));
  expect(drawn).toEqual(['Here it is']);
});
