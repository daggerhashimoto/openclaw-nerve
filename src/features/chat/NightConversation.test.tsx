import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ChatPanel } from './ChatPanel';
import { ActivityTimeline } from './NightConversation';
import { completedTurns, messageKey } from './nightTurns';
import { processChatMessages } from './operations/loadHistory';
import { replyExcerpt, replyIndex } from '@/features/sessions/replyMarkers';
import type { ChatMsg } from './types';

vi.mock('./InputBar', () => ({
  InputBar: ({ outline }: { outline?: ReactNode }) => <div>{outline}</div>,
}));
vi.mock('./components/useModelEffort', () => ({
  useModelEffort: () => ({ modelOptions: [], effortOptions: [], selectedModel: '', selectedEffort: '', controlsDisabled: true }),
}));

const user: ChatMsg = { msgId: 'h-in-1', role: 'user', rawText: 'Review build', html: '', timestamp: new Date(1000) };
const tool: ChatMsg = { role: 'tool', msgId: 'h-tool-1', html: 'Edit', rawText: '**tool:** `Edit`\n```json\n{"file_path":"src/a.ts","old_string":"a","new_string":"b"}\n```', timestamp: new Date(3000) };
const reply: ChatMsg = { msgId: 'h-out-1', role: 'assistant', rawText: 'Ready to test', html: '', timestamp: new Date(43000), terminalRunId: 'r1' };
const marker = { received: 43000, runId: 'r1', preview: 'Ready to test' };
const panel = { isGenerating: false, stream: { html: '', text: '' } as never, historyLoaded: true,
  onSend: vi.fn(), onAbort: vi.fn(), roomKey: 'review', messages: [user, tool, reply] };

afterEach(() => {
  localStorage.removeItem('nerve:message-pins:review');
  vi.unstubAllGlobals();
});

it('reports elapsed time, tool calls and distinct edits from each completed turn only', () => {
  const failed = { ...tool, toolError: true, rawText: tool.rawText.replace('a.ts', 'b.ts') };
  const turns = completedTurns([user, tool, tool, failed, reply, user, reply]);
  expect(turns.get(4)).toMatchObject({ elapsed: '42s', files: ['src/a.ts'], calls: 3, failed: 1 });
  expect(turns.get(6)?.files).toEqual([]);
  expect(turns.get(6)?.calls).toBe(0);
  expect(completedTurns([tool, { ...reply, delivered: true }]).size).toBe(0);
});

it('counts deletions and empty writes even without preview content', () => {
  const deleted = { ...tool, rawText: '**tool:** `apply_patch`\n```json\n{"input":"*** Begin Patch\\n*** Delete File: old.txt\\n*** End Patch"}\n```' };
  const empty = { ...tool, rawText: '**tool:** `Write`\n```json\n{"path":"empty.txt","content":""}\n```' };
  expect(completedTurns([deleted, empty, reply]).get(2)?.files).toEqual(['old.txt', 'empty.txt']);
  expect(completedTurns([{ ...deleted, toolError: true }, reply]).get(1)?.files).toEqual([]);
});

it('pins the second answer separately when a tool splits one terminal entry', () => {
  const messages = processChatMessages([{
    role: 'assistant',
    content: [
      { type: 'text', text: 'First' },
      { type: 'toolCall', name: 'read', id: 'call', arguments: { path: 'note' } },
      { type: 'text', text: 'Second' },
    ],
    __openclaw: { id: 'entry', runId: 'r1', runTerminal: true },
  }]);
  const answers = messages.filter(row => row.terminalRunId === 'r1');
  expect(answers.map(row => row.rawText)).toEqual(['First', 'Second']);
  expect(messageKey(answers[0])).not.toBe(messageKey(answers[1]));
  render(<ChatPanel {...panel} messages={messages} night />);
  fireEvent.click(screen.getAllByLabelText('Pin message')[1]);
  expect(screen.getAllByLabelText('Unpin message')).toHaveLength(1);
  expect(localStorage.getItem('nerve:message-pins:review')).toBe(JSON.stringify([messageKey(answers[1])]));
});

it('moves a live pin to its recorded run and keeps it after a reload without the alias', () => {
  const live = { ...reply, terminalRunId: undefined, liveFinal: { runId: 'client' } };
  const view = render(<ChatPanel {...panel} messages={[live]} night />);
  fireEvent.click(screen.getByLabelText('Pin message'));
  view.rerender(<ChatPanel {...panel} messages={[{ ...reply, reconciledRunId: 'client' }]} night />);
  expect(screen.getByLabelText('Unpin message')).toBeInTheDocument();
  expect(localStorage.getItem('nerve:message-pins:review')).toBe(JSON.stringify([messageKey(reply)]));
  view.unmount();
  render(<ChatPanel {...panel} messages={[reply]} night />);
  expect(screen.getByLabelText('Unpin message')).toBeInTheDocument();
});

it('keeps a pinned reply without a run ID when history assigns one', () => {
  const live = { ...reply, msgId: 'live', terminalRunId: undefined, liveFinal: {} };
  const view = render(<ChatPanel {...panel} messages={[live]} night />);
  fireEvent.click(screen.getByLabelText('Pin message'));
  const reconciledFinal = { pinKey: messageKey(live), timestamp: live.timestamp.getTime() };
  view.rerender(<ChatPanel {...panel} messages={[{ ...reply, reconciledFinal }]} night />);
  expect(screen.getByLabelText('Unpin message')).toBeInTheDocument();
  expect(localStorage.getItem('nerve:message-pins:review')).toBe(JSON.stringify([messageKey(reply)]));
  view.unmount();
  render(<ChatPanel {...panel} messages={[reply]} night />);
  expect(screen.getByLabelText('Unpin message')).toBeInTheDocument();
});

it('matches a delayed final by its own time and excerpt, including after reconciliation', () => {
  const live = { ...reply, msgId: 'live', terminalRunId: undefined, liveFinal: {} };
  const delayed = { preview: marker.preview, received: 48000, replyAt: 43000 };
  const earlier = { ...live, timestamp: new Date(42000) };
  expect(replyIndex([earlier], delayed)).toBe(-1);
  expect(replyIndex([{ ...live, rawText: 'Other answer' }], delayed)).toBe(-1);
  expect(replyIndex([earlier, live], delayed)).toBe(1);
  const recorded = { ...reply, timestamp: new Date(40000), reconciledFinal: { pinKey: messageKey(live), timestamp: 43000 } };
  expect(replyIndex([recorded], delayed)).toBe(0);
  expect(replyIndex([recorded], { ...delayed, runId: 'other' })).toBe(-1);
});

it('recognizes a delayed final when the history copy lost its run id', () => {
  const delayed = { ...marker, received: 60000, replyAt: 43000 };
  const recorded = { ...reply, terminalRunId: undefined };
  expect(replyIndex([recorded], delayed)).toBe(0);
  expect(replyIndex([{ ...recorded, timestamp: new Date(42000) }], delayed)).toBe(-1);
  expect(replyIndex([{ ...recorded, rawText: 'Other answer' }], delayed)).toBe(-1);
  expect(replyIndex([{ ...reply, terminalRunId: 'other' }], delayed)).toBe(-1);
});

it('matches an unnumbered reply from the run that ended, never a cached answer before it started', () => {
  const notice = { runId: 'r1', preview: '', received: 60000, earliestReplyAt: 40000 };
  const recorded = { ...reply, terminalRunId: undefined };
  expect(replyIndex([recorded], notice)).toBe(0);
  expect(replyIndex([recorded, user], notice)).toBe(-1);
  expect(replyIndex([reply, user], notice)).toBe(0);
  expect(replyIndex([{ ...recorded, timestamp: new Date(39999) }], notice)).toBe(-1);
  expect(replyIndex([{ ...reply, terminalRunId: 'older' }], notice)).toBe(-1);
  expect(replyIndex([{ ...recorded, intermediate: true }], notice)).toBe(-1);
});

it('waits past a delivered tool post for the unnumbered final of a bare notice', () => {
  const notice = { runId: 'r1', preview: '', received: 60000, earliestReplyAt: 40000 };
  const answer = { ...reply, terminalRunId: undefined };
  const post = { ...answer, delivered: true, rawText: 'Progress update', timestamp: new Date(42000) };
  expect(replyIndex([user, post], notice)).toBe(-1);
  expect(replyIndex([user, post, answer], notice)).toBe(2);
  expect(replyIndex([user, { ...post, terminalRunId: 'r1' }], notice)).toBe(1);
});

it('does not treat a user-role system notification as a prompt after an unnumbered reply', () => {
  const notice = { runId: 'r1', preview: '', received: 60000, earliestReplyAt: 40000 };
  const recorded = { ...reply, terminalRunId: undefined };
  const notification = { ...user, isSystemNotification: true, timestamp: new Date(45000) };
  expect(replyIndex([recorded, notification], notice)).toBe(0);
  expect(replyIndex([recorded, user, notification], notice)).toBe(-1);
});

it('prefers numbered matches and refuses ambiguous unnumbered history for a bare notice', () => {
  const notice = { runId: 'r1', preview: '', received: 60000, earliestReplyAt: 40000 };
  const unnumbered = { ...reply, terminalRunId: undefined };
  const other = { ...reply, terminalRunId: 'other' };
  expect(replyIndex([unnumbered, other], notice)).toBe(-1);
  expect(replyIndex([other, unnumbered], notice)).toBe(-1);
  expect(replyIndex([reply, unnumbered], notice)).toBe(0);
  expect(replyIndex([{ ...other, timestamp: new Date(39000) }, unnumbered], notice)).toBe(1);
});

it('ignores older, intermediate and streaming replies while waiting for a background final', () => {
  expect(replyIndex([{ ...reply, terminalRunId: 'different' }, { ...reply, intermediate: true }, { ...reply, streaming: true }], marker)).toBe(-1);
  expect(replyIndex([user, tool, reply], marker)).toBe(2);
  const noId = { ...reply, terminalRunId: undefined };
  expect(replyIndex([{ ...noId, timestamp: new Date(1000) }], marker)).toBe(-1);
  expect(replyIndex([noId], marker)).toBe(0);
  expect(replyIndex([{ ...reply, terminalRunId: 'recorded', reconciledRunId: 'r1' }], marker)).toBe(0);
  expect(messageKey({ ...user, tempId: 'send-1' })).toBe(messageKey({ ...user, idempotencyKey: 'send-1:user' }));
  expect(replyExcerpt('**Ready**\n[to test](https://example.com)')).toBe('Ready to test');
  expect(messageKey({ ...reply, terminalRunId: undefined, liveFinal: { runId: 'r1' } })).toBe(messageKey(reply));
});

it('only acknowledges the matching reply once its content enters the visible chat', async () => {
  let check = () => {};
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: () => void) { check = cb; }
    observe() {} disconnect() {}
  });
  const onRead = vi.fn();
  const view = render(<ChatPanel {...panel} night replyMarker={marker} onReadReply={onRead} />);
  await waitFor(() => expect(view.container.querySelector('[data-new-reply] .msg-content')).toHaveTextContent('Ready to test'), { timeout: 8000 });
  expect(screen.getByText('New since you left')).toBeVisible();
  const target = view.container.querySelector('[data-new-reply] .msg-content')!;
  const box = (top: number) => ({ top, bottom: top + 40, height: 40, width: 240 }) as DOMRect;
  screen.getByRole('log').getBoundingClientRect = () => box(100);
  target.getBoundingClientRect = () => box(200);
  act(check);
  expect(onRead).not.toHaveBeenCalled();
  target.getBoundingClientRect = () => box(110);
  const modal = document.createElement('div');
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-modal', 'true');
  document.body.append(modal);
  act(check);
  expect(onRead).not.toHaveBeenCalled();
  modal.remove();
  await waitFor(() => expect(onRead).toHaveBeenCalled());
  expect(onRead).toHaveBeenCalledWith('review', marker);
  view.rerender(<ChatPanel {...panel} night onReadReply={onRead} />);
  expect(screen.queryByText('New since you left')).toBeNull();
  expect(view.container.querySelector('[data-new-reply]')).toBeNull();
  expect(screen.getByText('Ready to test')).toBeVisible();
});

it('reveals a later search hit in a dismissed timeline and keeps anchors disjoint', () => {
  const read = vi.fn();
  const timeline = (reveal: string) => (
    <ActivityTimeline rowKey="group" calls={2} failed={0} names={['Read']} reveal={reveal} onRowsChange={read} onOpen={vi.fn()}>
      <div data-row-key="step">step</div>
    </ActivityTimeline>
  );
  const view = render(timeline('first'));
  expect(view.container.querySelector('[data-row-key] [data-row-key]')).toBeNull();
  fireEvent.click(screen.getByRole('button'));
  expect(screen.queryByText('step')).toBeNull();
  view.rerender(timeline('second'));
  expect(screen.getByText('step')).toBeVisible();
  expect(read).toHaveBeenCalledTimes(3);
});

it('pins by room, opens the timeline and leaves other themes unchanged', () => {
  const view = render(<ChatPanel {...panel} night />);
  const activity = screen.getByRole('button', { name: /1 tool call/ });
  expect(activity).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(activity);
  expect(activity).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(screen.getAllByLabelText('Pin message')[1]);
  expect(localStorage.getItem('nerve:message-pins:review')).not.toContain(reply.rawText);
  view.rerender(<ChatPanel {...panel} night roomKey="other" />);
  expect(screen.queryByLabelText('Unpin message')).toBeNull();
  view.rerender(<ChatPanel {...panel} night />);
  expect(screen.getByLabelText('Unpin message')).toBeInTheDocument();
  view.rerender(<ChatPanel {...panel} />);
  expect(screen.queryByLabelText('Unpin message')).toBeNull();
  expect(screen.queryByLabelText('Prompts and pins')).toBeNull();
  expect(view.container.querySelector('.night-activity')).toBeNull();
});
