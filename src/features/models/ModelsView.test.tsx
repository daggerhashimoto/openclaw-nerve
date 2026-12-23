import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/types';

const context = vi.hoisted(() => ({
  sessions: [] as Session[],
  busyState: {} as Record<string, boolean>,
  refreshSessions: vi.fn(async () => {}),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ ...context, agentStatus: {}, agentName: 'Kim' }),
}));

import { forgetGatewayRouteAnswers } from '@/lib/gatewayMethods';
import { fleet, HAIKU, OPUS, SONNET } from './fixture';
import { ModelsView } from './ModelsView';
import type { ChangeResult, ModelSettingsView, SettingTarget } from './types';

interface Change { target: SettingTarget; from: unknown; to: unknown }

/** A server that holds `view`; `answer` decides what becomes of each saved change. */
function serve(view: ModelSettingsView | { status: number; body: unknown }, answer: (change: Change) => ChangeResult = () => ({ ok: true })) {
  const saves: Change[][] = [];
  const state = { view };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (init?.method === 'POST') {
      const { changes } = JSON.parse(String(init.body)) as { changes: Change[] };
      saves.push(changes);
      return json({ ok: true, results: changes.map(answer) });
    }
    return 'status' in state.view ? json(state.view.body, state.view.status) : json({ ok: true, ...state.view });
  }));
  return { saves, state };
}

const props = { onOpenChat: vi.fn(), onOpenCron: vi.fn(), onUnsaved: vi.fn() };
const show = async (extra: Partial<React.ComponentProps<typeof ModelsView>> = {}) => {
  const view = render(<ModelsView {...props} {...extra} />);
  await screen.findByRole('heading', { name: 'Agents' });
  await act(async () => {});
  return view;
};
const place = (name: RegExp | string) => screen.getByRole('button', { name });
const setter = () => within(screen.getByRole('region', { name: /, / }));

beforeEach(() => {
  localStorage.clear();
  forgetGatewayRouteAnswers();
  context.sessions = [];
  context.busyState = {};
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ModelsView', () => {
  it('shows every place, what it runs on and what it follows', async () => {
    serve(fleet());
    await show();
    expect(place('Kim, Main chat: Claude Opus 5.6, max')).toBeInTheDocument();
    expect(place('Raven, Default: Claude Opus 5.6, high, follows a default')).toBeInTheDocument();
    expect(place('Gizmo, Plain: DeepSeek V4.1 Flash, high, follows a default, last run failed')).toHaveTextContent('last run failed');
    expect(screen.getByText('No chat yet')).toBeInTheDocument();
    expect(screen.getByText('3 in use, 12 settings')).toBeInTheDocument();
    expect(place('Claude Opus 5.6, 5 settings. Select them all')).toBeInTheDocument();
    expect(screen.getByText('2 more run no agent and have no model.')).toBeInTheDocument();
  });

  it('writes nothing before Save, then saves what was picked and offers the way back', async () => {
    const { saves } = serve(fleet());
    await show();
    await userEvent.click(place('Kim, Main chat: Claude Opus 5.6, max'));
    await userEvent.click(setter().getByRole('radio', { name: /Claude Sonnet 5.6/ }));
    expect(setter().getByRole('status')).toHaveTextContent('Claude Sonnet 5.6 has no max, so effort is now xhigh.');
    expect(place('Kim, Main chat: Claude Sonnet 5.6, xhigh, not saved')).toBeInTheDocument();
    expect(props.onUnsaved).toHaveBeenLastCalledWith(1);
    expect(saves).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = { target: { kind: 'chat', agentId: 'main' }, from: { model: OPUS, effort: 'max' }, to: { model: SONNET, effort: 'xhigh' } };
    expect(saves).toEqual([[saved]]);
    await waitFor(() => expect(context.refreshSessions).toHaveBeenCalled());
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(saves[1]).toEqual([{ target: saved.target, from: expect.anything(), to: saved.from }]);
  });

  it('moves everything on a model at once and leaves what follows following', async () => {
    const { saves } = serve(fleet());
    await show();
    await userEvent.click(place('Claude Opus 5.6, 5 settings. Select them all'));
    await userEvent.click(setter().getByRole('radio', { name: /Claude Sonnet 5.6/ }));
    expect(screen.getByText('4 changes not saved')).toBeInTheDocument();
    expect(screen.getByText('1 more follows.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(screen.getAllByRole('button', { name: /^Drop the change to/ })).toHaveLength(4);
    await userEvent.click(screen.getByRole('button', { name: 'Drop the change to Kim, Pulse' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 3' }));
    expect(saves[0].map(({ target }) => target)).toEqual([{ kind: 'main', agentId: null }, { kind: 'main', agentId: 'main' }, { kind: 'chat', agentId: 'main' }]);
  });

  it('keeps a change that was refused, says why and saves the others', async () => {
    serve(fleet(), ({ target }) => (target.kind === 'cron' ? { ok: false, code: 'refused', error: 'It cannot run on that.' } : { ok: true }));
    await show();
    await userEvent.click(place('Kim, Pulse: Claude Opus 5.6, high'));
    await userEvent.keyboard('{Control>}');
    fireEvent.click(place('Kim, Default: Claude Opus 5.6, xhigh'), { ctrlKey: true });
    await userEvent.keyboard('{/Control}');
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 2' }));
    expect(await screen.findByText('Kim, Pulse: It cannot run on that.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(place(/^Kim, Pulse: Claude Opus 5.6, low, not saved$/)).toBeInTheDocument();
  });

  it('offers the way back for what was saved beside a change that was not', async () => {
    const { saves } = serve(fleet(), ({ target }) => (target.kind === 'cron' ? { ok: false, code: 'refused', error: 'It cannot run on that.' } : { ok: true, note: 'Saved with a note.' }));
    await show();
    await userEvent.click(place('Kim, Pulse: Claude Opus 5.6, high'));
    fireEvent.click(place('Kim, Default: Claude Opus 5.6, xhigh'), { ctrlKey: true });
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 2' }));
    expect(await screen.findByText('The other one is saved. Saved with a note.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(saves[1].map(({ target }) => target)).toEqual([{ kind: 'main', agentId: 'main' }]);
    expect(await screen.findByText(/^The other one is put back\./)).toBeInTheDocument();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByText('Kim, Pulse: It cannot run on that.')).toBeInTheDocument();
  });

  it('says so when a place changed under a draft', async () => {
    const { state } = serve(fleet());
    const keep = { current: null };
    const { unmount } = await show({ keep });
    await userEvent.click(place('Kim, Default: Claude Opus 5.6, xhigh'));
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    state.view = fleet((view) => { view.agents[0].main.model = HAIKU; });
    // Settings was closed and is opened again later: the change is still there
    unmount();
    vi.setSystemTime(Date.now() + 60_000);
    await show({ keep });
    expect(await screen.findByText('Kim, Default: Changed elsewhere to Claude Haiku 5.5, high. Your change is still waiting.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save anyway' })).toBeInTheDocument();
    vi.useRealTimers();
  });

  it('lets a place follow its default again', async () => {
    const { saves } = serve(fleet());
    await show();
    await userEvent.click(place('Kim, Main chat: Claude Opus 5.6, max'));
    await userEvent.click(setter().getByRole('button', { name: 'Follow Kim’s default' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(saves[0][0].to).toEqual({ model: null, effort: null });
  });

  it('works from the keyboard: arrows, Enter, Ctrl+Enter, Escape and /', async () => {
    const { saves } = serve(fleet());
    await show();
    place('Kim, Default: Claude Opus 5.6, xhigh').focus();
    await userEvent.keyboard('{ArrowRight}{ArrowDown}');
    expect(place(/^Gizmo, Main chat/)).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}{Enter}');
    expect(setter().getByRole('radio', { name: 'high' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{Control>}{Enter}{/Control}');
    expect(saves[0]).toEqual([{ target: { kind: 'main', agentId: 'gizmo' }, from: expect.anything(), to: { model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' } }]);
    await waitFor(() => expect(place(/^Gizmo, Default/)).toHaveFocus());
    await userEvent.keyboard('{Enter}{Escape}');
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    await userEvent.keyboard('/raven');
    expect(screen.queryByRole('button', { name: /^Kim, Default/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(place(/^Kim, Default/)).toBeInTheDocument();
  });

  it('opens on what another part of Nerve asked for, a paused cron too', async () => {
    serve(fleet());
    const { rerender } = await show({ request: { nonce: 1, cronId: 'c3' } });
    expect(screen.getByRole('region', { name: 'Kim, Collector' })).toHaveTextContent('Paused. Applies when it runs again.');
    await userEvent.click(setter().getByRole('button', { name: 'Open cron' }));
    expect(props.onOpenCron).toHaveBeenCalledWith('c3');
    rerender(<ModelsView {...props} request={{ nonce: 2, agentId: 'main' }} />);
    expect(screen.getByRole('region', { name: 'Kim, All its settings' })).toHaveTextContent('What you pick applies to all 3.');
  });

  it('looks once more for a cron it does not know yet, and gives up on one that is not there', async () => {
    const { state } = serve(fleet());
    const { rerender } = await show();
    state.view = fleet((view) => { view.crons!.push({ ...view.crons![0], id: 'new', name: 'Brand new' }); });
    rerender(<ModelsView {...props} request={{ nonce: 7, cronId: 'new' }} />);
    expect(await screen.findByRole('region', { name: 'Kim, Brand new' })).toBeInTheDocument();
    const reads = vi.mocked(fetch).mock.calls.length;
    rerender(<ModelsView {...props} request={{ nonce: 8, cronId: 'gone' }} />);
    await waitFor(() => expect(screen.queryByRole('region', { name: /, / })).not.toBeInTheDocument());
    expect(vi.mocked(fetch).mock.calls.length).toBe(reads + 1);
  });

  it('goes on looking for it when the gateway cannot be read, unless something else is picked by hand', async () => {
    const { state } = serve(fleet());
    const keep = { current: null };
    let { rerender, unmount } = await show({ keep });
    const withNew = fleet((view) => { view.crons!.push({ ...view.crons![0], id: 'new', name: 'Brand new' }); });
    const ask = async (nonce: number) => {
      state.view = { status: 502, body: { ok: false, error: 'Gateway connection closed' } };
      rerender(<ModelsView {...props} keep={keep} request={{ nonce, cronId: 'new' }} />);
      await screen.findByRole('alert');
    };
    await ask(7);
    state.view = withNew;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'Kim, Brand new' })).toBeInTheDocument();

    state.view = fleet();
    vi.setSystemTime(Date.now() + 60_000);
    unmount();
    ({ rerender, unmount } = await show({ keep }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Kim, Brand new/ })).not.toBeInTheDocument());
    await ask(8);
    await userEvent.click(place(/^Gizmo, Default/));
    state.view = withNew;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Kim, Brand new/ })).toHaveAttribute('aria-pressed', 'false');
    expect(place(/^Gizmo, Default/)).toHaveAttribute('aria-pressed', 'true');
    vi.useRealTimers();
  });

  it('selects an agent\'s paused crons as what they are', async () => {
    serve(fleet((view) => { view.crons!.push({ ...view.crons![2], id: 'c4', name: 'Archiver' }); }));
    await show();
    await userEvent.click(screen.getByRole('button', { name: '2 paused' }));
    await userEvent.click(screen.getByTitle('Select Kim’s paused crons'));
    expect(screen.getByRole('region', { name: 'Kim, 2 paused crons' })).toHaveTextContent('What you pick applies to all 2.');
    await userEvent.click(screen.getByTitle('Select Kim’s crons'));
    expect(screen.getByRole('region', { name: 'Kim, 1 cron' })).toBeInTheDocument();
  });

  it('tells models apart that have the same name and harness', async () => {
    serve(fleet((view) => { view.models.push({ ...view.models[0], id: 'anthropic-eu/claude-opus-5-6', provider: 'anthropic-eu' }); }));
    await show();
    await userEvent.click(place(/^Kim, Default/));
    await userEvent.click(setter().getByRole('button', { name: /^Claude Code/ }));
    const all = within(setter().getByRole('radiogroup', { name: 'All models' }));
    expect(all.getByRole('radio', { name: 'Claude Opus 5.6 anthropic-eu/claude-opus-5-6' })).toBeInTheDocument();
    expect(all.getByRole('radio', { name: 'Claude Sonnet 5.6' })).toBeInTheDocument();
  });

  it('offers only models every selected agent can use', async () => {
    serve(fleet());
    await show();
    await userEvent.click(place(/^Kim, Default/));
    expect(setter().getByRole('button', { name: /Antigravity/ })).toBeInTheDocument();
    await userEvent.click(place(/^Gizmo, Default/));
    expect(setter().queryByRole('button', { name: /Antigravity/ })).not.toBeInTheDocument();
  });

  it('marks what is at work', async () => {
    context.sessions = [{ sessionKey: 'agent:main:main', identityName: 'Kim' } as Session];
    context.busyState = { 'agent:main:main': true };
    serve(fleet());
    await show();
    await userEvent.click(place(/^Kim, Main chat/));
    expect(setter().getByText(/Kim is working\. The switch waits for a safe point/)).toBeInTheDocument();
  });

  it('shows the last known settings at once, and keeps them when the gateway cannot be read', async () => {
    serve(fleet());
    (await show()).unmount();
    serve({ status: 502, body: { ok: false, error: 'Gateway connection closed' } });
    render(<ModelsView {...props} />);
    expect(place(/^Kim, Default/)).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('These settings did not refresh. Gateway connection closed');
  });

  it('says why there is nothing to show', async () => {
    serve({ status: 502, body: { ok: false, error: 'Gateway connection closed' } });
    const { unmount } = render(<ModelsView {...props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Gateway connection closed');
    unmount();
    serve({ status: 200, body: { ok: false, code: 'gateway_unsupported', error: 'x', missing: 'config.get' } });
    render(<ModelsView {...props} />);
    expect(await screen.findByText('Not available on this gateway')).toBeInTheDocument();
  });

  it('names what a save failed on once when it is the same for all', async () => {
    serve(fleet());
    await show();
    await userEvent.click(place(/^Kim, Default/));
    fireEvent.click(place(/^Raven, Default/), { metaKey: true });
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 2' }));
    expect(await screen.findByText('Nerve could not be reached.')).toBeInTheDocument();
    expect(screen.getByText('2 changes not saved')).toBeInTheDocument();
  });

  it('gives the focus back when the button that had it goes', async () => {
    serve(fleet());
    await show();
    await userEvent.click(place('Kim, Default: Claude Opus 5.6, xhigh'));
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(setter().getByRole('radio', { name: 'xhigh' })).toHaveFocus());
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(place(/^Kim, Default/)).toHaveFocus());
  });

  it('says in words what a drafted default carries along', async () => {
    serve(fleet());
    await show();
    await userEvent.click(place(/^Everyone, Default/));
    await userEvent.click(setter().getByRole('radio', { name: 'low' }));
    expect(place('Raven, Default: Claude Opus 5.6, low, follows a default, changes with its default, not saved')).toBeInTheDocument();
  });

  describe('where the setter covers the room', () => {
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    });
    afterEach(() => vi.restoreAllMocks());

    it('opens it as a dialog and closes it again', async () => {
      serve(fleet());
      await show();
      await userEvent.click(place(/^Kim, Default/));
      expect(within(screen.getByRole('dialog', { name: 'Set model and effort' })).getByRole('radio', { name: 'xhigh' })).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(place(/^Kim, Default/)).toHaveFocus());
    });

    it('keeps the focus inside while it covers the room', async () => {
      serve(fleet());
      await show();
      await userEvent.click(place(/^Kim, Default/));
      const dialog = within(screen.getByRole('dialog'));
      await userEvent.click(dialog.getByRole('radio', { name: 'low' }));
      dialog.getByRole('button', { name: 'Save' }).focus();
      await userEvent.tab();
      expect(dialog.getByRole('button', { name: 'Close' })).toHaveFocus();
      await userEvent.tab({ shift: true });
      expect(dialog.getByRole('button', { name: 'Save' })).toHaveFocus();
      await userEvent.click(dialog.getByRole('button', { name: 'Discard' }));
      // Without the bar the last control is a list of models.
      dialog.getByRole('button', { name: 'Close' }).focus();
      await userEvent.tab({ shift: true });
      expect(dialog.getAllByRole('button').at(-1)).toHaveFocus();
      await userEvent.keyboard('{Enter}');
      dialog.getAllByRole('radio').at(-1)!.focus();
      await userEvent.tab();
      expect(dialog.getByRole('button', { name: 'Close' })).toHaveFocus();
    });

    it('collects places first when asked to', async () => {
      const { saves } = serve(fleet());
      await show();
      await userEvent.click(screen.getByRole('button', { name: 'Select' }));
      expect(screen.getByText('Select what to change')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Change' })).toBeDisabled();
      await userEvent.click(place(/^Kim, Default/));
      await userEvent.click(place(/^Kim, Pulse/));
      await userEvent.click(place(/^Raven, Default/));
      await userEvent.click(place(/^Raven, Default/));
      expect(screen.getByText('2 selected')).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Change' }));
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('radio', { name: 'low' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save 2' }));
      expect(saves[0].map(({ target }) => target)).toEqual([{ kind: 'main', agentId: 'main' }, { kind: 'cron', id: 'c1' }]);
    });

    it('collects with a modifier key too, and lets go on Escape', async () => {
      serve(fleet());
      await show();
      fireEvent.click(place(/^Kim, Default/), { ctrlKey: true });
      expect(screen.getByText('1 selected')).toBeInTheDocument();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByText('1 selected')).not.toBeInTheDocument();
      expect(place(/^Kim, Default/)).toHaveAttribute('aria-pressed', 'false');
    });
  });
});
