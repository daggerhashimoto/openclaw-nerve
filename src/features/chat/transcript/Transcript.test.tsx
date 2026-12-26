/** The transcript alone, without a chat context: every kind of message, and the run on screen. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import { toolCallText } from '../operations/loadHistory';
import type { ChatMsg } from '../types';
import { RunClock } from '../components/RunClock';
import { forgetCallTimes, noteCallEnded, noteCallStarted } from './callTimes';
import type { TranscriptEnv } from './env';
import type { TranscriptRun } from './run';
import { Transcript } from './Transcript';

const NOW = Date.UTC(2026, 4, 20, 12, 0);
let count = 0;
const row = (role: ChatMsg['role'], rawText: string, more: Partial<ChatMsg> = {}): ChatMsg => {
  count += 1;
  return { msgId: `h-${count}`, role, rawText, html: '', timestamp: new Date(NOW - 600_000 + count * 1000), ...more };
};
const ask = (text: string, more: Partial<ChatMsg> = {}) => row('user', text, more);
const reply = (text: string, more: Partial<ChatMsg> = {}) => row('assistant', text, more);
const call = (name: string, input: Record<string, unknown> = {}, more: Partial<ChatMsg> = {}) => row('tool', toolCallText(name, input), { html: name, ...more });

const env: TranscriptEnv = {
  agentName: 'Ada',
  sessionKey: 'agent:ada:main',
  onOpenWorkspacePath: vi.fn(),
  onOpenSession: vi.fn(),
  describeParty: ({ sessionKey, agentId }) => {
    const id = sessionKey?.split(':')[1] ?? agentId ?? '';
    return { name: id.charAt(0).toUpperCase() + id.slice(1), agentId: id, listed: Boolean(sessionKey) };
  },
};
const running = (more: Partial<TranscriptRun> = {}): TranscriptRun => ({
  startedAt: NOW - 60_000, stage: 'thinking', stream: { html: '' }, text: '', activityLog: [], lastEventAt: 0, ...more,
});
const live = (id: string, more: Partial<ActivityLogEntry> = {}): ActivityLogEntry => ({
  id, toolName: 'exec', description: 'exec: make test', explanation: 'Running the tests', input: { command: 'make test' }, startedAt: NOW - 5000, phase: 'running', ...more,
});
const planOf = (more: Partial<SessionPlan> = {}): SessionPlan => ({
  card: { revision: 3, steps: [{ step: 'Read it', status: 'completed' }, { step: 'Change it', status: 'in_progress' }, { step: 'Test it', status: 'pending' }], note: '' },
  over: false, paused: false, seen: [], stale: false, reload: vi.fn(), dismiss: vi.fn(), clears: false, ...more,
});
const show = (messages: ChatMsg[], props: Partial<Parameters<typeof Transcript>[0]> = {}) => render(<Transcript messages={messages} env={env} {...props} />);

beforeAll(async () => {
  // The lazy renderer, so that the first test does not wait for it
  await import('@/features/markdown/MarkdownRenderer');
});
beforeEach(() => {
  forgetCallTimes();
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

describe('where every message goes', () => {
  it('heads a turn with a prompt, keeps its line breaks and sets a long one smaller', async () => {
    show([ask('First line\nsecond line'), reply('Fine.'), ask('x'.repeat(151))]);
    const [first, second] = await screen.findAllByRole('heading', { level: 2 });
    expect(first.textContent).toBe('First line\nsecond line');
    expect(first).not.toHaveClass('is-long');
    expect(second).toHaveClass('is-long');
  });

  it('says who asked when it was not typed here', () => {
    show([
      reply('Please check it.', { agentMessage: { direction: 'received', sessionKey: 'agent:bo:main' } }),
      ask('[cron:job-1 Morning check] Look at the inbox.\nCurrent time: Wednesday\n\nHidden instructions'),
    ], { env: { ...env, cronWords: (id) => (id === 'job-1' ? 'every 30 minutes' : undefined) } });
    fireEvent.click(screen.getByRole('button', { name: 'From Bo' }));
    expect(env.onOpenSession).toHaveBeenCalledWith('agent:bo:main');
    expect(screen.getByText('Cron, every 30 minutes')).toBeInTheDocument();
    expect(screen.queryByText(/Hidden instructions/)).toBeNull();
  });

  it('quotes only the selected message body and otherwise uses that message’s own Markdown', async () => {
    const onCompose = vi.fn();
    show([
      ask('<relevant-memories>\n- private memory\n</relevant-memories>\n[voice] Which **file**?'),
      reply('Thinking', { isThinking: true }), call('read', { path: 'note' }),
      reply('Use the first file.', { plainText: true }), reply('Or `second`.', { plainText: true }),
    ], { env: { ...env, onCompose } });
    const buttons = screen.getAllByRole('button', { name: 'Quote' });
    expect(buttons).toHaveLength(3);
    const selection = window.getSelection()!;
    const line = (await screen.findByText('Use the first file.')).firstChild!;
    const range = document.createRange();
    range.setStart(line, 8);
    range.setEnd(line, 13);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      fireEvent.click(buttons[1]);
      expect(onCompose).toHaveBeenLastCalledWith({ kind: 'quote', text: 'first' });
      fireEvent.click(buttons[0]);
      expect(onCompose).toHaveBeenLastCalledWith({ kind: 'quote', text: 'Which **file**?' });
      fireEvent.click(buttons[2]);
      expect(onCompose).toHaveBeenLastCalledWith({ kind: 'quote', text: 'Or `second`.' });
    } finally {
      selection.removeAllRanges();
    }
  });

  it('attributes replies without opening the other chat or exposing a private question summary', () => {
    const onCompose = vi.fn();
    show([
      ask('Hello'),
      reply('A report ' + 'x'.repeat(190) + ' beyond the preview', {
        delivered: true, delivery: { from: 'subagent', sessionKey: 'agent:bo:subagent:1' },
      }),
      row('system', '', { questionSummary: {
        id: 'private', status: 'answered', createdAtMs: 0, expiresAtMs: 0, answers: {},
        questions: [{ questionId: 'q', header: '', question: 'Password?', options: [], isSecret: true }],
      } }),
    ], { env: { ...env, onCompose } });
    const buttons = screen.getAllByRole('button', { name: 'Reply' });
    expect(buttons).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Quote' })).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(onCompose).toHaveBeenLastCalledWith({ kind: 'reply', reply: { sender: 'You', excerpt: 'Hello' } });
    fireEvent.click(buttons[1]);
    expect(onCompose).toHaveBeenLastCalledWith({ kind: 'reply', reply: { sender: 'Bo', excerpt: expect.stringMatching(/^A report x+$/) } });
    expect(env.onOpenSession).not.toHaveBeenCalled();
  });

  it('puts a steered message into the reply it went into', () => {
    show([ask('go'), call('read', { path: 'a.ts' }), ask('Use the other one', { tempId: 'sent-1' })], { steered: new Set(['sent-1']), run: running() });
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
    expect(screen.getByText('Use the other one').closest('li')).toHaveAttribute('data-state', 'steered');
  });

  it('leaves a message that still waits to the message box', () => {
    show([ask('go'), ask('and then?', { tempId: 'sent-2', midRun: true })], { waiting: new Set(['sent-2']), run: running() });
    expect(screen.queryByText('and then?')).toBeNull();
  });

  it('heads a turn with your answer to a question, and says an unanswered one in a line', () => {
    const question = (status: 'answered' | 'expired') => row('system', '', { questionSummary: {
      id: status, status, createdAtMs: 0, expiresAtMs: 0, answers: status === 'answered' ? { q: ['The blue one'] } : {},
      questions: [{ questionId: 'q', header: '', question: `Which one, ${status}?`, options: [] }],
    } });
    show([ask('go'), question('answered'), reply('ok'), question('expired')]);
    expect(screen.getByRole('heading', { name: 'The blue one' })).toBeInTheDocument();
    expect(screen.getByText('Your answer to “Which one, answered?”')).toBeInTheDocument();
    expect(screen.getByText('Which one, expired?').parentElement).toHaveTextContent('Which one, expired? not answered');
  });

  it('shows a message that came by itself without an ask, and where it came from', async () => {
    show([reply('The report is in.', { delivered: true, delivery: { from: 'subagent', sessionKey: 'agent:bo:subagent:1' } })]);
    expect(await screen.findByText('The report is in.')).toBeInTheDocument();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByText('From Bo')).toBeInTheDocument();
  });

  it('opens a notice to its text, with a red lamp when it reports a failure', () => {
    show([row('user', 'All the words of it', { isSystemNotification: true, systemLabel: 'nightly build: failed' })]);
    const line = screen.getByRole('button', { name: /nightly build: failed/ });
    expect(within(line).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
    expect(screen.queryByText('All the words of it')).toBeNull();
    fireEvent.click(line);
    expect(screen.getByText('All the words of it')).toBeInTheDocument();
  });

  it('never cuts nor interprets the words of a failure', () => {
    const { container } = show([ask('go'), row('system', 'Error: no <img src=x> here\nand a second line', { plainText: true })]);
    expect(screen.getByRole('alert')).toHaveTextContent('Error: no <img src=x> here and a second line');
    expect(container.querySelector('img[src="x"]')).toBeNull();
  });

  it('stands pictures, files and memories under the ask', () => {
    show([ask('<relevant-memories>\n- one\n- two\n- three\n</relevant-memories>\nLook at these', {
      images: [{ mimeType: 'image/png', content: '', preview: 'data:image/png;base64,AAAA', name: 'plan.png' }],
      uploadAttachments: [{ id: 'f', origin: 'upload', mode: 'inline', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 2048, policy: { forwardToSubagents: false } }],
    })]);
    expect(screen.getByRole('heading')).toHaveTextContent('Look at these');
    expect(screen.getByRole('img', { name: 'plan.png' })).toHaveClass('turn-picture');
    expect(screen.getByText('notes.txt').closest('li')).toHaveTextContent('notes.txt2 KBSent with the message');
    fireEvent.click(screen.getByRole('button', { name: 'With 3 memories' }));
    expect(screen.getByText(/- two/)).toBeInTheDocument();
  });

  it('marks a spoken prompt', () => {
    show([ask('Read it to me', { isVoice: true })]);
    expect(screen.getByRole('img', { name: 'Spoken' })).toBeInTheDocument();
  });

  it.each([
    [{ pending: true }, 'Sending'],
    [{ failed: true }, 'Not sent'],
    [{ unconfirmed: true }, 'Delivery unknown · Check chat before resending'],
  ])('says how a prompt stands: %o', (more, words) => {
    show([ask('go', more)]);
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it('reads the rest of a reply that was cut short', async () => {
    const onShowMore = vi.fn(async () => {});
    const cut = reply('The start', { cutShort: true });
    show([ask('go'), cut], { env: { ...env, onShowMore } });
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(onShowMore).toHaveBeenCalledWith(cut);
    await act(async () => {});
  });

  it('draws a day above the first turn of each day only', () => {
    show([ask('a', { timestamp: new Date(2026, 4, 19, 9) }), ask('b', { timestamp: new Date(2026, 4, 19, 10) }), ask('c', { timestamp: new Date(2026, 4, 20, 9) })]);
    expect(screen.getAllByRole('separator').map((line) => line.textContent)).toEqual(['Tuesday 19 May', 'Wednesday 20 May']);
  });

  it('leaves the day out of a pane that begins today, and never between two days', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 4, 20, 12) });
    const today = ask('c', { timestamp: new Date(2026, 4, 20, 9) });
    const { unmount } = show([today], { form: 'pane' });
    expect(screen.queryByRole('separator')).toBeNull();
    unmount();
    show([ask('a', { timestamp: new Date(2026, 4, 19, 9) }), today], { form: 'pane' });
    expect(screen.getAllByRole('separator').map((line) => line.textContent)).toEqual(['Tuesday 19 May', 'Wednesday 20 May']);
  });

  it('stands "New since you left" before the reply', async () => {
    const news = reply('News');
    show([ask('a'), call('read'), news], { newFrom: news });
    const line = screen.getByRole('separator', { name: 'New since you left' });
    expect(line.compareDocumentPosition(await screen.findByText('News')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('finished work', () => {
  it('says 40 calls in one sentence, and opens to every one of them', () => {
    const calls = Array.from({ length: 40 }, (_, i) => call(i % 4 ? 'read' : 'exec', i % 4 ? { path: `src/f${i}.ts` } : { command: `make t${i}` }, { toolResult: `out ${i}`, toolError: i === 21 }));
    const { container } = show([ask('go', { timestamp: new Date(NOW - 700_000) }), ...calls, reply('Done.', { timestamp: new Date(NOW - 588_000) })]);
    const line = screen.getByRole('button', { name: 'Ran 10 commands, read 29 files, 1 failed, 1m 52s' });
    expect(container.querySelectorAll('.work-line .diamond')).toHaveLength(5);
    expect(container.querySelectorAll('.work-line .diamond[data-state="failed"]')).toHaveLength(1);
    fireEvent.click(line);
    const steps = screen.getAllByRole('listitem');
    expect(steps).toHaveLength(40);
    fireEvent.click(within(steps[4]).getByRole('button', { name: 'Ran' }));
    expect(within(steps[4]).getByText('out 4')).toBeInTheDocument();
    fireEvent.click(line);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it('opens the file that is named on the line without opening the line', () => {
    show([ask('go'), call('read', { path: 'src/a.ts' }), reply('Done.')]);
    fireEvent.click(screen.getByRole('button', { name: 'Open a.ts' }));
    expect(env.onOpenWorkspacePath).toHaveBeenCalledWith('src/a.ts');
    expect(screen.getByRole('button', { name: /^Read a\.ts/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows the diff under an edit, and results only when pressed, as plain text', () => {
    show([ask('go'), call('edit', { path: 'a.ts', oldText: 'one\nsame', newText: 'two\nsame' }), call('exec', { command: 'make' }, { toolResult: '**not bold** <b>x</b>' }), reply('Done.')]);
    fireEvent.click(screen.getByRole('button', { name: /^Changed a\.ts/ }));
    expect(screen.getByRole('group', { name: 'Changes in a.ts' })).toHaveTextContent('+1-1');
    expect(screen.queryByText(/not bold/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ran' }));
    expect(screen.getByLabelText('Result')).toHaveTextContent('**not bold** <b>x</b>');
  });

  it('shows thinking and narration as steps, and times only where they are known', () => {
    noteCallStarted('call-unique-id-1', NOW);
    noteCallEnded('call-unique-id-1', NOW + 41_000);
    show([
      ask('go'), reply('Let me see.', { isThinking: true, thinkingDurationMs: 12_000 }), reply('Two things to fix.', { intermediate: true }),
      call('exec', { command: 'make' }, { callId: 'call-unique-id-1' }), call('read', { path: 'a.ts' }, { callId: 'call-unique-id-2' }), reply('Done.'),
    ]);
    fireEvent.click(screen.getByRole('button', { name: /^Ran make/ }));
    const [thought, said, ran, read] = screen.getAllByRole('listitem');
    expect(within(thought).getByRole('button', { name: 'Thought for 12 seconds' })).toHaveAttribute('aria-expanded', 'false');
    expect(said).toHaveTextContent('Two things to fix.');
    expect(ran).toHaveTextContent('41s');
    expect(read.querySelector('.step-time')).toBeNull();
  });

  it('shows the steps of a chat that ended in a failure, with the error on the line', () => {
    show([ask('go'), call('read', { path: 'a.ts' }), call('exec', { command: 'fetch mail' }, { toolError: true, toolResult: 'no answer within 30 s' }), reply('It timed out.')]);
    const failed = screen.getAllByRole('listitem')[1];
    expect(failed).toHaveAttribute('data-state', 'failed');
    expect(failed).toHaveTextContent('Failed: Ran fetch mail no answer within 30 s');
  });

  it('tells a message to another agent as a step, with what became of it', async () => {
    show([ask('go'), call('sessions_send', {}, { agentMessage: { direction: 'sent', sessionKey: 'agent:bo:main', text: 'Is it **done**?', reply: 'Not yet.' } }), reply('Asked.')]);
    fireEvent.click(screen.getByRole('button', { name: /^Sent a message/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Sent a message to Bo' }));
    expect(screen.getByText('Bo answered')).toBeInTheDocument();
    expect(screen.getByText('Not yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open Bo’s chat/ }));
    expect(env.onOpenSession).toHaveBeenCalledWith('agent:bo:main');
  });

  it('stands the card of a chat an agent started after the words that lead to it', async () => {
    const HandedWork = ({ sessionKey, title }: { sessionKey: string; title?: string }) => <div data-testid="card">{title} {sessionKey}</div>;
    show([
      ask('go'), call('sessions_spawn', { agentId: 'bo', label: 'Cap it' }, { toolResult: '{"childSessionKey":"agent:bo:subagent:9"}' }),
      reply('Bo has started:\n\nThe draft is ready.'),
    ], { env: { ...env, HandedWork } });
    const card = screen.getByTestId('card');
    expect(card).toHaveTextContent('Cap it agent:bo:subagent:9');
    expect((await screen.findByText('Bo has started:')).compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(screen.getByText('The draft is ready.')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows only the step when the call names no chat', () => {
    const HandedWork = () => <div data-testid="card" />;
    show([ask('go'), call('sessions_spawn', { agentId: 'bo' }, { toolResult: 'refused' }), reply('No.')], { env: { ...env, HandedWork } });
    expect(screen.queryByTestId('card')).toBeNull();
    expect(screen.getByRole('button', { name: /^Handed one task to Bo/ })).toBeInTheDocument();
  });
});

describe('the running turn', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(NOW);
  });

  it('shows the last five calls and counts the ones before, with what runs now', () => {
    const calls = Array.from({ length: 16 }, (_, i) => call('read', { path: `f${i}.ts` }, { callId: `c${i}` }));
    show([ask('go'), ...calls], { run: running({ stage: 'tool_use', activityLog: [live('c16')] }) });
    expect(screen.getByRole('button', { name: '12 earlier steps' })).toHaveAttribute('aria-expanded', 'false');
    const steps = screen.getAllByRole('listitem');
    expect(steps).toHaveLength(5);
    expect(steps[4]).toHaveAttribute('data-state', 'now');
    expect(steps[4]).toHaveTextContent('Now: Running the tests make test');
    expect(steps[4]).toHaveTextContent('0:05');
    fireEvent.click(screen.getByRole('button', { name: '12 earlier steps' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(17);
  });

  it('shows a plan’s steps with the tool in use beside the current one', () => {
    show([ask('go')], { run: running({ activityLog: [live('c1')] }), plan: planOf({ card: { revision: 1, steps: planOf().card!.steps, note: 'Nearly there', measure: { label: 'files', value: 340, max: 1200 } } }) });
    const steps = screen.getAllByRole('listitem');
    expect(steps.map((step) => step.getAttribute('data-state'))).toEqual(['done', 'now', 'next']);
    expect(steps[1]).toHaveTextContent('Change it make test');
    expect(screen.getByText('340 of 1,200 files')).toBeInTheDocument();
    expect(screen.getByText('Nearly there')).toBeInTheDocument();
  });

  it('says that the agent thinks once nothing has been out for a moment', () => {
    const messages = [ask('go'), call('read', { path: 'a.ts' }, { callId: 'c1' })];
    const view = show(messages, { run: running({ activityLog: [live('c1')] }) });
    view.rerender(<Transcript messages={messages} env={env} run={running({ activityLog: [live('c1', { phase: 'completed', completedAt: NOW })] })} />);
    expect(screen.queryByText('Thinking')).toBeNull();
    act(() => { vi.advanceTimersByTime(900); });
    expect(screen.getByText('Thinking').closest('li')).toHaveAttribute('data-state', 'now');
  });

  it('stands the words of a recovery and of a failing model in place of the current step', () => {
    const view = show([ask('go')], { run: running({ stream: { html: '', isRecovering: true, recoveryReason: 'frame-gap' } }) });
    expect(screen.getByRole('listitem')).toHaveTextContent('Resyncing transcript: frame-gap');
    view.rerender(<Transcript messages={[ask('go')]} env={env} plan={planOf()} run={running({ retry: { message: 'The model is busy', attempt: 1 } as never })} />);
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('The model is busy');
    expect(screen.queryByText('Change it')).toBeNull();
  });

  it('says how long a run was silent, but not that it works while it waits for somebody', () => {
    const start = Date.now() - 60_000;
    const run = running({ startedAt: start, lastEventAt: start });
    const page = (waits?: Parameters<typeof Transcript>[0]['waits']) => (
      <RunClock start={start} visible><Transcript messages={[ask('go'), call('exec', { command: 'make deploy' })]} env={env} run={run} waits={waits} /></RunClock>
    );
    const view = render(page());
    expect(screen.getByText(/Still working, last update/)).toBeInTheDocument();
    view.rerender(page({ commands: [{ at: Date.now(), command: 'make deploy', state: 'waiting' }] }));
    expect(screen.getByText(/needs your OK/)).toBeInTheDocument();
    expect(screen.queryByText(/Still working/)).toBeNull();
  });

  it.each([
    ['waiting', 'needs', 'needs your OK'], ['denied', 'stopped', 'you said no'], ['withdrawn', 'stopped', 'not run'],
  ] as const)('marks a command that is %s', (state, diamond, words) => {
    show([ask('go'), call('exec', { command: 'make deploy' }, { toolResult: 'Approval required' }), reply('Ready.')], { waits: { commands: [{ at: NOW, command: 'make deploy', state }] } });
    const step = screen.getByRole('listitem');
    expect(step).toHaveAttribute('data-state', diamond);
    expect(step).toHaveTextContent(`Run make deploy ${words}`);
  });

  it('marks a step that asks you', () => {
    show([ask('go')], { run: running(), plan: planOf(), waits: { asks: true } });
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('Needs you: Change it asks you');
    expect(screen.getByRole('img', { name: 'Ada, waits for you' })).toBeInTheDocument();
  });

  it('puts the block at the end of the text, after words that follow a piece of code', async () => {
    const text = 'It holds.\n\nI expect a `429` on the last one';
    const { container } = show([ask('go')], { run: running({ stage: 'streaming', stream: { html: 'x', text }, text }) });
    await vi.waitFor(() => expect(container.querySelector('.arriving')).not.toBeNull());
    expect(container.querySelectorAll('.arriving')).toHaveLength(1);
    expect(container.querySelector('.arriving')?.tagName).toBe('P');
    expect(container.querySelector('.arriving')?.textContent).toBe('I expect a 429 on the last one');
  });

  it('folds the steps into one line when the answer is complete, unless somebody opened one', () => {
    const messages = [ask('go'), call('exec', { command: 'make' }, { toolResult: 'fine' })];
    const done = [...messages, reply('Done.', { terminalRunId: 'r' })];
    const view = show(messages, { run: running() });
    expect(screen.queryByRole('button', { name: /^Ran make/ })).toBeNull();
    view.rerender(<Transcript messages={done} env={env} run={null} />);
    const line = screen.getByRole('button', { name: /^Ran make/ });
    expect(line).toHaveAttribute('aria-expanded', 'false');
    expect(view.container.querySelector('[data-folding]')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(view.container.querySelector('[data-folding]')).toBeNull();
    expect(screen.queryByRole('listitem')).toBeNull();
    view.unmount();

    const opened = show(messages, { run: running() });
    fireEvent.click(screen.getByRole('button', { name: 'Ran' }));
    opened.rerender(<Transcript messages={done} env={env} run={null} />);
    expect(screen.getByRole('button', { name: /^Ran make/ })).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps the last words on screen until the answer is among the rows', () => {
    const messages = [ask('go')];
    const view = show(messages, { run: running({ stream: { html: 'x', text: 'Nearly' }, text: 'Nearly' }) });
    view.rerender(<Transcript messages={messages} env={env} run={null} />);
    expect(screen.getByText('Nearly')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1600); });
    expect(screen.queryByText('Nearly')).toBeNull();
  });

  it('still says on its line that it was stopped once the chat went on', () => {
    show([ask('go'), call('read', { path: 'a.ts' }, { toolResult: 'x' }), row('system', 'You stopped it', { stopped: 'you' }), ask('again'), reply('done')]);
    expect(screen.getByRole('button', { name: 'Read a.ts, stopped' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('says of a call nothing ever came back from only that it began', () => {
    show([ask('go'), call('write', { path: 'src/billing.ts', content: 'x' }), ask('again'), reply('done')]);
    expect(screen.getByRole('button', { name: 'Started to change billing.ts' })).toBeInTheDocument();
  });

  it('says of a refused command that it did not run, and of one that waits for an OK that it asked', () => {
    show([
      ask('go'), call('exec', { command: 'git push --force' }, { toolResult: 'Exec denied (gateway id=1, user-denied): git push --force', toolError: true }), reply('You said no.'),
      ask('and this'), call('exec', { command: 'npm run deploy' }, { toolResult: 'Approval required (id 1a, full 1a2b).' }), reply('It waits.'),
    ]);
    expect(screen.getByRole('button', { name: /^Did not run git push --force,/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Asked to run npm run deploy,/ })).toBeInTheDocument();
  });

  it('shows the whole command first in the opened step, and what was searched for', () => {
    show([ask('go'), call('exec', { command: 'git status --short && rm -rf ./cache' }, { toolResult: 'M a.ts' }), call('web_search', { query: 'when the tests ran' }, { toolResult: '3 hits' }), reply('Done.')]);
    fireEvent.click(screen.getByRole('button', { name: /^Ran git status --short …, searched the web,/ }));
    const [first, second] = screen.getAllByRole('listitem');
    fireEvent.click(within(first).getByRole('button', { name: 'Ran' }));
    expect(within(first).getByRole('group', { name: 'Result' }).textContent).toBe('git status --short && rm -rf ./cacheM a.ts');
    fireEvent.click(within(second).getByRole('button', { name: 'Searched the web' }));
    expect(within(second).getByLabelText('What it was given')).toHaveTextContent('when the tests ran');
  });

  it('keeps what was added to the reply in sight: beside the plan, and under the line once the work folds', () => {
    const rows = [ask('go'), call('read', { path: 'a.ts' }, { toolResult: 'x' }), row('user', 'Use the staging key', { tempId: 'k1' })];
    const { rerender } = show(rows, { run: running(), plan: planOf(), steered: new Set(['k1']) });
    const steps = screen.getAllByRole('listitem').map((step) => step.textContent);
    expect(steps.filter((words) => words?.includes('You added Use the staging key'))).toHaveLength(1);
    expect(steps).toHaveLength(4);
    vi.useFakeTimers();
    rerender(<Transcript messages={[...rows, reply('Done.')]} env={env} steered={new Set(['k1'])} />);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('button', { name: /^Read a.ts/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Use the staging key')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /^Read a.ts/ }));
    expect(screen.getAllByText('Use the staging key')).toHaveLength(1);
  });

  it('keeps the last words of a run with its own turn, not with a message that went in after it', () => {
    const rows = [ask('go'), call('read', { path: 'a.ts' })];
    const { rerender } = show(rows, { run: running({ text: 'Half an answer' }) });
    rerender(<Transcript messages={[...rows, ask('and then?')]} env={env} />);
    expect(screen.queryByText('Half an answer')).toBeNull();
    rerender(<Transcript messages={rows} env={env} run={running({ text: 'Half an answer' })} />);
    rerender(<Transcript messages={rows} env={env} />);
    expect(screen.getByText('Half an answer')).toBeInTheDocument();
  });

  it('says that it was stopped, and offers a failed message again', () => {
    const send = vi.fn(async () => ({ ok: true as const }));
    show([ask('go'), call('read', { path: 'a.ts' }), row('system', 'You stopped it', { stopped: 'you' })], { failedTurn: { sessionKey: 'agent:ada:main', key: 'k', send } });
    expect(screen.getByText('You stopped it').closest('li')).toHaveAttribute('data-state', 'stopped');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(send).toHaveBeenCalled();
  });

  it('keeps an unfinished plan with its turn as paused, to ask about or dismiss', () => {
    const plan = planOf({ over: true, paused: true, ask: { busy: false, again: false, disabled: false, send: vi.fn() } });
    show([ask('go'), reply('That is all for now.')], { plan });
    const paused = screen.getByRole('region', { name: 'Paused plan' });
    expect(within(paused).getByRole('button', { name: /Paused, Change it/ })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(paused).getByRole('button', { name: /Paused, Change it/ }));
    expect(within(paused).getAllByRole('listitem')).toHaveLength(3);
    fireEvent.click(within(paused).getByRole('button', { name: 'Ask the agent for an update of the plan' }));
    fireEvent.click(within(paused).getByRole('button', { name: 'Dismiss the plan' }));
    expect(plan.ask?.send).toHaveBeenCalled();
    expect(plan.dismiss).toHaveBeenCalled();
  });
});

describe('tools of a turn', () => {
  it('copies the answers as Markdown, without the steps', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    show([ask('go'), call('read'), reply('**One**'), reply('- two')], { onPin: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Copy the reply' }));
    expect(writeText).toHaveBeenCalledWith('**One**\n\n- two');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument());
    vi.unstubAllGlobals();
  });

  it('shows a turn as pinned by a pin that is on its reply', () => {
    show([ask('go', { tempId: 'a' }), reply('ok', { terminalRunId: 'run-1' })], { onPin: vi.fn(), pins: new Set(['assistant/run-1']) });
    expect(screen.getByRole('button', { name: 'Unpin this' })).toHaveAttribute('aria-pressed', 'true');
  });
});
