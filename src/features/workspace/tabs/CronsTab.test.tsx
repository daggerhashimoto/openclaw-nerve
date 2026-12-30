import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetGatewayRouteAnswers } from '@/lib/gatewayMethods';
import { learnModels } from '@/lib/knownModels';
import { rawJob, SEND_LINE, type Raw } from '../cronJobs.testdata';
import { resetDrafts } from '../crons/cronDrafts';
import { normalizeCronJob, type CronJob, type CronRun, type CronSave, type CronsState } from '../hooks/useCrons';
import { resetServerZone } from '../hooks/useServerZone';
import { PanelContext, type PanelRequest, type PanelValue } from '../panel/panelContext';
import { openPageOf, resetPages } from '../panel/panelPages';
import { CronsTab } from './CronsTab';

const refreshSessions = vi.fn(async () => {});
let session: { defaultSessionKey: string | null; currentSession: string };

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: ['atlas', 'forge', 'scout'].map((id) => ({ key: `agent:${id}:main`, identityName: id.charAt(0).toUpperCase() + id.slice(1) })),
    agentName: 'Atlas', refreshSessions, ...session,
  }),
}));

const NOW = new Date(2026, 10, 23, 10, 26, 20);
const at = (time: string) => new Date(`2026-11-${time}`).getTime();
const tell = vi.fn();

const cron = (name: string, more: Raw = {}, state: Raw = {}): CronJob => normalizeCronJob({
  id: name, name, enabled: true, agentId: 'atlas', sessionKey: 'agent:atlas:main', configRevision: 'r1', sessionTarget: 'isolated',
  schedule: { kind: 'every', everyMs: 1_800_000 }, payload: { kind: 'agentTurn', message: 'Sort the new mail.', timeoutSeconds: 30 }, delivery: { mode: 'none' }, state, ...more,
});
const triage = cron('Inbox triage', {}, {
  nextRunAtMs: at('23T10:45'), lastRunAtMs: at('23T10:15'), lastStatus: 'error', lastError: 'The mail server did not answer. No mail was changed.',
});
const brief = cron('Morning brief', { schedule: { kind: 'cron', expr: '0 8 * * 1-5' } }, { nextRunAtMs: at('24T08:00'), lastRunAtMs: at('23T08:00'), lastStatus: 'ok' });
const audit = cron('Dependency audit', { enabled: false, agentId: 'forge', sessionKey: 'agent:forge:main', schedule: { kind: 'cron', expr: '0 6 * * 0' } });
const run = (time: string, more: Partial<CronRun> = {}): CronRun => ({ at: at(time) + 9000, runAtMs: at(time), timestamp: '', status: 'ok', durationMs: 9000, deliveryStatus: 'not-requested', summary: 'No new mail', ...more });

type Crons = { [Key in keyof CronsState]: CronsState[Key] };
function cronsWith(jobs: CronJob[], more: Partial<Crons> = {}): CronsState {
  return {
    jobs, isLoading: false, error: null, loaded: true, loadError: null, activeCount: jobs.length, started: {}, unavailable: false,
    fetchJobs: vi.fn(async () => {}), toggleJob: vi.fn(async () => true), runJob: vi.fn(async () => true), fetchRuns: vi.fn(async () => []),
    addJob: vi.fn(async () => ({ ok: true as const })), updateJob: vi.fn(async () => ({ ok: true as const })), deleteJob: vi.fn(async () => true), ...more,
  };
}

interface Around { wide?: boolean; since?: number | null; request?: PanelRequest | null }
const panel = ({ wide = false, since = null, request = null }: Around): PanelValue => ({
  tab: 'crons', active: true, wide, compact: false, lost: { since, trying: false, tryNow: () => {} }, tell, request,
});
const draw = (crons: CronsState, around: Around = {}, props: Partial<Parameters<typeof CronsTab>[0]> = {}) => (
  <PanelContext.Provider value={panel(around)}><CronsTab crons={crons} {...props} /></PanelContext.Provider>
);

const rows = () => screen.getAllByRole('article').map((row) => row.getAttribute('aria-label'));
const rowOf = (name: string) => screen.getByRole('article', { name });
const search = () => screen.getByRole('searchbox', { name: 'Search crons' });
const openRow = (name: string) => fireEvent.click(within(rowOf(name)).getByRole('button', { name }), { detail: 1 });
const typeIn = (label: string, text: string) => fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value: text } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const choose = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));
async function pick(setting: RegExp, option: string) {
  await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: setting }));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: option }));
}
/** The page in front of the list, which stays mounted behind it. */
const page = () => within(document.querySelector<HTMLElement>('.panel-view')!);
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });

let models: unknown[];
let channels: string[];
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  session = { defaultSessionKey: 'agent:atlas:main', currentSession: 'agent:atlas:main' };
  models = [{ id: 'anthropic/claude-haiku-5-5', label: 'haiku', name: 'Claude Haiku 5.5', provider: 'anthropic', runtime: { id: 'claude-cli', label: 'Claude Code' } }];
  channels = ['telegram', 'slack'];
  tell.mockClear();
  refreshSessions.mockClear();
  sessionStorage.clear();
  resetPages();
  resetDrafts();
  resetServerZone();
  // What a menu needs that jsdom does not have
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const body = url === '/api/gateway/models' ? { models } : url === '/api/channels' ? { channels }
      : url === '/api/server-info' ? { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : { ok: true, result: { entries: [], partial: false, hasMore: false } };
    return { ok: true, status: 200, json: async () => body };
  }));
});
afterEach(() => {
  cleanup();
  forgetGatewayRouteAnswers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the day', () => {
  it('lists the crons by their next run, those that are off last, with none opened', async () => {
    render(draw(cronsWith([audit, brief, triage])));
    await settle();
    expect(rows()).toEqual(['Inbox triage', 'Morning brief', 'Dependency audit']);
    expect(screen.getByRole('heading', { name: 'Inbox triage runs next' })).toBeVisible();
    expect(screen.getByText('At 10:45, in 19 minutes.')).toBeVisible();
    expect(within(rowOf('Morning brief')).getByText('Tue 08:00')).toBeVisible();
    expect(within(rowOf('Dependency audit')).getByRole('switch')).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'All crons' })).toBeNull();
  });

  it('turns a failed cron red with its reason, and clears all of it after one good run', async () => {
    const { rerender } = render(draw(cronsWith([triage])));
    await settle();
    const row = rowOf('Inbox triage');
    expect(row).toHaveTextContent('Failed at 10:15. The mail server did not answer.');
    expect(within(row).getByRole('img', { name: 'Failed at 10:15. It tries again at 10:45, in 19 minutes.' })).toBeVisible();
    expect(within(row).getByRole('button', { name: 'Run Inbox triage now' })).toHaveAttribute('data-state', 'error');
    rerender(draw(cronsWith([cron('Inbox triage', {}, { nextRunAtMs: at('23T10:45'), lastRunAtMs: at('23T10:20'), lastStatus: 'ok' })])));
    expect(within(row).getByRole('button', { name: 'Run Inbox triage now' })).toHaveAttribute('data-state', 'off');
    expect(row).not.toHaveTextContent('Failed');
    expect(within(row).queryByRole('button', { name: 'Run now' })).toBeNull();
  });

  it('does not call a cron failed whose check went well since', async () => {
    const state = { lastStatus: 'error', lastError: 'check timed out', lastRunAtMs: at('23T07:00') };
    render(draw(cronsWith([
      cron('Well again', {}, { ...state, consecutiveErrors: 0, lastTriggerEvalAtMs: at('23T09:00') }),
      cron('Still failing', {}, { ...state, consecutiveErrors: 2, lastTriggerEvalAtMs: at('23T06:00') }),
    ])));
    await settle();
    expect(rowOf('Well again')).not.toHaveTextContent('Failed');
    expect(rowOf('Still failing')).toHaveTextContent('Failed at 07:00. check timed out.');
    expect(within(rowOf('Still failing')).getByRole('button', { name: 'Run now' })).toHaveTextContent(/^Run$/);
  });

  it('goes seven days back and seven ahead, and back to today on a press of the day', async () => {
    render(draw(cronsWith([triage])));
    const before = screen.getByRole('button', { name: 'The day before' });
    fireEvent.click(before);
    expect(screen.getByRole('button', { name: 'Showing Sunday 22 November' })).toHaveTextContent('Yesterday');
    for (let i = 0; i < 6; i += 1) fireEvent.click(before);
    expect(screen.getByRole('button', { name: 'Showing Monday 16 November' })).toHaveTextContent('Mon 16 Nov');
    expect(before).toBeDisabled();
    press('Showing Monday 16 November');
    expect(screen.getByRole('button', { name: 'Showing Monday 23 November' })).toHaveTextContent('Today');
    for (let i = 0; i < 7; i += 1) press('The day after');
    expect(screen.getByRole('button', { name: 'The day after' })).toBeDisabled();
    await settle();
  });

  it('asks for the runs from the start of the day it shows', async () => {
    render(draw(cronsWith([brief])));
    await settle();
    press('The day before');
    await settle();
    const since = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/runs')).map(([, init]) => (init?.headers as Record<string, string>)['X-Nerve-Run-Since']);
    expect(since).toEqual([String(at('23T00:00')), String(at('22T00:00'))]);
  });

  it('says when a history could not be read, and never that there were no runs', async () => {
    vi.mocked(fetch).mockImplementation(async (url) => (String(url).includes('/runs') ? { ok: false, status: 502, json: async () => ({ ok: false, error: 'down' }) } : { ok: true, status: 200, json: async () => ({}) }) as Response);
    render(draw(cronsWith([brief])));
    await waitFor(() => expect(rowOf('Morning brief')).toHaveTextContent('Run history could not be read.'));
    expect(document.body).not.toHaveTextContent(/no runs/i);
  });

  it('searches names, schedules and agents, and drops the headline meanwhile', async () => {
    render(draw(cronsWith([triage, brief, audit])));
    for (const [text, found] of [['weekdays', ['Morning brief']], ['FORGE', ['Dependency audit']], ['every 30', ['Inbox triage']]] as const) {
      fireEvent.change(search(), { target: { value: text } });
      expect(rows()).toEqual(found);
    }
    expect(screen.queryByText('Inbox triage runs next')).toBeNull();
    fireEvent.change(search(), { target: { value: 'nothing like it' } });
    expect(screen.getByRole('heading', { name: 'No cron matches' })).toBeVisible();
    await settle();
  });

  it('shows the crons of one agent', async () => {
    render(draw(cronsWith([triage, audit])));
    const keys = within(screen.getByRole('group', { name: 'Whose crons to show' }));
    // Scout has no cron, so it has no key
    expect(keys.getAllByRole('button').map((key) => key.getAttribute('aria-label'))).toEqual(['All agents', 'Atlas', 'Forge']);
    fireEvent.click(keys.getByRole('button', { name: 'Forge' }));
    expect(rows()).toEqual(['Dependency audit']);
    await settle();
  });

  it('keeps the rows in place under the pointer', async () => {
    const { rerender } = render(draw(cronsWith([triage, brief])));
    fireEvent.pointerEnter(rowOf('Inbox triage').parentElement!);
    const later = cron('Inbox triage', {}, { nextRunAtMs: at('25T10:45') });
    rerender(draw(cronsWith([later, brief])));
    expect(rows()).toEqual(['Inbox triage', 'Morning brief']);
    fireEvent.pointerLeave(rowOf('Inbox triage').parentElement!);
    expect(rows()).toEqual(['Morning brief', 'Inbox triage']);
    await settle();
  });

  it('turns a cron off at once, and says why the gateway would not', async () => {
    const toggleJob = vi.fn(async (_id: string, _on: boolean, refused?: (reason: string) => void) => { refused?.('Not allowed'); return false; });
    render(draw(cronsWith([triage], { toggleJob })));
    fireEvent.click(within(rowOf('Inbox triage')).getByRole('switch', { name: 'Inbox triage' }));
    expect(toggleJob).toHaveBeenCalledWith('Inbox triage', false, expect.any(Function));
    await waitFor(() => expect(tell).toHaveBeenCalledWith({ text: 'Not allowed' }));
    expect(openPageOf('crons')).toBeNull();
  });
});

describe('two clocks', () => {
  it('names the clock of a schedule that is not the reader’s, and says both on its page', async () => {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    resetServerZone();
    const server = here === 'Asia/Tokyo' ? 'America/New_York' : 'Asia/Tokyo';
    vi.mocked(fetch).mockImplementation(async (url) => ({ ok: true, status: 200, json: async () => (url === '/api/server-info' ? { timezone: server } : { ok: true, result: { entries: [], partial: false, hasMore: false } }) }) as Response);
    render(draw(cronsWith([brief, triage])));
    await settle();
    expect(rowOf('Morning brief')).toHaveTextContent('Weekdays at 08:00, server time');
    // An interval is the same on every clock
    expect(rowOf('Inbox triage')).not.toHaveTextContent('server time');
    openRow('Morning brief');
    expect(page().getByText(/^Weekdays at 08:00, server time\. Here that is \d\d:\d\d(?: the (?:day before|next day))?\.$/)).toBeVisible();
    press('Edit');
    await settle();
    expect(page().getByText(/Here that is \d\d:\d\d/)).toBeVisible();
  });
});

describe('Run now', () => {
  it('runs from the key, once at a time, and brings the chats up to date', async () => {
    let finish!: (ok: boolean) => void;
    const runJob = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const crons = cronsWith([triage, brief], { runJob });
    render(draw(crons));
    const key = () => within(rowOf('Morning brief')).getByRole('button', { name: 'Run Morning brief now' });
    fireEvent.click(key());
    // A search takes the row away and brings it back while the request is still on its way
    fireEvent.change(search(), { target: { value: 'Inbox' } });
    fireEvent.change(search(), { target: { value: '' } });
    expect(key()).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(key());
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(tell).toHaveBeenCalledWith({ text: 'This job is already running.' });
    await act(async () => finish(true));
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(crons.fetchJobs).toHaveBeenCalled();
    expect(key()).not.toHaveAttribute('aria-busy');
  });

  it('changes nothing for a cron that runs already, also when only the gateway knows', async () => {
    const live = cron('Brief', {}, { runningAtMs: at('23T10:25') });
    const runJob = vi.fn(async (_id: string, refused?: (reason: string) => void) => { refused?.('This job is already running.'); return false; });
    render(draw(cronsWith([live, cron('Digest')], { runJob })));
    press('Brief is running');
    expect(runJob).not.toHaveBeenCalled();
    press('Run Digest now');
    await waitFor(() => expect(tell).toHaveBeenCalledTimes(2));
    expect(tell.mock.calls).toEqual([[{ text: 'This job is already running.' }], [{ text: 'This job is already running.' }]]);
    expect(refreshSessions).not.toHaveBeenCalled();
  });

  it('lists every running cron by its full name, without including idle jobs', async () => {
    const names = ['Market watch', 'Weekly goals, reviews and planning', 'Repair reconciliation', 'Inbox sweep'];
    const running = names.map((name) => cron(name, {}, { runningAtMs: at('23T10:25') }));
    render(draw(cronsWith([brief, ...running])));
    expect(screen.getByRole('heading', { name: '4 running' })).toBeVisible();
    const list = screen.getByRole('list', { name: 'Running crons' });
    expect(within(list).getAllByRole('listitem').map((row) => row.textContent)).toEqual(names);
    await settle();
  });

  it('shows a run that began elsewhere, and says started by you only for one of this window', async () => {
    const live = cron('Brief', {}, { runningAtMs: at('23T10:26') });
    const { rerender } = render(draw(cronsWith([live])));
    expect(screen.getByRole('heading', { name: '1 running' })).toBeVisible();
    expect(within(screen.getByRole('list', { name: 'Running crons' })).getByRole('listitem')).toHaveTextContent('Brief');
    expect(screen.getByText('It started at 10:26.')).toBeVisible();
    rerender(draw(cronsWith([live], { started: { Brief: { at: at('23T10:26') } } })));
    expect(screen.getByText('You started it at 10:26.')).toBeVisible();
    await settle();
  });
});

describe('one cron', () => {
  const history = [
    run('23T10:15', { status: 'error', error: 'The mail server did not answer. No mail was changed.', durationMs: 30_000, sessionKey: 'agent:atlas:cron:x:run:1' }),
    ...Array.from({ length: 11 }, (_, i) => run(`22T${String(20 - i).padStart(2, '0')}:00`, { runId: `r${i}`, summary: `Mail ${i}` })),
  ];

  it('says what it does, when, and where the result goes', async () => {
    render(draw(cronsWith([triage], { fetchRuns: vi.fn(async () => history) })));
    openRow('Inbox triage');
    await settle();
    for (const text of ['Sort the new mail.', 'Every 30 minutes', 'Next at 10:45, 11:15 and 11:45.', 'The result stays in Nerve', 'Usually 9s']) expect(page().getByText(text)).toBeVisible();
    expect(screen.getByText('Atlas runs it on its own. It stops after 30 seconds.')).toBeVisible();
    expect(page().getByText('Failed at 10:15.')).toBeVisible();
  });

  it('opens the newest run when it failed, names who says what, and leads to its chat', async () => {
    const onOpenSession = vi.fn();
    render(draw(cronsWith([triage], { fetchRuns: vi.fn(async () => history) }), {}, { onOpenSession }));
    openRow('Inbox triage');
    await settle();
    expect(within(screen.getByRole('list', { name: 'What happened' })).getAllByRole('listitem').map((step) => step.textContent)).toEqual([
      'Started10:15', 'Failed: Stopped after 30 seconds, its time limit30s', 'No result, so nothing was sent',
    ]);
    press('Open this run in the chat');
    expect(onOpenSession).toHaveBeenCalledWith('agent:atlas:cron:x:run:1');
  });

  it('shows eight runs, then the rest, one of them open at a time, and opens one from its bar', async () => {
    render(draw(cronsWith([triage], { fetchRuns: vi.fn(async () => history) })));
    openRow('Inbox triage');
    await settle();
    const shown = () => screen.getAllByRole('button', { expanded: false }).filter((row) => row.classList.contains('cron-run-row')).length + screen.getAllByRole('button', { expanded: true }).length;
    expect(shown()).toBe(8);
    // The bar of a run that is not in the list yet
    press(/^Sun 10:00, 9s/);
    expect(screen.getByRole('button', { expanded: true })).toHaveTextContent('Mail 10');
    expect(shown()).toBe(12);
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    expect(screen.queryByRole('button', { expanded: true })).toBeNull();
  });

  it('adds twenty with the link, and says at the end what the history lacks', async () => {
    const fetchRuns = vi.fn(async (_id: string, note?: (words: string) => void) => { note?.('Partial run history.'); return history; });
    render(draw(cronsWith([triage], { fetchRuns })));
    openRow('Inbox triage');
    await settle();
    expect(screen.queryByText('Partial run history.')).toBeNull();
    press('Show 4 earlier runs');
    expect(screen.getByText('Partial run history.')).toBeVisible();
  });

  it('keeps the runs it has when a later read fails', async () => {
    let fails = false;
    const fetchRuns = vi.fn(async (_id: string, note?: (words: string) => void) => { note?.(fails ? 'Run history could not be read.' : ''); return fails ? [] : [run('23T08:00', { summary: 'Three things' })]; });
    const { rerender } = render(draw(cronsWith([brief], { fetchRuns })));
    openRow('Morning brief');
    await settle();
    fails = true;
    rerender(draw(cronsWith([{ ...brief, lastRun: new Date(at('23T10:00')).toISOString() }], { fetchRuns })));
    await settle();
    expect(page().getByRole('button', { name: /08:00.*Three things/ })).toBeVisible();
    expect(page().getByText('Run history could not be read.')).toBeVisible();
  });

  it('names the model a cron pins, and opens it in Models', async () => {
    learnModels([{ id: 'anthropic/claude-haiku-5-5', label: 'haiku', name: 'Claude Haiku 5.5', levels: ['low', 'high'] }]);
    const onOpenModels = vi.fn();
    const pinned = cron('Price watcher', { payload: { kind: 'agentTurn', message: 'Look.', model: 'anthropic/claude-haiku-5-5@anthropic:default', thinking: 'low' } });
    render(draw(cronsWith([pinned]), {}, { onOpenModels }));
    openRow('Price watcher');
    press('Haiku 5.5, thinking low');
    expect(onOpenModels).toHaveBeenCalledWith('Price watcher');
    await settle();
  });

  it.each<[Raw, string[]]>([
    [{ payload: { kind: 'command', argv: ['node', 'check.mjs'] } }, ['node check.mjs', 'A command, without an agent.']],
    [{ payload: { kind: 'systemEvent', text: 'Standup.' }, sessionTarget: 'main' }, ['Says', 'Standup.', "Nerve posts it in Atlas's main chat."]],
    [{ sessionTarget: 'session:diary' }, ['Atlas runs it in a conversation of its own, which remembers earlier runs. It stops after 30 seconds.']],
    [{ schedule: { kind: 'on-exit', command: 'make' } }, ['When a command has ended']],
    [{ delivery: { mode: 'announce', channel: 'slack', to: '#daily' } }, ['The result goes to #daily on Slack']],
  ])('shows %j', async (more, texts) => {
    render(draw(cronsWith([cron('Odd', more)])));
    openRow('Odd');
    await settle();
    for (const text of texts) expect(page().getByText(text)).toBeVisible();
  });

  it('asks before it deletes, and Escape keeps it', async () => {
    const crons = cronsWith([triage]);
    render(draw(crons));
    openRow('Inbox triage');
    press('Delete this cron');
    expect(screen.getByText('Delete this cron?')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep it' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Delete this cron' })).toHaveFocus();
    press('Delete this cron');
    press('Delete');
    await waitFor(() => expect(tell).toHaveBeenCalledWith({ text: 'Inbox triage deleted.' }));
    expect(crons.deleteJob).toHaveBeenCalledWith('Inbox triage', expect.any(Function));
    expect(openPageOf('crons')).toBeNull();
  });

  it('puts the focus on a row that is left after a cron was deleted, and on the page after a save', async () => {
    const crons = cronsWith([triage, brief]);
    const { rerender } = render(draw(crons));
    // The hook takes the cron off its list before it answers
    vi.mocked(crons.deleteJob).mockImplementation(async () => { rerender(draw({ ...crons, jobs: [triage] })); return true; });
    openRow('Morning brief');
    press('Edit');
    await settle();
    screen.getByRole('button', { name: 'Save' }).focus();
    press('Save');
    await settle();
    expect(screen.getByRole('button', { name: 'All crons' })).toHaveFocus();
    press('Delete this cron');
    press('Delete');
    await settle();
    expect(within(rowOf('Inbox triage')).getByRole('button', { name: 'Inbox triage' }).closest('.panel-list')).toContainElement(document.activeElement as HTMLElement);
  });

  it('goes back with Escape before the panel hears of it', async () => {
    const outside = vi.fn();
    const listen = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) outside(); };
    document.addEventListener('keydown', listen);
    try {
      render(draw(cronsWith([triage])));
      openRow('Inbox triage');
      fireEvent.keyDown(screen.getByRole('button', { name: 'Edit' }), { key: 'Escape' });
      expect(openPageOf('crons')).toBeNull();
      expect(outside).not.toHaveBeenCalled();
      await settle();
    } finally {
      document.removeEventListener('keydown', listen);
    }
  });
});

describe('a jump from the Desk', () => {
  it('opens the page of its cron, also after a search, and once per request', async () => {
    const crons = cronsWith([triage, audit]);
    const { rerender } = render(draw(crons));
    fireEvent.change(search(), { target: { value: 'Inbox' } });
    rerender(draw(crons, { request: { nonce: 1, cronId: 'Dependency audit' } }));
    expect(screen.getByRole('heading', { name: 'Dependency audit', level: 2 })).toBeVisible();
    press('All crons');
    expect(search()).toHaveValue('');
    rerender(draw(crons, { request: { nonce: 1, cronId: 'Dependency audit' } }));
    expect(openPageOf('crons')).toBeNull();
    rerender(draw(crons, { request: { nonce: 2, cronId: 'Dependency audit' } }));
    expect(openPageOf('crons')).toBe('Dependency audit');
    await settle();
  });

  it('leads to the list when it names no cron, from whatever page was open', async () => {
    const crons = cronsWith([triage, audit]);
    const { rerender } = render(draw(crons, { request: { nonce: 1, cronId: 'new' } }));
    expect(openPageOf('crons')).toBe('new');
    rerender(draw(crons, { request: { nonce: 2 } }));
    expect(openPageOf('crons')).toBeNull();
    await settle();
  });

  it('looks once more for a cron the list does not have, then closes its page', async () => {
    const crons = cronsWith([triage]);
    render(draw(crons, { request: { nonce: 1, cronId: 'gone' } }));
    expect(openPageOf('crons')).toBe('gone');
    await settle();
    expect(crons.fetchJobs).toHaveBeenCalledTimes(1);
    expect(openPageOf('crons')).toBeNull();
  });
});

describe('a new cron', () => {
  const openForm = async (crons: CronsState) => {
    const view = render(draw(crons));
    press('New cron');
    await settle();
    return view;
  };
  const sent = (crons: CronsState) => vi.mocked(crons.addJob).mock.calls[0]?.[0];

  it('goes to the default chat, on, with the first words of its task as its name', async () => {
    const made = cron('made', { name: 'Check my inbox' }, { nextRunAtMs: at('24T08:00') });
    const crons = cronsWith([triage, made], { addJob: vi.fn(async () => ({ ok: true as const, job: made })) });
    await openForm(crons);
    typeIn('What Atlas should do', 'check my inbox. Then stop.');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAttribute('placeholder', 'Check my inbox');
    press('Create cron');
    await settle();
    expect(sent(crons)).toEqual({
      name: 'Check my inbox', enabled: true, sessionKey: 'agent:atlas:main', sessionTarget: 'isolated',
      schedule: { kind: 'cron', expr: '0 8 * * 1-5' }, payload: { kind: 'agentTurn', message: 'check my inbox. Then stop.' }, delivery: { mode: 'none' },
    });
    expect(openPageOf('crons')).toBe('made');
    expect(tell).toHaveBeenCalledWith({ text: 'Created. First run on Tuesday 24 November at 08:00.' });
  });

  it.each<[string | null, string | undefined]>([['agent:ops:desk', 'agent:ops:desk'], [null, undefined]])('leaves the agent to the gateway with the default chat %s', async (defaultSessionKey, sessionKey) => {
    session.defaultSessionKey = defaultSessionKey;
    const crons = cronsWith([triage]);
    await openForm(crons);
    fireEvent.change(screen.getByRole('textbox', { name: /should do$/ }), { target: { value: 'Check' } });
    press('Create cron');
    await settle();
    expect(sent(crons)?.sessionKey).toBe(sessionKey);
    expect(sent(crons)).not.toHaveProperty('agentId');
  });

  it('gives the task to the agent that was picked', async () => {
    const crons = cronsWith([triage]);
    await openForm(crons);
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Atlas' }), { key: 'ArrowRight' });
    choose('Scout');
    expect(screen.getByText('Scout gets this task:')).toBeVisible();
    typeIn('What Scout should do', 'Look.');
    press('Create cron');
    await settle();
    expect(sent(crons)?.sessionKey).toBe('agent:scout:main');
  });

  it('names the first problem beside the button, and puts the cursor into a missing task', async () => {
    const crons = cronsWith([triage]);
    await openForm(crons);
    choose('Send it to a channel');
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    press('Create cron');
    expect(screen.getByRole('alert')).toHaveTextContent('Write what Atlas should do.');
    const task = screen.getByRole('textbox', { name: 'What Atlas should do' });
    expect(task).toHaveFocus();
    expect(task).toBeInvalid();
    fireEvent.change(task, { target: { value: 'Look.' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Say who gets the result.');
    typeIn('Who gets it', '#daily');
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    expect(crons.addJob).not.toHaveBeenCalled();
  });

  it('leaves the sending to OpenClaw', async () => {
    const crons = cronsWith([triage]);
    await openForm(crons);
    typeIn('What Atlas should do', 'Summarize my inbox');
    choose('Send it to a channel');
    typeIn('Who gets it', '@kim');
    press('Create cron');
    await settle();
    expect(sent(crons)).toMatchObject({ payload: { message: 'Summarize my inbox' }, delivery: { mode: 'announce', channel: 'telegram', to: '@kim' } });
  });

  it('says when there is no channel to send to', async () => {
    channels = [];
    const crons = cronsWith([triage]);
    await openForm(crons);
    typeIn('What Atlas should do', 'Look.');
    choose('Send it to a channel');
    expect(screen.getByText(/^No messaging channels are set up yet/)).toBeVisible();
    press('Create cron');
    expect(screen.getByRole('alert')).toHaveTextContent('Pick a channel, or keep the result in Nerve.');
    expect(crons.addJob).not.toHaveBeenCalled();
  });

  it('posts a reminder once, without a place for its result or a model', async () => {
    const crons = cronsWith([triage]);
    await openForm(crons);
    choose('A reminder');
    expect(screen.queryByRole('heading', { name: 'Then' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'With' })).toBeNull();
    typeIn('What the reminder says', 'The domain runs out on Friday.');
    choose('Once');
    press('Wednesday 2 December');
    typeIn('Time', '10');
    fireEvent.blur(screen.getByRole('textbox', { name: 'Time' }));
    expect(screen.getByRole('textbox', { name: 'Time' })).toHaveValue('10:00');
    expect(screen.getByText('Runs on Wednesday 2 December at 10:00.')).toBeVisible();
    // The date is the reader's own, so there is no zone to pick
    expect(screen.queryByRole('button', { name: /^Time zone/ })).toBeNull();
    press('Create cron');
    await settle();
    expect(sent(crons)).toMatchObject({
      sessionTarget: 'main', payload: { kind: 'systemEvent', text: 'The domain runs out on Friday.' }, schedule: { kind: 'at', at: new Date(2026, 11, 2, 10).toISOString() },
    });
    expect(sent(crons)).not.toHaveProperty('delivery');
  });

  it('shows the parts of an expression, and which one is wrong', async () => {
    const crons = cronsWith([triage]);
    await openForm(crons);
    choose('Expression');
    const field = screen.getByRole('textbox', { name: 'Cron expression' });
    expect(field).toHaveValue('0 8 * * 1-5');
    expect(screen.getByText('Weekdays at 08:00')).toBeVisible();
    fireEvent.change(field, { target: { value: '0 25 * * *' } });
    expect(screen.getByText('“25” does not work as the hour. Use 0 to 23.')).toBeVisible();
    expect(field).toBeInvalid();
    fireEvent.change(field, { target: { value: '0 9 * *' } });
    expect(screen.getByText('It needs five parts. The weekday is missing.')).toBeVisible();
  });

  it('moves a time by a quarter of an hour and a number by one with the arrows', async () => {
    await openForm(cronsWith([triage]));
    const time = screen.getByRole('textbox', { name: 'Time' });
    fireEvent.keyDown(time, { key: 'ArrowUp' });
    expect(time).toHaveValue('08:15');
    choose('Interval');
    const count = screen.getByRole('textbox', { name: 'How many' });
    fireEvent.keyDown(count, { key: 'ArrowDown' });
    expect(count).toHaveValue('29');
    expect(screen.getByText(/^First run at 10:55, in 29 minutes\. Then 11:24 and 11:53\.$/)).toBeVisible();
    press('2 h');
    expect(screen.getByRole('button', { name: 'Unit: hours' })).toBeVisible();
  });

  it('keeps every word the gateway refuses, with its reason, and what was typed over a look elsewhere', async () => {
    const crons = cronsWith([triage], { addJob: vi.fn(async (): Promise<CronSave> => ({ ok: false, error: 'invalid cron.add params: bad time zone' })) });
    const { unmount } = await openForm(crons);
    typeIn('What Atlas should do', 'Look.');
    press('Create cron');
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('invalid cron.add params: bad time zone');
    // The panel of a phone goes away when it closes
    unmount();
    resetPages();
    render(draw(crons));
    expect(screen.getByRole('textbox', { name: 'What Atlas should do' })).toHaveValue('Look.');
    press('Cancel');
    press('New cron');
    expect(screen.getByRole('textbox', { name: 'What Atlas should do' })).toHaveValue('');
  });

  it('keeps a draft over Escape, and drops the answer to a form that was cancelled', async () => {
    let finish!: (result: CronSave) => void;
    const crons = cronsWith([triage], { addJob: vi.fn(() => new Promise<CronSave>((resolve) => { finish = resolve; })) });
    await openForm(crons);
    typeIn('What Atlas should do', 'A long thought');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'What Atlas should do' }), { key: 'Escape' });
    expect(openPageOf('crons')).toBeNull();
    press('New cron');
    expect(screen.getByRole('textbox', { name: 'What Atlas should do' })).toHaveValue('A long thought');
    press('Create cron');
    press('Create cron');
    expect(crons.addJob).toHaveBeenCalledTimes(1);
    press('Cancel');
    await act(async () => finish({ ok: true, job: cron('made') }));
    expect(openPageOf('crons')).toBeNull();
    expect(tell).not.toHaveBeenCalled();
  });

  it('starts from one of three when there is none yet', async () => {
    const crons = cronsWith([]);
    render(draw(crons));
    expect(screen.getByRole('heading', { name: 'Nothing runs by itself yet' })).toBeVisible();
    press(/^Inbox triage/);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Inbox triage');
    press('Create cron');
    await settle();
    expect(sent(crons)).toMatchObject({ name: 'Inbox triage', schedule: { kind: 'every', everyMs: 1_800_000 } });
  });

  it('picks a model by its full name and says it short, with its effort and a limit', async () => {
    models = [
      { id: 'anthropic/claude-haiku-5-5', label: 'haiku', name: 'Claude Haiku 5.5', provider: 'anthropic', runtime: { id: 'claude-cli', label: 'Claude Code' }, thinkingLevels: [{ id: 'low' }, { id: 'high' }] },
      { id: 'opencode-go/claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'opencode-go', runtime: { id: 'openclaw', label: 'OpenCode Go' } },
    ];
    const crons = cronsWith([triage]);
    await openForm(crons);
    typeIn('What Atlas should do', 'Look.');
    await pick(/^Model: Atlas's usual model/, 'OpenCode Go - Claude Haiku 5.5');
    await pick(/^Model: Claude Haiku 5.5/, 'Claude Code - Claude Haiku 5.5');
    await pick(/^Thinking: as usual/, 'high');
    // OpenClaw has a limit of its own, so the form does not promise all the time there is
    await pick(/^Time limit: as long as OpenClaw allows/, '5 minutes');
    await pick(/^Time limit: 5 minutes/, '30 minutes');
    press('Create cron');
    await settle();
    expect(sent(crons)?.payload).toEqual({ kind: 'agentTurn', message: 'Look.', model: 'anthropic/claude-haiku-5-5', thinking: 'high', timeoutSeconds: 1800 });
  });
});

it('says on its page at what time the gateway plans a run that the schedule does not name', () => {
  const nightly = (nextRunAtMs: number) => cron('Nightly', {
    schedule: { kind: 'cron', expr: '0 23 * * *', tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
    state: { nextRunAtMs, lastRunAtMs: at('22T23:00'), lastStatus: 'error', lastError: 'No answer.' },
  });
  render(draw(cronsWith([nightly(at('24T00:05'))])));
  openRow('Nightly');
  expect(page().getByText('Every day at 23:00')).toBeVisible();
  expect(page().getByText('Next tomorrow at 00:05.')).toBeVisible();
  cleanup();
  resetPages();
  sessionStorage.clear();
  render(draw(cronsWith([nightly(at('23T23:00'))])));
  openRow('Nightly');
  expect(page().getByText('Next today, tomorrow and Wed 25 Nov.')).toBeVisible();
});

describe('an edit', () => {
  const openEdit = async (job: CronJob, more: Partial<Crons> = {}) => {
    const crons = cronsWith([job], more);
    render(draw(crons));
    openRow(job.displayName ?? job.name ?? '');
    press('Edit');
    await settle();
    return crons;
  };
  const saved = (crons: CronsState) => vi.mocked(crons.updateJob).mock.calls.map((call) => call.slice(1));

  it.each<[string, () => void | Promise<void>, Raw]>([
    ['the name', () => typeIn('Name', 'Reviews'), { name: 'Reviews' }],
    ['the task', () => typeIn('What Atlas should do', 'Fix them'), { payload: { kind: 'agentTurn', message: 'Fix them' } }],
    ['the agent', () => choose('Forge'), { sessionKey: 'agent:forge:main' }],
    ['the interval', () => press('2 h'), { schedule: { kind: 'every', everyMs: 7_200_000 } }],
    ['the kind of schedule', () => { choose('Expression'); typeIn('Cron expression', '30 8 1 * *'); }, { schedule: { kind: 'cron', expr: '30 8 1 * *' } }],
    ['the kind of work', () => choose('A reminder'), { payload: { kind: 'systemEvent', text: 'Sort the new mail.' }, sessionTarget: 'main' }],
    ['the delivery', () => { choose('Send it to a channel'); typeIn('Who gets it', '@kim'); }, { delivery: { mode: 'announce', channel: 'telegram', to: '@kim' } }],
    ['the time limit', () => pick(/^Time limit/, 'as long as OpenClaw allows'), { payload: { kind: 'agentTurn', timeoutSeconds: null } }],
  ])('sends %s and nothing else', async (_, change, expected) => {
    const crons = await openEdit(cron('Triage', { enabled: false }));
    await change();
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[expected, 'r1']]);
    expect(openPageOf('crons')).toBe('Triage');
  });

  it('sends nothing when nothing was changed, or changed back', async () => {
    const crons = await openEdit(triage);
    typeIn('What Atlas should do', 'Something else');
    typeIn('What Atlas should do', 'Sort the new mail.');
    choose('Once');
    choose('Interval');
    press('Save');
    await settle();
    expect(crons.updateJob).not.toHaveBeenCalled();
    expect(openPageOf('crons')).toBe('Inbox triage');
  });

  it('shows and changes the name that people see, and keeps the old one when it is cleared', async () => {
    const crons = await openEdit(cron('job', { displayName: 'Daily digest' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Daily digest');
    typeIn('Name', '');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAttribute('placeholder', 'Daily digest');
    press('Save');
    await settle();
    expect(crons.updateJob).not.toHaveBeenCalled();
  });

  it('goes on top of what somebody else changed meanwhile', async () => {
    const answers: CronSave[] = [{ ok: false, error: 'changed', latest: cron('Triage', { configRevision: 'r2', enabled: false, payload: { kind: 'agentTurn', message: 'Theirs' } }) }, { ok: true }];
    const crons = await openEdit(cron('Triage'), { updateJob: vi.fn(async () => answers.shift()!) });
    typeIn('Name', 'Mine');
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[{ name: 'Mine' }, 'r1'], [{ name: 'Mine' }, 'r2']]);
    expect(openPageOf('crons')).toBe('Triage');
  });

  it('asks before it replaces the same part that somebody else changed', async () => {
    const answers: CronSave[] = [{ ok: false, error: 'changed', latest: cron('Triage', { configRevision: 'r2', name: 'Theirs', payload: { kind: 'agentTurn', message: 'Theirs', timeoutSeconds: 30 } }) }, { ok: true }];
    const crons = await openEdit(cron('Triage'), { updateJob: vi.fn(async () => answers.shift()!) });
    typeIn('What Atlas should do', 'Mine');
    press('Save');
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('The prompt was changed somewhere else while this was open. Save again to replace it with yours, or cancel to keep it.');
    expect(screen.getByRole('textbox', { name: 'What Atlas should do' })).toHaveValue('Mine');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Theirs');
    press('Save');
    await settle();
    expect(saved(crons).at(-1)).toEqual([{ payload: { kind: 'agentTurn', message: 'Mine' } }, 'r2']);
  });

  it('says so when somebody took away the part that was changed, and gives up on a cron that keeps changing', async () => {
    const gone = await openEdit(cron('Triage'), { updateJob: vi.fn(async (): Promise<CronSave> => ({ ok: false, error: 'changed', latest: cron('Triage', { payload: { kind: 'command', argv: ['make'] } }) })) });
    typeIn('What Atlas should do', 'Mine');
    press('Save');
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(/without the prompt you changed, so that change is not saved/);
    expect(gone.updateJob).toHaveBeenCalledTimes(1);
    cleanup();
    resetDrafts();
    resetPages();
    sessionStorage.clear();
    let revision = 1;
    const busy = await openEdit(cron('Triage'), { updateJob: vi.fn(async (): Promise<CronSave> => { revision += 1; return { ok: false, error: 'changed', latest: cron('Triage', { configRevision: `r${revision}`, schedule: { kind: 'every', everyMs: revision * 60_000 } }) }; }) });
    typeIn('Name', 'Mine');
    press('Save');
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('This cron keeps changing. Try again in a moment.');
    expect(busy.updateJob).toHaveBeenCalledTimes(2);
  });

  it('explains why a pinned account does not serve the picked model', async () => {
    models = [{ id: 'openai/gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', runtime: { id: 'codex', label: 'Codex' } }];
    const crons = await openEdit(cron('Triage', { payload: { kind: 'agentTurn', message: 'Look.', model: 'anthropic/claude-opus-5-5@anthropic:default' } }));
    // The cron's own model stays listed, without its account, although the catalog lacks it
    await pick(/^Model: /, 'Codex - GPT-6 Luna');
    press('Save');
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(/pinned to the account "anthropic:default", which serves only anthropic models/);
    expect(crons.updateJob).not.toHaveBeenCalled();
  });

  it('keeps the send line of an older cron with its words, and hands over to OpenClaw when the delivery changes', async () => {
    const older = cron('Digest', { payload: { kind: 'agentTurn', message: `Sum up.${SEND_LINE}` } });
    const crons = await openEdit(older);
    expect(screen.getByRole('textbox', { name: 'What Atlas should do' })).toHaveValue('Sum up.');
    expect(screen.getByRole('textbox', { name: 'Who gets it' })).toHaveValue('@sam');
    typeIn('What Atlas should do', 'Sum up twice.');
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[{ payload: { kind: 'agentTurn', message: `Sum up twice.${SEND_LINE}` } }, 'r1']]);
    press('Edit');
    choose('Keep it in Nerve');
    press('Save');
    await settle();
    expect(saved(crons).at(-1)).toEqual([{ delivery: { mode: 'none' }, payload: { kind: 'agentTurn', message: 'Sum up.' } }, 'r1']);
  });

  it.each<[string, RegExp[], string[]]>([
    ['a command', [/^A command, without an agent$/, /^node check\.mjs$/], ['What Atlas should do']],
    ['a run in its own conversation', [/remembers earlier runs\. That stays as it is\.$/], []],
    ['a run in the context of a chat', [/^It runs with the context of the agent's main chat\. That stays as it is\.$/], []],
    ['a job with a webhook', [/^The result goes to a web address\.$/, /cannot change the address/], ['Who gets it']],
    ['a job that waits for a command to end', [/^When a command has ended$/, /^Nerve cannot change that/], ['Time']],
  ])('says what it has no field for: %s', async (kind, texts, absent) => {
    const crons = await openEdit(normalizeCronJob({ ...rawJob(kind), agentId: 'atlas' }));
    for (const text of texts) expect(page().getByText(text)).toBeVisible();
    for (const label of absent) expect(screen.queryByRole('textbox', { name: label })).toBeNull();
    typeIn('Name', 'Other');
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[{ name: 'Other' }, 'r1']]);
  });

  it('says before a save what another agent does to a cron with the context of a chat', async () => {
    const crons = await openEdit(cron('Late check', { sessionTarget: 'current', sessionKey: 'agent:atlas:slack:7' }));
    expect(page().getByText('It runs with the context of the chat it was made in. That stays as it is.')).toBeVisible();
    choose('Forge');
    expect(page().getByText("Once you save, it runs with the context of Forge's main chat, and no longer with that of the chat it was made in.")).toBeVisible();
    choose('Atlas');
    expect(page().getByText('It runs with the context of the chat it was made in. That stays as it is.')).toBeVisible();
    choose('Forge');
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[{ sessionKey: 'agent:forge:main' }, 'r1']]);
  });

  it('does not give a cron that runs in a chat of one agent to another', async () => {
    const crons = await openEdit(cron('Follow up', { sessionTarget: 'session:agent:atlas:slack:7' }));
    choose('Forge');
    const why = "This cron runs in a chat of Atlas's, which Forge cannot use. Pick Atlas again, or make a new cron for Forge.";
    expect(page().getByText(why)).toBeVisible();
    press('Save');
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(why);
    expect(crons.updateJob).not.toHaveBeenCalled();
    choose('Atlas');
    expect(page().queryByText(why)).toBeNull();
    // As a reminder it goes into Forge's own main chat
    choose('Forge');
    choose('A reminder');
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[{ sessionKey: 'agent:forge:main', payload: { kind: 'systemEvent', text: 'Sort the new mail.' }, sessionTarget: 'main' }, 'r1']]);
  });

  it('promises a cron that is off no run, and follows its switch', async () => {
    const eleven = { schedule: { kind: 'cron', expr: '0 23 * * *', tz: 'UTC' } };
    const crons = await openEdit(cron('Evening', { ...eleven, enabled: false }));
    expect(page().getByText(/^Once it is on, it first runs /)).toBeVisible();
    expect(page().queryByText(/^First run/)).toBeNull();
    cleanup();
    render(draw({ ...crons, jobs: [cron('Evening', eleven)] }));
    expect(page().getByText(/^First run /)).toBeVisible();
  });

  it('leaves a date alone that it cannot read, until another one is picked', async () => {
    const crons = await openEdit(cron('Once', { schedule: { kind: 'at', at: 'next full moon' } }));
    expect(page().getByText(/^Nerve cannot read the date it has now/)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Time' })).toHaveValue('');
    typeIn('Name', 'Renamed');
    press('Save');
    await settle();
    expect(saved(crons)).toEqual([[{ name: 'Renamed' }, 'r1']]);

    press('Edit');
    typeIn('Time', '14:00');
    expect(page().getByText('Pick a day.')).toBeVisible();
    press('Save');
    await settle();
    expect(saved(crons)).toHaveLength(1);
    const day = page().getAllByRole('button', { name: /^\w+day \d+ \w+/ }).filter((button) => !button.hasAttribute('disabled')).at(-1)!;
    fireEvent.click(day);
    press('Save');
    await settle();
    expect(saved(crons).at(-1)).toEqual([{ schedule: { kind: 'at', at: expect.stringMatching(/^2026-/) as string } }, 'r1']);
  });

  it('counts in the unit of a cron that was set up elsewhere', async () => {
    await openEdit(cron('Fast', { schedule: { kind: 'every', everyMs: 45_000 } }));
    expect(screen.getByRole('textbox', { name: 'How many' })).toHaveValue('45');
    expect(screen.getByRole('button', { name: 'Unit: seconds' })).toBeVisible();
  });
});

describe('without a connection, and on a smaller gateway', () => {
  it('says on the day and in place of the runs that a gateway keeps no history', async () => {
    vi.mocked(fetch).mockImplementation(async (url) => new Response(
      JSON.stringify(String(url).includes('/runs') ? { ok: false, code: 'gateway_unsupported', error: 'No cron.runs' } : {}),
      { headers: { 'Content-Type': 'application/json' } },
    ));
    render(draw(cronsWith([brief, triage])));
    await waitFor(() => expect(screen.getByText('Run history is not available on this gateway.')).toBeVisible());
    // It is no failed read, so no row says so, and what is planned still shows
    expect(document.body).not.toHaveTextContent(/could not be read|Only some/);
    expect(rowOf('Inbox triage').querySelector('[data-mark="planned"]')).not.toBeNull();
    openRow('Morning brief');
    await settle();
    expect(page().getByText('Run history is not available on this gateway.')).toBeVisible();
    expect(page().queryByText('No runs yet.')).toBeNull();
    // What the list knows is still said
    expect(page().getByText('Ran at 08:00.')).toBeVisible();
  });


  it('stays readable, with the state in place of the headline', async () => {
    render(draw(cronsWith([triage]), { since: at('23T10:24') }));
    expect(screen.getByRole('heading', { name: 'Not connected since 10:24' })).toBeVisible();
    expect(within(rowOf('Inbox triage')).getByRole('switch')).toHaveAttribute('aria-disabled', 'true');
    openRow('Inbox triage');
    expect(screen.getByRole('heading', { name: 'Inbox triage', level: 2 })).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/runs'))).toBe(false);
    await settle();
  });

  it('says that the crons did not load, and that a gateway has none', async () => {
    const crons = cronsWith([], { loaded: false, loadError: 'timeout after 10000ms' });
    const { rerender } = render(draw(crons));
    expect(screen.getByRole('alert')).toHaveTextContent('The crons did not loadThe gateway took longer than 10 seconds to answer.');
    press('Try again');
    expect(crons.fetchJobs).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Nothing runs by itself yet')).toBeNull();
    rerender(draw(cronsWith([], { unavailable: true, loaded: false })));
    expect(screen.getByRole('heading', { name: 'Crons are not available here' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New cron' })).toBeNull();
    await settle();
  });
});

it('stands beside its list in a wide panel, at the cron that failed', async () => {
  render(draw(cronsWith([brief, triage]), { wide: true }));
  await settle();
  expect(screen.getByRole('heading', { name: 'Inbox triage', level: 2 })).toBeVisible();
  expect(rows()).toHaveLength(2);
});
