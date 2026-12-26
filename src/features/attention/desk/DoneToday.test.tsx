import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/types';
import { TODAY_SECTIONS_KEY } from '../today/todaySections';
import type { ThreadSummary } from '../useAttentionSummaries';
import { DayOnDesk, type DayProps } from './DayOnDesk';
import { at, cron, FORGE_MAIN, LIVE_SOURCES, NOW, stubFetch, SUBAGENT, task } from './testDay';

const summariesMock = vi.fn<(args: { sessionKeys: string[] }) => Record<string, ThreadSummary>>(() => ({}));
vi.mock('../useAttentionSummaries', () => ({ useAttentionSummaries: (args: { sessionKeys: string[] }) => summariesMock(args) }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({ connectionState: 'connected', rpc: async () => ({}), subscribe: () => () => {} }) }));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [{ sessionKey: 'agent:scout:main', label: 'Scout' }], identityNames: { scout: 'Scout' }, agentName: 'Atlas', currentSession: 'agent:scout:main', sessionsReady: true }),
}));

const summaries = (map: Record<string, ThreadSummary>) => (args: { sessionKeys: string[] }) => (
  Object.fromEntries(args.sessionKeys.filter((key) => map[key]).map((key) => [key, map[key]]))
);
const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => (method === 'chat.send' ? { runId: params.idempotencyKey, status: 'started' } : {}));

function renderDay(props: DayProps = {}) {
  const onOpen = vi.fn();
  const showChat = vi.fn();
  const all = { rpc, onOpen, showChat, ...props };
  const view = render(<DayOnDesk {...all} />);
  return { ...view, onOpen, showChat, again: (next: DayProps) => view.rerender(<DayOnDesk {...all} {...next} />) };
}

const done = () => screen.getByTestId('desk-done');
const doneRows = () => within(done()).queryAllByTestId('today-row');
const rowFor = (text: string) => {
  const row = [...screen.queryAllByTestId('today-row'), ...screen.queryAllByTestId('today-chat')].find((one) => one.textContent?.includes(text));
  if (!row) throw new Error(`no row about ${text}`);
  return row;
};
const blockOf = (row: HTMLElement) => row.closest('li')!;
const openChats = () => fireEvent.click(screen.getByRole('button', { name: /^Chats \w+, \d/ }));
const sentTo = async () => {
  await waitFor(() => expect(rpc.mock.calls.some(([method]) => method === 'chat.send')).toBe(true));
  return rpc.mock.calls.find(([method]) => method === 'chat.send')![1];
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  rpc.mockClear();
  summariesMock.mockReset();
  summariesMock.mockImplementation(() => ({}));
  stubFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('done today', () => {
  it('lists what was finished, newest first, with when, what and who', () => {
    renderDay({ tasks: [task({ id: 'a', title: 'First', updatedAt: at(11) }), task({ id: 'b', title: 'Second', updatedAt: at(14, 12) })] });
    expect(doneRows().map((row) => row.textContent)).toEqual(['14:12SecondForge', '11:00FirstForge']);
  });

  it('shows five, and the others on request', () => {
    renderDay({ tasks: Array.from({ length: 9 }, (_, i) => task({ id: `t${i}`, title: `Task ${i}`, updatedAt: at(5 + i) })) });
    expect(doneRows()).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: '4 more' }));
    expect(doneRows()).toHaveLength(9);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(doneRows()).toHaveLength(5);
  });

  it('a task carries the pull requests it merged, and Nudge goes to its agent with what it is about', async () => {
    renderDay({
      sessions: [{ key: 'agent:scout:main', identityName: 'Scout', updatedAt: at(14) }],
      tasks: [task({
        assignee: undefined, run: undefined, result: undefined,
        feedback: [{ at: at(14, 12), by: 'agent:scout', note: 'Merged #456 as 8a0b787 (https://github.com/acme/app/pull/456). Closing card.' }],
      })],
    });
    const row = rowFor('Fix the flaky retry test');
    expect(row).toHaveTextContent('#456Scout');
    expect(doneRows()).toHaveLength(1);
    fireEvent.click(row);
    const detail = within(blockOf(row)).getByTestId('today-row-detail');
    expect(within(detail).getByRole('link', { name: 'Open PR #456' })).toHaveAttribute('href', 'https://github.com/acme/app/pull/456');
    fireEvent.click(within(detail).getByRole('button', { name: 'Nudge' }));
    const field = within(detail).getByRole('textbox', { name: 'Nudge Scout' });
    fireEvent.change(field, { target: { value: 'Is the device test done?' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    const sent = await sentTo();
    expect(sent.sessionKey).toBe('agent:scout:main');
    expect(String(sent.message)).toBe('About the task "Fix the flaky retry test", done at 14:12.\n\nIs the device test done?');
  });

  it('opens to its result and to what its chat was about, whose summary is asked for then', () => {
    summariesMock.mockImplementation(summaries({ 'agent:forge:main': { status: 'ready', text: 'Forge patched the backoff.' } }));
    const { onOpen, showChat } = renderDay({ tasks: [task()] });
    expect(summariesMock.mock.calls.at(-1)![0].sessionKeys).toEqual([]);
    const row = rowFor('Fix the flaky retry test');
    fireEvent.click(row);
    expect(summariesMock.mock.calls.at(-1)![0].sessionKeys).toEqual(['agent:forge:main']);
    const detail = within(blockOf(row)).getByTestId('today-row-detail');
    expect(within(detail).getByText('Patched the retry backoff and reran the suite.')).toBeInTheDocument();
    expect(within(detail).getByText('Forge patched the backoff.')).toBeInTheDocument();
    fireEvent.click(within(detail).getByRole('button', { name: 'Open task' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'task', id: 't1' });
    fireEvent.click(within(detail).getByRole('button', { name: 'Show the chat' }));
    expect(showChat).toHaveBeenCalledWith('agent:forge:main');
  });

  it('holds a long result to six lines, with Show all in place', () => {
    const long = Array.from({ length: 12 }, (_, i) => `Shipped part ${i + 1} of the mobile shell with its icons and theme color.`).join(' ');
    renderDay({ tasks: [task({ result: long })] });
    fireEvent.click(rowFor('Fix the flaky retry test'));
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    cleanup();
    renderDay({ tasks: [task({ result: 'Patched it.' })] });
    fireEvent.click(rowFor('Fix the flaky retry test'));
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull();
  });

  it('keeps a row that is open where it stands when another arrives, marks that one as new, and sorts once it is closed', () => {
    const older = task({ id: 'a', title: 'Older task', updatedAt: at(10) });
    const { again } = renderDay({ tasks: [older] });
    fireEvent.click(rowFor('Older task'));
    again({ tasks: [older, task({ id: 'b', title: 'Newer task', updatedAt: at(14) })] });
    expect(doneRows().map((row) => row.textContent)).toEqual([expect.stringContaining('Older task'), expect.stringContaining('Newer task New')]);
    fireEvent.click(rowFor('Older task'));
    expect(doneRows().map((row) => row.textContent)).toEqual([expect.stringMatching(/Newer task(?! New)/), expect.stringContaining('Older task')]);
  });

  it('keeps the order while the pointer is over the list, and open rows while the Desk is off screen', () => {
    const older = task({ id: 'a', title: 'Older task', updatedAt: at(10) });
    const both = [older, task({ id: 'b', title: 'Newer task', updatedAt: at(14) })];
    const { again } = renderDay({ tasks: [older], held: true });
    again({ tasks: both, held: true });
    expect(doneRows()[0]).toHaveTextContent('Older task');
    again({ tasks: both, held: false });
    expect(doneRows()[0]).toHaveTextContent('Newer task');
    fireEvent.click(rowFor('Older task'));
    again({ tasks: both, held: false, active: false });
    again({ tasks: both, held: false });
    expect(rowFor('Older task')).toHaveAttribute('aria-expanded', 'true');
  });

  it('says that nothing has finished only once every source has answered', async () => {
    const view = renderDay({ sources: { ...LIVE_SOURCES, tasks: { state: 'loading' } } });
    expect(within(done()).getByText('Loading tasks.')).toBeInTheDocument();
    expect(within(done()).queryByText(/Nothing has finished/)).toBeNull();
    view.again({ sources: { ...LIVE_SOURCES, tasks: { state: 'error', error: 'HTTP 500' } } });
    expect(within(done()).queryByText(/Nothing has finished/)).toBeNull();
    view.again({ sources: LIVE_SOURCES });
    expect(await within(done()).findByText('Nothing has finished yet today.')).toBeInTheDocument();
  });

  it('before 04:00 the day is still the one before, and is called by its weekday', () => {
    // Saturday, 01:30: the working day is Friday's
    renderDay({
      now: new Date(2026, 10, 28, 1, 30).getTime(),
      tasks: [task({ title: 'Done before midnight', updatedAt: new Date(2026, 10, 27, 23, 10).getTime() })],
      sessions: [{ ...FORGE_MAIN, updatedAt: new Date(2026, 10, 27, 22, 40).getTime() }],
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName(/^Friday/);
    expect(within(done()).getByRole('heading', { level: 2, name: 'Done Friday' })).toBeInTheDocument();
    expect(rowFor('Done before midnight')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chats Friday, 1' })).toBeInTheDocument();
    // A chat of Friday evening belongs to that day, and so does its summary
    expect(summariesMock.mock.calls.some(([args]) => args.sessionKeys.includes('agent:forge:main'))).toBe(true);
  });
});

describe('the crons of the day', () => {
  it('stand among what is done with their latest run, and every run is behind one line', async () => {
    stubFetch({
      runs: {
        c1: [{ ts: at(7), status: 'ok', summary: 'Brief sent', durationMs: 4_200, deliveryStatus: 'not-delivered' }, { ts: at(6), status: 'ok' }],
        c3: [{ ts: at(14), status: 'ok' }],
      },
    });
    const { onOpen } = renderDay({
      crons: [cron({ nextRun: new Date(at(19)).toISOString() }), cron({ id: 'c3', name: 'Merge watch', lastRun: new Date(at(14)).toISOString() })],
    });
    const toggle = await screen.findByRole('button', { name: '3 cron runs, all fine' });
    expect(doneRows().map((row) => row.textContent)).toEqual([expect.stringContaining('Merge watch'), expect.stringContaining('Morning brief')]);
    fireEvent.click(toggle);
    const jobs = within(screen.getByTestId('today-crons-ok')).getAllByTestId('today-row');
    expect(jobs.map((row) => row.textContent)).toEqual([expect.stringContaining('Merge watch1 run, fine'), expect.stringContaining('Morning brief2 runs, all fine')]);

    fireEvent.click(rowFor('Morning brief'));
    const detail = screen.getAllByTestId('today-row-detail')[0];
    expect(detail).toHaveTextContent('Brief sent');
    expect(detail).toHaveTextContent(/not delivered/i);
    expect(detail).toHaveTextContent('It runs next at 19:00');
    fireEvent.click(within(detail).getByRole('button', { name: 'Open cron' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'cron', id: 'c1' });
  });

  it('counts what failed among twelve runs, and assumes nothing about delivery', async () => {
    stubFetch({ runs: { c1: Array.from({ length: 12 }, (_, i) => ({ ts: at(13 - i), runId: String(i), status: i === 11 ? 'error' : 'ok', triggerFired: false })) } });
    renderDay({ crons: [cron({ lastRun: new Date(at(13)).toISOString() })] });
    fireEvent.click(await screen.findByRole('button', { name: '12 cron runs, 1 failed' }));
    fireEvent.click(within(screen.getByTestId('today-crons-ok')).getByTestId('today-row'));
    const detail = screen.getAllByTestId('today-row-detail').at(-1)!;
    expect(detail).toHaveTextContent('Its check found nothing to do');
    expect(detail).not.toHaveTextContent(/deliver/i);
  });

  it('tells of a failure that is over, in the row of its job', async () => {
    stubFetch({ runs: { c1: [{ ts: at(12, 3), status: 'ok' }, { ts: at(9), status: 'error', error: 'AccessDenied' }] } });
    renderDay({ crons: [cron({ lastRun: new Date(at(12, 3)).toISOString() })] });
    await waitFor(() => expect(rowFor('Morning brief')).toHaveTextContent('recovered'));
    expect(doneRows()).toHaveLength(1);
    fireEvent.click(rowFor('Morning brief'));
    const detail = screen.getByTestId('today-row-detail');
    expect(detail).toHaveTextContent('Failed at 09:00, and ran well again at 12:03.');
    expect(detail).toHaveTextContent('AccessDenied');
  });

  it('says when a later check of a failed job was fine', async () => {
    stubFetch({ runs: { c1: [{ ts: at(9), status: 'error', error: 'Trigger script timed out' }] } });
    renderDay({ crons: [cron({ scheduleKind: 'every', lastStatus: 'error', lastRun: new Date(at(9)).toISOString(), consecutiveErrors: 0, lastTriggerEvalAtMs: at(12, 10) })] });
    await waitFor(() => expect(rowFor('Morning brief')).toHaveTextContent('fine again'));
    fireEvent.click(rowFor('Morning brief'));
    expect(screen.getByTestId('today-row-detail')).toHaveTextContent('A check at 12:10 was fine.');
  });

  it('leaves a job that fails now to the list above', async () => {
    stubFetch({ runs: { c2: [{ ts: at(13), status: 'error', error: 'Timeout' }] } });
    renderDay({ tasks: [task()], crons: [cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })] });
    await waitFor(() => expect(within(done()).queryByText('Loading cron runs.')).toBeNull());
    expect(within(done()).queryByText('Nightly backup')).toBeNull();
    expect(doneRows()).toHaveLength(1);
  });
});

describe('the chats of the day', () => {
  const ATLAS: Session = { key: 'agent:main:main', channel: 'telegram', updatedAt: at(14, 50) };
  const DIRECT: Session = { key: 'agent:main:telegram:bot:direct:42', channel: 'telegram', updatedAt: at(14, 40) };

  it('are folded to their count, and it is remembered whether they are open', () => {
    const { unmount } = renderDay({ sessions: [FORGE_MAIN] });
    expect(screen.queryAllByTestId('today-chat')).toHaveLength(0);
    openChats();
    expect(screen.getAllByTestId('today-chat')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(TODAY_SECTIONS_KEY)!)).toEqual({ desk: { earlier: true } });
    unmount();
    renderDay({ sessions: [FORGE_MAIN] });
    expect(screen.getAllByTestId('today-chat')).toHaveLength(1);
  });

  it('open and close where storage cannot be read or written', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    renderDay({ sessions: [FORGE_MAIN] });
    openChats();
    expect(screen.getAllByTestId('today-chat')).toHaveLength(1);
    getItem.mockRestore();
    setItem.mockRestore();
  });

  it('say what they are about in their first whole sentence, and shimmer until it lands', () => {
    const sentence = 'Atlas rewrote the deploy script for v1.6.0, moved the health check behind the restart and tested it twice, so the way back is covered.';
    summariesMock.mockImplementation(summaries({ 'agent:forge:main': { status: 'pending' } }));
    const sessions = [FORGE_MAIN, ATLAS, DIRECT];
    const { again } = renderDay({ sessions });
    openChats();
    expect(within(rowFor('Forge')).getByTestId('summary-shimmer')).toHaveAttribute('aria-hidden', 'true');
    expect(within(rowFor('Forge')).queryByTestId('today-gist')).toBeNull();
    expect(within(rowFor('Atlas')).getByTestId('summary-shimmer')).toBeInTheDocument();

    summariesMock.mockImplementation(summaries({
      'agent:forge:main': { status: 'ready', text: 'Forge patched the backoff. Tests pass.' },
      'agent:main:main': { status: 'error' },
      [DIRECT.key!]: { status: 'ready', text: `${sentence} ${'It also cleaned the logs. '.repeat(10)}` },
    }));
    again({ sessions });
    expect(within(rowFor('Forge')).getByTestId('today-gist')).toHaveTextContent(/^Forge patched the backoff\.$/);
    expect(screen.getByText(sentence)).toBeInTheDocument();
    // An error never shimmers: there is just nothing to say
    expect(within(screen.getByTestId('today-earlier')).queryByTestId('summary-shimmer')).toBeNull();
  });

  it('never shimmer when nobody asked for their summary', () => {
    renderDay({ sessions: [FORGE_MAIN], asked: new Set() });
    openChats();
    expect(within(screen.getByTestId('today-earlier')).queryByTestId('summary-shimmer')).toBeNull();
  });

  it('leave out what works, waits or fails, because that stands elsewhere on the Desk', () => {
    summariesMock.mockImplementation(summaries({ 'agent:main:main': { status: 'ready', text: 'Wrote it. Ship it?', lastSpeaker: 'agent', lastAt: at(14, 50), judged: true, ask: 'Ship it?' } }));
    renderDay({ sessions: [ATLAS, { ...FORGE_MAIN, hasActiveRun: true }, { key: 'agent:scout:main', identityName: 'Scout', updatedAt: at(12) }] });
    openChats();
    expect(screen.getAllByTestId('today-chat').map((row) => row.textContent)).toEqual([expect.stringContaining('Scout')]);
  });

  it('keep a finished run under its chat, and a question about it goes to who started it', async () => {
    renderDay({ sessions: [FORGE_MAIN, SUBAGENT] });
    openChats();
    expect(screen.getAllByTestId('today-chat')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /1 run finished/ }));
    expect(screen.getAllByTestId('today-chat').map((row) => row.textContent)).toEqual([expect.stringContaining('Forge'), expect.stringContaining('fix-retry')]);
    // It is a run, not a result, so it is not among what is done
    expect(doneRows()).toHaveLength(0);

    const run = rowFor('fix-retry');
    expect(run).toHaveTextContent('Finished 13:40');
    fireEvent.click(run);
    const detail = within(blockOf(run)).getByTestId('today-row-detail');
    fireEvent.click(within(detail).getByRole('button', { name: 'Ask Forge' }));
    const field = within(detail).getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(field, { target: { value: 'Did it pass on CI?' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    const sent = await sentTo();
    expect(sent.sessionKey).toBe('agent:forge:main');
    expect(String(sent.message)).toMatch(/^About the subagent "fix-retry" \(agent:forge:subagent:fix\), which finished at 13:40\.\n\nDid it pass on CI\?$/);
    await act(async () => {});
    expect(screen.getAllByTestId('inline-reply')).toHaveLength(1);
  });

  it('ask for the summaries of all of them at once', () => {
    renderDay({ sessions: [ATLAS, FORGE_MAIN, SUBAGENT, DIRECT] });
    const all = ['agent:forge:main', 'agent:forge:subagent:fix', 'agent:main:main', 'agent:main:telegram:bot:direct:42'];
    expect(summariesMock.mock.calls.some(([args]) => [...args.sessionKeys].sort().join() === all.join())).toBe(true);
  });
});
