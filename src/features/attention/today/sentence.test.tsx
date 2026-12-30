/** The sentence at the top of the Desk: what it is told, when it is asked for, and what stands there without it. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_QUESTIONS_STATE, type QuestionPrompt } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import { publishGatewayMethods } from '@/lib/gatewayMethods';
import type { Session } from '@/types';
import { AttentionView } from '../AttentionView';
import { DayOnDesk, type DayProps } from '../desk/DayOnDesk';
import { at, cron, factsAsked, FORGE_MAIN, live, LIVE_SOURCES, NOW, stubFetch, SUBAGENT, task } from '../desk/testDay';
import type { ThreadSummary } from '../useAttentionSummaries';

const sourcesMock = vi.fn();
const sessionMock = vi.fn();
const gatewayMock = vi.fn();
const questionsMock = vi.fn<() => QuestionsApi | null>(() => null);
const summariesMock = vi.fn<(args: { sessionKeys: string[] }) => Record<string, ThreadSummary>>(() => ({}));
vi.mock('../desk/Dictation', () => ({ Dictation: () => null }));
vi.mock('../useAttentionSummaries', () => ({ useAttentionSummaries: (args: { sessionKeys: string[] }) => summariesMock(args) }));
vi.mock('../useAttentionSources', () => ({ useAttentionSources: () => sourcesMock() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => sessionMock() }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gatewayMock() }));
vi.mock('@/features/questions/QuestionsContext', () => ({ useQuestionsContext: () => questionsMock() }));

const renderDay = (props: DayProps = {}) => render(<DayOnDesk {...props} />);
const asked = (fetchMock: ReturnType<typeof stubFetch>) => fetchMock.mock.calls.some(([url]) => url === '/api/attention/day-summary');
const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  gatewayMock.mockReturnValue({ connectionState: 'connected', rpc: async () => ({}), subscribe: () => () => {} });
  questionsMock.mockReturnValue(null);
  sessionMock.mockReturnValue({ sessions: [], sessionsLoading: false, agentStatus: {}, busyState: {} });
  summariesMock.mockReset();
  summariesMock.mockImplementation(() => ({}));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('what the sentence is told', () => {
  it('has what was done and what fails, and not the runs that went well or a failure that is over', async () => {
    const fetchMock = stubFetch({
      runs: {
        c1: [{ ts: at(12, 3), status: 'ok' }, { ts: at(9), status: 'error', error: 'AccessDenied' }],
        c2: [{ ts: at(13), status: 'error', error: 'Timeout' }],
      },
      day: { status: 'ready', text: 'The nightly backup is failing. Forge fixed the retry test.' },
    });
    renderDay({
      sessions: [FORGE_MAIN],
      tasks: [task(), task({ id: 't2', title: 'Ship notes', feedback: [{ at: at(14, 20), by: 'agent:forge', note: 'Merged #458 as 5edad4f.' }], updatedAt: at(14, 20) })],
      crons: [cron({ lastRun: new Date(at(12, 3)).toISOString() }), cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })],
    });
    expect(await screen.findByTestId('today-paragraph')).toHaveTextContent('The nightly backup is failing.');
    const facts = factsAsked(fetchMock);
    expect(facts.counts).toEqual({ sessions: 1, done: 2, merged: 1, cronFailed: 1 });
    expect(facts.failing).toEqual(['Cron Nightly backup is failing: Timeout']);
    expect(facts.waiting).toEqual([]);
    expect(facts.done).toContain('14:20 PR #458 merged (Ship notes)');
    expect(facts.done.join('\n')).not.toContain('Morning brief');
  });

  it('leaves out a failure that was marked as seen, of a cron and of a chat', async () => {
    const failedAt = (id: string, h: number) => cron({ id, name: `Job ${id}`, lastRun: new Date(at(h)).toISOString(), lastStatus: 'error' });
    const failedRun = (key: string, label: string): Session => ({ ...SUBAGENT, key: `agent:forge:subagent:${key}`, label, status: 'failed', startedAt: at(13), lastRunError: 'Rate limited' });
    const fetchMock = stubFetch({
      runs: { a: [{ ts: at(12), status: 'error', error: 'Timeout' }], b: [{ ts: at(14), status: 'error', error: 'Quota' }] },
      day: { status: 'ready', text: 'A rough day.' },
    });
    renderDay({
      seen: ['Job a', 'Wire web push'], crons: [failedAt('a', 12), failedAt('b', 14)],
      sessions: [FORGE_MAIN, failedRun('push', 'Wire web push'), failedRun('docs', 'Index the docs')],
    });
    await screen.findByTestId('today-paragraph');
    const { failing, chats } = factsAsked(fetchMock);
    expect(failing.sort()).toEqual(['Cron Job b is failing: Quota', 'Index the docs failed: Rate limited']);
    const lineOf = (title: string) => chats.find((line) => line.startsWith(title));
    expect(lineOf('Index the docs')).toContain('failing');
    expect(lineOf('Wire web push')).toBeDefined();
    expect(lineOf('Wire web push')).not.toContain('failing');
  });
});

describe('when it is asked for', () => {
  it('waits for every source, because half a day is never told as the whole', async () => {
    const fetchMock = stubFetch({ day: { status: 'ready', text: 'Never asked.' } });
    const view = renderDay({ sources: { ...LIVE_SOURCES, tasks: { state: 'loading' } } });
    await act(async () => { await Promise.resolve(); });
    expect(asked(fetchMock)).toBe(false);
    expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull();
    view.rerender(<DayOnDesk sourcesReady={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(asked(fetchMock)).toBe(false);
    expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull();
    expect(screen.queryByTestId('attention-brief-toggle')).toBeNull();
    view.rerender(<DayOnDesk />);
    await waitFor(() => expect(asked(fetchMock)).toBe(true));
  });

  it('is not written for a phone, nor while the Desk is off screen', async () => {
    const fetchMock = stubFetch({ day: { status: 'ready', text: 'Never asked.' } });
    const view = renderDay({ compact: true, tasks: [task()] });
    view.rerender(<DayOnDesk active={false} tasks={[task()]} />);
    await act(async () => { await Promise.resolve(); });
    expect(asked(fetchMock)).toBe(false);
  });
});

describe('on a gateway that has no agent to write it', () => {
  afterEach(() => act(() => publishGatewayMethods(null)));

  it('has no place, no button and no request', async () => {
    const fetchMock = stubFetch({ day: { status: 'ready', text: 'Never asked.' } });
    act(() => publishGatewayMethods(new Set(['chat.send', 'sessions.list'])));
    renderDay({ tasks: [task()] });
    await act(async () => { await Promise.resolve(); });
    expect(asked(fetchMock)).toBe(false);
    expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull();
    expect(screen.queryByTestId('attention-brief-toggle')).toBeNull();
  });

  it.each([['lists agent', new Set(['chat.send', 'sessions.list', 'agent'])], ['sends no list', null]])('keeps the place while one may come: it %s', async (_label, methods) => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    act(() => publishGatewayMethods(methods));
    renderDay();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('today-paragraph-shimmer')).toBeInTheDocument();
  });
});

describe('what stands in its place', () => {
  it('shimmers until the first one lands', async () => {
    stubFetch({ day: { status: 'pending' } });
    renderDay({ sessions: [FORGE_MAIN], tasks: [task()] });
    const shimmer = await screen.findByTestId('today-paragraph-shimmer');
    expect(within(shimmer).getByRole('status')).toHaveTextContent('Summarizing the day');
    expect(screen.queryByTestId('today-paragraph')).toBeNull();
  });

  it('stops when the request fails, and leaves the date alone', async () => {
    let fail: ((error: Error) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn((url: string) => (url === '/api/attention/day-summary'
      ? new Promise((_, reject) => { fail = reject; })
      : Promise.resolve({ ok: true, status: 200, json: async () => ({}) }))));
    renderDay({ sessions: [FORGE_MAIN], tasks: [task()] });
    await waitFor(() => expect(fail).toBeDefined());
    expect(screen.getByTestId('today-paragraph-shimmer')).toBeInTheDocument();
    await act(async () => { fail!(new Error('gone')); });
    await waitFor(() => expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Saturday/);
    // Nothing to put away, so there is no button for it
    expect(screen.queryByTestId('attention-brief-toggle')).toBeNull();
  });

  it('keeps the last one, muted and with its time, while a new one is written or could not be', async () => {
    for (const day of [{ status: 'pending' }, { status: 'ready', stale: true }]) {
      stubFetch({ day: { ...day, text: 'Forge fixed the retry test.', updatedAt: at(13, 5) } });
      const view = renderDay({ sessions: [FORGE_MAIN], tasks: [task()] });
      expect(await screen.findByTestId('today-paragraph')).toHaveAttribute('data-stale', 'true');
      expect(screen.getByText('as of 13:05')).toBeInTheDocument();
      view.unmount();
    }
    stubFetch({ day: { status: 'ready', text: 'Forge fixed the retry test.', updatedAt: at(13, 5) } });
    renderDay({ sessions: [FORGE_MAIN], tasks: [task()] });
    expect(await screen.findByTestId('today-paragraph')).not.toHaveAttribute('data-stale');
  });
});

describe('on the Desk', () => {
  const ATLAS: Session = { key: 'agent:main:main', identityName: 'Atlas', updatedAt: at(14, 30) };
  const sources = (over = {}) => ({ tasks: [], proposals: [], crons: [], sources: { tasks: live(), proposals: live(), crons: live() }, refresh: vi.fn(), ...over });

  function serve(day: () => Response | Promise<Response>) {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), JSON_HEADERS);
      if (url === '/api/attention/later') return json({ later: [] });
      if (url === '/api/attention/seen') return json({ seen: [] });
      if (url === '/api/attention/day-summary') return day();
      void init;
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  const sentence = (text: string) => new Response(JSON.stringify({ summary: { status: 'ready', text, updatedAt: NOW } }), JSON_HEADERS);
  const show = () => render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

  it('is told a question that waits, and not the older one its chat had', async () => {
    const prompt: QuestionPrompt = {
      id: 'q1', agentId: 'main', sessionKey: 'agent:main:main', createdAtMs: NOW - 5 * 60_000, expiresAtMs: NOW + 25 * 60_000, status: 'pending',
      questions: [{ questionId: 'deploy', header: 'Deploy', question: 'Should the production build go out now?', options: [{ label: 'Deploy now', recommended: true }, { label: 'Wait' }] }],
    };
    questionsMock.mockReturnValue({
      state: { ...EMPTY_QUESTIONS_STATE, prompts: { q1: prompt } }, toggleOption: vi.fn(), setFreeText: vi.fn(), setStep: vi.fn(), submit: vi.fn(async () => true),
      skip: vi.fn(async () => true), routeComposerMessage: vi.fn(() => false), dismissNotice: vi.fn(), refresh: vi.fn(async () => {}),
    } as unknown as QuestionsApi);
    sessionMock.mockReturnValue({ sessions: [ATLAS], sessionsLoading: false, agentStatus: {}, busyState: {} });
    sourcesMock.mockReturnValue(sources({ tasks: [task()] }));
    summariesMock.mockImplementation(() => ({
      'agent:main:main': { status: 'ready', text: 'An older turn.', lastSpeaker: 'agent', lastAt: NOW - 20 * 60_000, judged: true, ask: 'An older question?' },
    }));
    const fetchMock = serve(() => sentence('Atlas asks about deploying.'));
    show();
    await screen.findByTestId('today-paragraph');
    const { waiting } = factsAsked(fetchMock as never);
    expect(waiting.some((line) => line.includes('Should the production build go out now?'))).toBe(true);
    expect(waiting.some((line) => line.includes('An older question'))).toBe(false);
  });

  it('is not asked for while proposals, commands or what was set aside are still being read', async () => {
    sessionMock.mockReturnValue({ sessions: [ATLAS], sessionsLoading: false, agentStatus: {}, busyState: {} });
    sourcesMock.mockReturnValue(sources({ sources: { tasks: live(), proposals: { state: 'loading' }, crons: live() } }));
    gatewayMock.mockReturnValue({
      connectionState: 'connected', subscribe: () => () => {},
      rpc: (method: string) => (method === 'exec.approval.list' ? new Promise(() => {}) : Promise.resolve({})),
    });
    const fetchMock = serve(() => sentence('Too early.'));
    show();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(asked(fetchMock as never)).toBe(false);
  });

  it('names it among what could not be read, keeps the one it had, and takes both back once it is there again', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.setItem('nerve:attention:introduced', '1');
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} });
    sourcesMock.mockReturnValue(sources({ tasks: [task()] }));
    summariesMock.mockImplementation(() => ({ 'agent:forge:main': { status: 'empty' } }));
    let answer = () => sentence('The first one.');
    serve(() => answer());
    const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    show();
    await later(100);
    expect(screen.getByTestId('today-paragraph')).toHaveTextContent('The first one.');
    expect(screen.queryByTestId('attention-source-line')).toBeNull();

    answer = () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await later(100);
    expect(screen.getByTestId('today-paragraph')).toHaveTextContent('The first one.');
    expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/The day’s sentence .*could not be read/);

    answer = () => sentence('It is back.');
    await later(65_000);
    expect(screen.getByTestId('today-paragraph')).toHaveTextContent('It is back.');
    expect(screen.queryByTestId('attention-source-line')).toBeNull();
  });

  it('retries a failed sentence from the source line and clears the failure on success', async () => {
    localStorage.setItem('nerve:attention:introduced', '1');
    sourcesMock.mockReturnValue(sources({ tasks: [task()] }));
    let ready = false;
    serve(() => ready ? sentence('The queue is clear.') : new Response(JSON.stringify({ summary: { status: 'error' } }), JSON_HEADERS));
    show();
    const line = await screen.findByTestId('attention-source-line');
    expect(line).toHaveTextContent(/day’s sentence/);
    expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull();
    ready = true;
    fireEvent.click(within(line).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('today-paragraph')).toHaveTextContent('The queue is clear.');
    expect(screen.queryByTestId('attention-source-line')).toBeNull();
  });

  it('says so too when the server answers without one', async () => {
    localStorage.setItem('nerve:attention:introduced', '1');
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} });
    sourcesMock.mockReturnValue(sources({ tasks: [task()] }));
    summariesMock.mockImplementation(() => ({ 'agent:forge:main': { status: 'empty' } }));
    serve(() => new Response('{}', JSON_HEADERS));
    show();
    await waitFor(() => expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/day’s sentence/));
    expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull();
  });
});
