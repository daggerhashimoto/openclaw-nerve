import { useState, type ComponentProps } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEvent, Session } from '@/types';
import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { SessionPlanProvider, SessionPlanSource, type SessionPlan } from './SessionPlan';
import { DISMISSALS_KEY, readDismissals, updateStoredDismissals, withDismissal, type Dismissal } from './dismissals';
import ProgressNote from './ProgressNote';
import { SessionInfoPanel } from '@/features/sessions/SessionInfoPanel';

const listeners = new Set<(event: GatewayEvent) => void>();
const rpc = vi.fn<(method: string, params?: unknown, options?: unknown) => Promise<unknown>>();
const access = { progress: true, progressWrite: true, progressAgentScope: true };
const gateway = {
  rpc,
  connectionEpoch: 1,
  methods: new Set<string>(),
  connectionState: 'connected',
  nativeAttention: { ...access },
  subscribe: (listener: (event: GatewayEvent) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway, useGatewayOptional: () => gateway }));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [
    { key: 'global', parentSessionKey: 'working' },
    { key: 'working', parentSessionKey: 'agent:research:main' },
  ] }),
}));

const key = 'agent:main:main';
const session = { key, sessionId: 'first' };
type SourceProps = Omit<ComponentProps<typeof SessionPlanSource>, 'onPlan' | 'chatKey'> & { chatKey?: string };

/** What the source tells, in the plainest form: the turn that shows a plan draws it (see the transcript). */
function PlanView({ chatKey = 'chat', ...props }: SourceProps) {
  const [plan, setPlan] = useState<SessionPlan | null>(null);
  const { card, ask: request } = plan ?? {};
  return (
    <>
      <SessionPlanSource chatKey={chatKey} {...props} onPlan={setPlan} />
      {plan?.stale && <p>{card ? 'Out of date' : 'Not read'} <button type="button" onClick={plan.reload}>Retry</button></p>}
      {plan && card && (
        <section aria-label="Task progress">
          {plan.paused && <span>Paused</span>}
          {card.steps.length > 0 && <span>{card.steps.filter(({ status }) => status === 'completed').length}/{card.steps.length}</span>}
          <ul aria-label="Steps">{card.steps.map(({ step, status }) => <li key={step} data-status={status}>{step}</li>)}</ul>
          {card.note && <ProgressNote text={card.note} />}
          {card.measure && <p>{card.measure.label}, {card.measure.value} of {card.measure.max}</p>}
          {request && (
            <button type="button" disabled={request.disabled} onClick={request.send}>
              {request.busy ? 'Waiting for a progress update' : request.again ? 'Retry progress update' : 'Ask agent for a progress update'}
            </button>
          )}
          {request?.message && <p>{request.message}</p>}
          <button type="button" title={plan.clears ? 'Clear this progress card on all devices' : 'Hide progress for this task'} onClick={plan.dismiss}>Dismiss task progress</button>
        </section>
      )}
    </>
  );
}
const widget = (row: Session = session, props: Partial<SourceProps> = {}, layout = 'desktop') => (
  <SessionPlanProvider>
    <PlanView key={layout} active session={row} agentId="main" running {...props} />
  </SessionPlanProvider>
);
const region = () => screen.queryByRole('region', { name: 'Task progress' });
const ask = () => screen.getByRole('button', { name: 'Ask agent for a progress update' });
const snapshot = (revision: number, sessionKey = key) => ({
  card: { sessionKey, revision, updatedAt: Date.now(), steps: [
    { step: 'Prepare', status: 'completed' }, { step: 'Check ' + revision, status: 'in_progress' },
    { step: 'Report', status: 'pending' },
  ] },
});

async function changed(revision: number | null, sessionKey = key) {
  await act(async () => {
    for (const fn of listeners) {
      fn({ type: 'event', event: 'progressCard.changed', payload: { sessionKey, revision } });
    }
  });
}

beforeEach(() => {
  localStorage.clear();
  gateway.connectionEpoch = 1;
  gateway.methods = new Set(['progressCard.get', 'progressCard.refresh']);
  gateway.connectionState = 'connected';
  gateway.nativeAttention = { ...access };
  rpc.mockReset().mockResolvedValue({ card: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  listeners.clear();
});

describe('native chat progress', () => {
  it('waits for a supported, authorized connection and visible room without inventing progress', async () => {
    gateway.methods.clear();
    const { rerender, unmount } = render(widget());
    gateway.methods.add('progressCard.get');
    gateway.nativeAttention.progress = false;
    rerender(widget());
    gateway.nativeAttention.progress = true;
    gateway.connectionState = 'connecting';
    rerender(widget());
    gateway.connectionState = 'connected';
    rerender(widget(session, { active: false }));
    expect(rpc).not.toHaveBeenCalled();
    await act(async () => rerender(widget()));
    expect(region()).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
    rpc.mockResolvedValueOnce(snapshot(1));
    await changed(1);
    expect(screen.getByText('1/3')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    gateway.nativeAttention.progress = false;
    rerender(widget());
    expect(region()).toBeNull();
    unmount();
    expect(listeners.size).toBe(0);
  });

  it('does not expose other sessions, superseded requests, or lagging snapshots after a newer hint', async () => {
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(3)).mockResolvedValueOnce(snapshot(5));
    render(widget());
    await changed(2, 'agent:second:main');
    expect(rpc).toHaveBeenCalledTimes(1);
    await changed(2);
    await act(async () => finish(snapshot(1)));
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    await changed(5);
    await changed(5);
    await changed(4);
    expect(screen.queryByText('Check 3')).toBeNull();
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('Check 5')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('removes prior content immediately on room change or reset, including while the new read waits', async () => {
    const other = { key: 'agent:other:main', sessionId: 'two' };
    let finish!: (value: unknown) => void;
    rpc.mockResolvedValueOnce(snapshot(4)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(snapshot(1, other.key));
    const { rerender } = render(widget());
    await screen.findByText('Check 4');
    rerender(widget(other));
    expect(region()).toBeNull();
    await act(async () => rerender(widget({ ...other, sessionId: 'three' })));
    await act(async () => finish(snapshot(8, other.key)));
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    expect(screen.queryByText('Check 8')).toBeNull();
  });

  it('keeps a dismissal through edits to the same task until removal', async () => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce({ card: null })
      .mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(3)).mockResolvedValueOnce({ card: null })
      .mockResolvedValueOnce(snapshot(1));
    const { rerender } = render(widget());
    await screen.findByText('Check 1');
    await changed(2);
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    await act(async () => rerender(widget({ key: 'agent:other:main' })));
    await act(async () => rerender(widget()));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss task progress' }));
    await changed(3);
    expect(region()).toBeNull();
    await changed(null);
    await changed(1);
    expect(screen.getByRole('list', { name: 'Steps' })).toBeInTheDocument();
    expect(rpc.mock.calls.every(([method]) => method === 'progressCard.get')).toBe(true);
  });

  it('waits for the next run’s own card without flashing the dismissed one or needing a clear', async () => {
    const note = (revision: number, updatedAt: number) => ({
      card: { sessionKey: key, revision, updatedAt, markdown: 'Reviewing reports' },
    });
    rpc.mockResolvedValueOnce(note(1, 110)).mockResolvedValueOnce(note(2, 160))
      .mockResolvedValueOnce(note(3, 190)).mockResolvedValueOnce(note(4, 210));
    const { rerender } = render(widget(session, { runStartedAt: 100 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    await changed(2);
    expect(region()).toBeNull();
    rerender(widget(session, { running: false }));
    rerender(widget(session, { runStartedAt: 200 }));
    expect(region()).toBeNull();
    await changed(3);
    expect(region()).toBeNull();
    await changed(4);
    expect(region()).toBeInTheDocument();
    rerender(widget(session, { running: false }));
    expect(region()).toBeInTheDocument();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(Array(4).fill('progressCard.get'));
  });


  it('keeps a mid-run card live and honors dismissal when the local clock began after the saved card', async () => {
    const first = snapshot(1);
    first.card.updatedAt = 100;
    rpc.mockResolvedValueOnce(first).mockResolvedValueOnce(snapshot(2));
    render(widget(session, { runStartedAt: 200 }));
    await screen.findByRole('list', { name: 'Steps' });
    expect(screen.queryByText('Paused')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss task progress' }));
    await changed(2);
    expect(region()).toBeNull();
  });

  it('uses the session start for a save that predates the local observation of the new run', async () => {
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: 210 } });
    const { rerender } = render(widget({ ...session, startedAt: 100 }, { runStartedAt: 120 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget({ ...session, startedAt: 200 }, { runStartedAt: 300 }));
    expect(region()).toBeNull();
    await changed(2);
    expect(screen.getByText('Check 2')).toBeInTheDocument();
  });

  it('ignores a late save from an old run while the session list lags the local start', async () => {
    const old = { ...session, startedAt: 100 };
    const note = (revision: number, updatedAt: number) => ({ card: { ...snapshot(revision).card, updatedAt } });
    rpc.mockResolvedValueOnce(note(1, 110)).mockResolvedValueOnce(note(2, 180)).mockResolvedValueOnce(note(3, 210));
    const { rerender } = render(widget(old));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget(old, { running: false }));
    rerender(widget(old, { runStartedAt: 200 }));
    await changed(2);
    expect(region()).toBeNull();
    await changed(3);
    expect(screen.getByText('Check 3')).toBeInTheDocument();
  });

  it('keeps a dismissal when a later local observation joins an unchanged live session', async () => {
    const row = { ...session, startedAt: 100 };
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: 210 } });
    const { rerender } = render(widget(row));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget(row, { runStartedAt: 200 }));
    await changed(2);
    expect(region()).toBeNull();
  });

  it('keeps the plan on screen while the line is down and the list of chats is read again, but not in another chat', async () => {
    rpc.mockResolvedValue(snapshot(1));
    const view = (chatKey: string, listed: boolean) => (
      <SessionPlanProvider><PlanView chatKey={chatKey} active session={listed ? session : undefined} running /></SessionPlanProvider>
    );
    const { rerender } = render(view(key, true));
    await screen.findByText('Check 1');
    gateway.connectionState = 'reconnecting';
    rerender(view(key, false));
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    gateway.connectionEpoch++;
    gateway.connectionState = 'connected';
    rerender(view(key, false));
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    await act(async () => rerender(view(key, true)));
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    rerender(view('agent:other:main', false));
    expect(screen.queryByText('Check 1')).toBeNull();
  });

  it('retains dismissal across reconnects while replacing reads and isolating session resets', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockResolvedValueOnce(snapshot(1)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(1));
    const { rerender } = render(widget());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    await changed(2);
    gateway.connectionState = 'reconnecting';
    rerender(widget());
    expect(listeners.size).toBe(0);
    gateway.connectionEpoch++;
    gateway.connectionState = 'connected';
    await act(async () => rerender(widget()));
    expect(region()).toBeNull();
    await act(async () => finish({ card: null }));
    expect(region()).toBeNull();
    await act(async () => rerender(widget({ ...session, sessionId: 'new' })));
    expect(screen.getByText('Check 1')).toBeInTheDocument();
  });

  it('shows a card again when a reconnect returns a lower revision from a reset store', async () => {
    rpc.mockResolvedValueOnce(snapshot(5)).mockResolvedValueOnce(snapshot(2));
    const { rerender } = render(widget());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    expect(region()).toBeNull();
    gateway.connectionEpoch++;
    await act(async () => rerender(widget()));
    expect(screen.getByText('Check 2')).toBeInTheDocument();
  });

  it('drops a dismissal when the reconnect read confirms the card is gone', async () => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ card: null }).mockResolvedValueOnce(snapshot(1));
    const { rerender } = render(widget());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    gateway.connectionEpoch++;
    await act(async () => rerender(widget()));
    await changed(1);
    expect(screen.getByText('Check 1')).toBeInTheDocument();
  });

  it('shows the next card when the session only reports idle and running', async () => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(3));
    const { rerender } = render(widget());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    await changed(2);
    rerender(widget(session, { running: false }));
    rerender(widget());
    expect(region()).toBeNull();
    await changed(3);
    expect(region()).toHaveTextContent('Check 3');
  });

  it('keeps a dismissal for edits without timestamps until the session reports a later start', async () => {
    const untimed = (revision: number) => ({ card: { ...snapshot(revision).card, updatedAt: undefined } });
    rpc.mockResolvedValueOnce(untimed(1)).mockResolvedValueOnce(untimed(2)).mockResolvedValueOnce(untimed(3));
    const { rerender } = render(widget({ ...session, startedAt: 100 }, { running: false }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    await changed(2);
    expect(region()).toBeNull();
    rerender(widget({ ...session, startedAt: 200 }));
    expect(region()).toBeNull();
    await changed(3);
    expect(screen.getByText('Check 3')).toBeInTheDocument();
  });

  it('keeps a late save hidden until a new task has its own save, even if the start time arrives last', async () => {
    const note = (revision: number, updatedAt: number) => ({ card: { ...snapshot(revision).card, updatedAt } });
    rpc.mockResolvedValueOnce(note(1, 110)).mockResolvedValueOnce(note(2, 150)).mockResolvedValueOnce(note(3, 210));
    const first = { ...session, startedAt: 100 };
    const { rerender } = render(widget(first));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget(first, { running: false }));
    await changed(2);
    rerender(widget(first));
    expect(region()).toBeNull();
    rerender(widget({ ...session, startedAt: 200 }));
    expect(region()).toBeNull();
    await changed(3);
    expect(screen.getByText('Check 3')).toBeInTheDocument();
  });

  it.each([
    { startedAt: undefined, runStartedAt: undefined },
    { startedAt: undefined, runStartedAt: 300 },
    { startedAt: 100, runStartedAt: 300 },
  ])('recognizes a save after idle with session start $startedAt and local start $runStartedAt', async ({ startedAt, runStartedAt }) => {
    const row = { ...session, startedAt };
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: 210 } });
    const { rerender } = render(widget(row));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget({ ...row, endedAt: 180 }, { running: false }));
    await changed(2);
    expect(region()).toBeNull();
    rerender(widget(row, { runStartedAt }));
    expect(screen.getByText('Check 2')).toBeInTheDocument();
  });

  it.each([
    { savedAt: 179, visible: false },
    { savedAt: 180, visible: false },
    { savedAt: 210, visible: true },
  ])('uses the previous end for a save at $savedAt that finishes loading after the start signal', async ({ savedAt, visible }) => {
    const row = { ...session, startedAt: 100 };
    let finish!: (v: unknown) => void;
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(widget(row));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget({ ...row, endedAt: 180 }, { running: false }));
    await changed(2);
    rerender(widget(row, { runStartedAt: 300 }));
    expect(region()).toBeNull();
    await act(async () => finish({ card: { ...snapshot(2).card, updatedAt: savedAt } }));
    if (visible) expect(screen.getByText('Check 2')).toBeInTheDocument();
    else expect(region()).toBeNull();
  });

  it('keeps an idle save hidden until the session confirms it belongs to a new run', async () => {
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: 150 } });
    const { rerender } = render(widget());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget(session, { running: false }));
    await changed(2);
    rerender(widget());
    expect(region()).toBeNull();
    rerender(widget(session, { runStartedAt: 300 }));
    expect(region()).toBeNull();
    rerender(widget({ ...session, startedAt: 130 }, { runStartedAt: 300 }));
    expect(screen.getByText('Check 2')).toBeInTheDocument();
  });

  it.each([
    { savedAt: 150, startedAt: undefined, nextStart: undefined },
    { savedAt: 150, startedAt: 100, nextStart: 100 },
    { savedAt: 180, startedAt: 100, nextStart: 100 },
    { savedAt: 210, startedAt: 100, nextStart: 250 },
  ])('keeps an old save at $savedAt hidden with session start $nextStart', async ({ savedAt, startedAt, nextStart }) => {
    const row = { ...session, startedAt };
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: savedAt } });
    const { rerender } = render(widget(row));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget({ ...row, endedAt: 180 }, { running: false }));
    await changed(2);
    rerender(widget({ ...row, startedAt: nextStart }, { runStartedAt: 300 }));
    expect(region()).toBeNull();
  });

  it('honors a clear followed immediately by a replacement even if the empty read is superseded', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockResolvedValueOnce(snapshot(1)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(snapshot(3));
    render(widget());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss task progress' }));
    await changed(null);
    await changed(3);
    await act(async () => finish({ card: null }));
    expect(screen.getByText('Check 3')).toBeInTheDocument();
  });

  it('offers a read-only retry after both initial reads fail and removes it on success', async () => {
    vi.useFakeTimers();
    const unavailable = new GatewayRequestError('Busy', 'UNAVAILABLE');
    rpc.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable).mockResolvedValueOnce(snapshot(1));
    await act(async () => { render(widget()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(Array(3).fill('progressCard.get'));
  });

  it('resets minimumRevision on explicit Retry after a progress store reset without a clear event', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(3))
      .mockResolvedValueOnce(snapshot(1))
      .mockResolvedValueOnce(snapshot(1))
      .mockResolvedValueOnce(snapshot(1));
    await act(async () => { render(widget()); });
    expect(screen.getByText('Check 3')).toBeInTheDocument();

    // Gateway announces revision 5, then the store resets to revision 1 without emitting revision: null.
    await changed(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByText('Check 3')).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('calls onClear when progressCard.get returns an already-expired card snapshot', async () => {
    const expired = {
      card: {
        ...snapshot(2).card,
        expiresAt: Date.now() - 1_000,
      },
    };
    rpc.mockResolvedValueOnce(snapshot(1))
      .mockResolvedValueOnce(expired)
      .mockResolvedValueOnce(snapshot(2));
    render(widget());
    await screen.findByText('Check 1');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss task progress' }));
    expect(region()).toBeNull();

    // Returning an already-expired snapshot clears room dismissal state just like card: null.
    await changed(2);
    expect(region()).toBeNull();

    await changed(2);
    expect(screen.getByText('Check 2')).toBeInTheDocument();
  });

  it('removes the retry notice on a denied read', async () => {
    vi.useFakeTimers();
    rpc.mockRejectedValueOnce(new Error('Timeout')).mockRejectedValueOnce(new GatewayRequestError('Denied', 'FORBIDDEN'));
    await act(async () => { render(widget()); });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.queryByRole('button')).toBeNull();
    expect(region()).toBeNull();
  });

  it('offers a read retry without revealing a dismissed checklist after both attempts fail', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockRejectedValueOnce(new Error('Timeout')).mockRejectedValueOnce(new Error('Timeout'))
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: 210 } });
    const { rerender } = render(widget({ ...session, startedAt: 100 }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss task progress' }));
    rerender(widget({ ...session, startedAt: 200 }));
    await changed(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(region()).toBeNull();
    expect(screen.queryByText('Check 1')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(Array(4).fill('progressCard.get'));
  });

  it('recovers on visibility, retries a read without contacting the agent and removes denied data', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    rpc.mockResolvedValueOnce(snapshot(3)).mockRejectedValueOnce(new GatewayRequestError('Busy', 'UNAVAILABLE'))
      .mockResolvedValueOnce(snapshot(4)).mockRejectedValueOnce(new GatewayRequestError('Denied', 'FORBIDDEN'));
    render(widget());
    await changed(3);
    expect(rpc).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await changed(4);
    expect(screen.getByText('Check 3')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByText('Check 4')).toBeInTheDocument();
    await changed(5);
    expect(region()).toBeNull();
    expect(rpc.mock.calls.every(([method]) => method === 'progressCard.get')).toBe(true);
  });

  it('keeps an unfinished plan paused and does not complete steps on run end', async () => {
    const past = snapshot(1);
    past.card.updatedAt = Date.now() - 5000;
    rpc.mockResolvedValueOnce(past);
    const { rerender } = render(widget());
    await screen.findByText('1/3');
    expect(screen.queryByText('Paused')).toBeNull();
    rerender(widget({ ...session, startedAt: Date.now() }));
    expect(screen.getByText('Paused')).toBeInTheDocument();
    rerender(widget(session, { running: false }));
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((step) => step.dataset.status)).toEqual(['completed', 'in_progress', 'pending']);
  });


  it('keeps the previous checklist paused when a new run starts before the session list catches up', async () => {
    const row = { ...session, startedAt: 100 };
    rpc.mockResolvedValueOnce({ card: { ...snapshot(1).card, updatedAt: 110 } })
      .mockResolvedValueOnce({ card: { ...snapshot(2).card, updatedAt: 210 } });
    const { rerender } = render(widget(row));
    await screen.findByText('Check 1');
    rerender(widget({ ...row, endedAt: 180 }, { running: false }));
    expect(screen.getByText('Paused')).toBeInTheDocument();
    rerender(widget(row, { runStartedAt: 300 }));
    expect(screen.getByText('Paused')).toBeInTheDocument();
    await changed(2);
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(screen.queryByText('Paused')).toBeNull();
  });

  it.each([
    { startedAt: 200, endedAt: undefined, runStartedAt: 200 },
    { startedAt: undefined, endedAt: 180, runStartedAt: 300 },
  ])('dismisses only the paused card when the next run is already active at $runStartedAt', async ({ startedAt, endedAt, runStartedAt }) => {
    const saved = (revision: number, updatedAt: number) => ({ card: { ...snapshot(revision).card, updatedAt } });
    rpc.mockResolvedValueOnce(saved(1, 110)).mockResolvedValueOnce(saved(2, 170)).mockResolvedValueOnce(saved(3, 210));
    render(widget({ ...session, startedAt, endedAt }, { runStartedAt }));
    await screen.findByText('Paused');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss task progress' }));
    await changed(2);
    expect(region()).toBeNull();
    await changed(3);
    expect(screen.getByText('Check 3')).toBeInTheDocument();
    expect(screen.queryByText('Paused')).toBeNull();
  });

  it('replaces the whole plan with a measured note, without mounting author HTML or remote images', async () => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ card: {
      sessionKey: key, revision: 2,
      markdown: '<progress value="2" max="7" aria-label="Checks finished · 2/7"></progress>\n\n' +
        '**Ready** [report](https://example.org) [local](file:///tmp/test) ![pixel](https://example.org/pixel)\n\n<script>alert(1)</script>',
    } });
    render(widget());
    await screen.findByText('Check 1');
    await changed(2);
    expect(screen.getByText('Checks finished · 2/7, 2 of 7')).toBeInTheDocument();
    expect(screen.queryByText('Check 1')).toBeNull();
    expect(await screen.findByRole('link', { name: 'report' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(region()?.querySelector('script, img')).toBeNull();
    expect(screen.getByText('Ready').tagName).toBe('STRONG');
  });
});

describe('finished and dismissed cards', () => {
  type Card = { sessionKey: string; revision: number; updatedAt: number; steps?: { step: string; status: string }[]; markdown?: string };
  const dismissButton = () => screen.getByRole('button', { name: 'Dismiss task progress' });
  const clears = () => rpc.mock.calls.filter(([method]) => method === 'progressCard.put');
  /** One word per step. '+' is complete, '>' in progress, none pending. */
  const card = (revision: number, updatedAt: number, plan = '+fix >check', sessionKey = key): Card => ({
    sessionKey, revision, updatedAt, steps: plan.split(' ').map(step => ({
      step: step.replace(/^[+>]/, ''), status: step[0] === '+' ? 'completed' : step[0] === '>' ? 'in_progress' : 'pending',
    })),
  });
  const note = (revision: number, updatedAt: number): Card => ({ sessionKey: key, revision, updatedAt, markdown: 'Blocked: waiting for a token' });
  const idle = { running: false };
  const first = { ...session, startedAt: 100 };
  const ran = { ...first, endedAt: 200 };
  const second = { ...session, startedAt: 300 };
  let saved: Card | null;
  let refuse: Error | null;

  /** Saves the way OpenClaw does: announce the revision, then answer the read. */
  async function save(next: Card) {
    saved = next;
    await changed(next.revision, next.sessionKey);
  }
  async function open(row: Session = ran, props = {}) {
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(widget(row, props)); });
    return {
      show: (next: Session, nextProps = {}) => act(async () => view.rerender(widget(next, nextProps))),
      container: view.container, close: view.unmount,
    };
  }
  async function dismiss(container: HTMLElement = document.body) {
    await act(async () => { fireEvent.click(within(container).getByRole('button', { name: 'Dismiss task progress' })); });
  }

  beforeEach(() => {
    saved = null;
    refuse = null;
    gateway.methods.add('progressCard.put');
    rpc.mockImplementation(async (method, params) => {
      if (method === 'progressCard.get') return { card: saved };
      if (method !== 'progressCard.put') throw new Error('Unexpected ' + method);
      if (refuse) throw refuse;
      const { expectedRevision } = params as { expectedRevision: number };
      if (saved?.revision !== expectedRevision) return { card: saved };
      const { sessionKey } = saved;
      saved = null;
      for (const fn of listeners) fn({ type: 'event', event: 'progressCard.changed', payload: { sessionKey, revision: null } });
      return { card: null };
    });
  });

  it('keeps a card dismissed mid-run hidden after a reload and shows the next task', async () => {
    saved = card(1, 110);
    const page = await open(first);
    expect(dismissButton()).toHaveAttribute('title', 'Hide progress for this task');
    await dismiss();
    expect(region()).toBeNull();
    expect(clears()).toEqual([]);
    page.close();

    const reloaded = await open(first);
    expect(region()).toBeNull();
    await save(card(2, 150, '+fix +check >report'));
    expect(region()).toBeNull();
    await reloaded.show(ran, idle);
    expect(region()).toBeNull();
    reloaded.close();

    const later = await open(ran, idle);
    expect(region()).toBeNull();
    await later.show(second);
    expect(region()).toBeNull();
    await save(card(3, 310, '>design build'));
    expect(region()).toBeInTheDocument();
    later.close();
    await open(second);
    expect(region()).toBeInTheDocument();
  });

  it('clears an ended card on the gateway and still shows the next task', async () => {
    saved = card(4, 150);
    const page = await open(ran, idle);
    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
    expect(dismissButton()).toHaveAttribute('title', 'Clear this progress card on all devices');
    await dismiss();
    expect(clears()).toEqual([['progressCard.put', { sessionKey: key, expectedRevision: 4 }]]);
    expect(saved).toBeNull();
    expect(region()).toBeNull();
    await page.show(second);
    await save(card(6, 310, '>design build'));
    expect(region()).toBeInTheDocument();
  });

  it('clears a card left by an earlier run without waiting for the current run', async () => {
    saved = card(4, 150);
    await open(second);
    await dismiss();
    expect(clears()).toHaveLength(1);
    expect(region()).toBeNull();
  });

  it('names the owner when it clears a raw session key and keeps each owner’s dismissal apart', async () => {
    const raw = { ...ran, key: 'global' };
    saved = card(2, 150, undefined, 'agent:main:global');
    const page = await open(raw, idle);
    await dismiss();
    expect(clears()).toEqual([['progressCard.put', { sessionKey: 'global', agentId: 'main', expectedRevision: 2 }]]);
    saved = card(4, 150, undefined, 'agent:linus:global');
    await page.show(raw, { ...idle, agentId: 'linus' });
    expect(region()).toBeInTheDocument();
  });

  it('leaves a newer card alone when it overtakes the clear', async () => {
    saved = card(4, 150);
    const page = await open(ran, idle);
    saved = card(5, 310, '>design build');
    await dismiss();
    expect(clears()).toHaveLength(1);
    expect(saved).toMatchObject({ revision: 5 });
    await page.show(second);
    await changed(5);
    expect(region()).toBeInTheDocument();
  });

  it.each(['refused', 'offline', 'viewer', 'read-only', 'unsupported'])('remembers the dismissal across a reload without a gateway clear (%s)', async reason => {
    let row: Session = ran;
    if (reason === 'refused') refuse = new GatewayRequestError('Denied', 'FORBIDDEN');
    if (reason === 'offline') refuse = new Error('Timeout');
    if (reason === 'viewer') row = { ...ran, sharingRole: 'viewer' };
    if (reason === 'read-only') gateway.nativeAttention.progressWrite = false;
    if (reason === 'unsupported') gateway.methods.delete('progressCard.put');
    saved = card(4, 150);
    const page = await open(row, idle);
    await dismiss();
    expect(clears()).toHaveLength(refuse ? 1 : 0);
    expect(region()).toBeNull();
    page.close();
    await open(row, idle);
    expect(saved).toMatchObject({ revision: 4 });
    expect(region()).toBeNull();
  });

  describe.each(['mid-run', 'after the run'])('a task that goes on in later runs, dismissed %s', when => {
    async function dismissed() {
      saved = card(3, 150, '+fix >check report');
      const page = when === 'mid-run' ? await open(first) : await open(ran, idle);
      await dismiss();
      expect(clears()).toHaveLength(when === 'mid-run' ? 0 : 1);
      return page;
    }

    it('stays hidden while its plan moves on, with the page open or reloaded', async () => {
      const page = await dismissed();
      await page.show(ran, idle);
      await page.show(second);
      await save(card(6, 310, '+fix +check >report'));
      expect(region()).toBeNull();
      page.close();

      const reloaded = await open(second);
      expect(region()).toBeNull();
      await save(card(7, 320, '+check >report publish'));
      expect(region()).toBeNull();
      await reloaded.show({ ...second, endedAt: 400 }, idle);
      expect(region()).toBeNull();
      reloaded.close();

      await open({ ...session, startedAt: 500 });
      expect(region()).toBeNull();
      await save(card(8, 510, '+check +report >publish'));
      expect(region()).toBeNull();
    });

    it('shows a new plan, also one with some of the same steps', async () => {
      const page = await dismissed();
      await page.show(ran, idle);
      await page.show(second);
      await save(card(6, 310, '>design check report'));
      expect(region()).toBeInTheDocument();
    });

    it('shows the same plan when it starts over', async () => {
      const page = await dismissed();
      await page.show(ran, idle);
      await page.show(second);
      await save(card(6, 310, '>fix check report'));
      expect(region()).toBeInTheDocument();
    });
  });

  it.each([
    ['another plan', card(6, 310, '>design build')],
    ['a plan with some of the same steps', card(6, 310, '>design check')],
    ['a note', note(6, 310)],
  ])('shows %s saved by a run that came and went while the page was closed', async (_, next) => {
    saved = card(3, 150);
    const page = await open(first);
    await dismiss();
    page.close();
    saved = next;
    const third = { ...session, startedAt: 500 };
    const reloaded = await open(third);
    expect(region()).toBeInTheDocument();
    reloaded.close();
    await open({ ...third, endedAt: 600 }, idle);
    expect(region()).toBeInTheDocument();
  });

  it('shows a card saved by a run that came and went while another chat was open', async () => {
    saved = card(3, 150);
    const page = await open(first);
    await dismiss();
    await page.show(ran, idle);
    await page.show({ key: 'agent:other:main' }, idle);
    saved = note(6, 310);
    await page.show({ ...session, startedAt: 500 });
    expect(region()).toBeInTheDocument();
  });

  it('shows a different plan steered into the dismissed run, but not a note about the same work', async () => {
    saved = card(1, 110, '+fix >check report');
    await open(first);
    await dismiss();
    await save(note(2, 120));
    expect(region()).toBeNull();
    await save(card(3, 130, '+fix +check >report'));
    expect(region()).toBeNull();
    await save(card(4, 140, '>design build report'));
    expect(region()).toBeInTheDocument();
  });

  it('still knows the dismissed plan after a note replaced it for a while', async () => {
    saved = card(1, 110, '+fix >check report');
    const page = await open(first);
    await dismiss();
    await save(note(2, 120));
    await page.show(ran, idle);
    await page.show(second);
    await save(card(3, 310, '+fix +check >report'));
    expect(region()).toBeNull();
  });

  it('keeps the dismissal when the session gets a new id but keeps its card', async () => {
    gateway.methods.delete('progressCard.put');
    saved = card(4, 150);
    const page = await open(ran, idle);
    await dismiss();
    await page.show({ ...ran, sessionId: 'second' }, idle);
    expect(region()).toBeNull();
  });

  it('shows the card of a recreated session that reached the dismissed revision', async () => {
    gateway.methods.delete('progressCard.put');
    saved = card(1, 150);
    const page = await open(ran, idle);
    await dismiss();
    page.close();
    saved = card(1, 450);
    await open({ key, sessionId: 'second', startedAt: 400, endedAt: 500 }, idle);
    expect(region()).toBeInTheDocument();
  });

  it('forgets a dismissal once the agent clears the card', async () => {
    saved = card(1, 110);
    const page = await open(first);
    await dismiss();
    page.close();
    saved = null;
    await open(first);
    await save(card(3, 120));
    expect(region()).toBeInTheDocument();
  });

  it('still dismisses when the browser blocks storage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Blocked'); });
    saved = card(1, 110);
    await open(first);
    await dismiss();
    await save(card(2, 120));
    expect(region()).toBeNull();
  });

  it('never lets an outdated tab undo a dismissal made in another one', async () => {
    saved = card(1, 110);
    const tab = await open(first);
    const other = await open(first);
    await dismiss(other.container);
    expect(within(tab.container).queryByRole('button', { name: 'Dismiss task progress' })).not.toBeNull();
    expect(readDismissals()).toHaveProperty([key, 'revision'], 1);
    tab.close();

    // This tab still holds the dismissal of revision 1 when it sees the next task.
    updateStoredDismissals(current => withDismissal(current, key, { revision: 3, updatedAt: 310, observedThrough: 310 }));
    await other.show(second);
    await save(card(3, 310, '>design build'));
    expect(readDismissals()).toHaveProperty([key, 'revision'], 3);
    other.close();
    await open(second);
    expect(region()).toBeNull();
  });

  describe('a tab that has not read the newest card', () => {
    const dismissed = { revision: 4, updatedAt: 140, observedThrough: 140, startedAt: 100, plan: [{ text: 'check', done: false }] };
    /** Another tab writes, and the browser tells this one. */
    function fromOtherTab(dismissal: Dismissal) {
      updateStoredDismissals(current => withDismissal(current, key, dismissal));
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key: DISMISSALS_KEY })); });
    }

    it.each([[first, {}], [ran, idle]])('keeps the dismissal of a card it has yet to read (%o)', async (row, props) => {
      saved = card(3, 110);
      const page = await open(row, props);
      fromOtherTab(dismissed);
      expect(region()).toBeNull();
      expect(readDismissals()).toHaveProperty([key, 'revision'], 4);
      await save(card(4, 140));
      expect(region()).toBeNull();
      page.close();
      await open(row, props);
      expect(region()).toBeNull();
    });

    it('does not take back what a tab that is ahead has seen of the ended run', async () => {
      saved = card(3, 110);
      await open(ran, idle);
      const write = vi.spyOn(Storage.prototype, 'setItem');
      fromOtherTab({ ...dismissed, idleRevision: 4 });
      fromOtherTab({ ...dismissed, revision: 3, updatedAt: 110, idleRevision: 4 });
      expect(readDismissals()).toHaveProperty([key, 'idleRevision'], 4);
      expect(write).toHaveBeenCalledTimes(2);
    });
  });

  it('knows the plan as the dismissed run left it, even if this page did not follow it', async () => {
    saved = card(1, 110, '+fix >check report');
    const page = await open(first);
    await dismiss();
    await page.show({ key: 'agent:other:main' }, idle);
    saved = card(4, 190, '+fix +check >publish announce');
    await page.show(ran, idle);
    expect(region()).toBeNull();
    await page.show(second);
    await save(card(5, 310, '+fix +check +publish >announce'));
    expect(region()).toBeNull();
    await save(card(6, 320, '+fix +check +publish +announce >report'));
    expect(region()).toBeNull();
  });

  it('follows a dismissal made in another tab', async () => {
    saved = card(1, 110);
    await open(first);
    updateStoredDismissals(current => withDismissal(current, key, { revision: 1, updatedAt: 110, observedThrough: 110 }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' })); });
    expect(region()).toBeInTheDocument();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: DISMISSALS_KEY })); });
    expect(region()).toBeNull();
  });

  it('removes a finished card when its run ends, without a click or a gateway write', async () => {
    saved = card(1, 110);
    const page = await open(first);
    await save(card(2, 120, '+fix +check'));
    expect(region()).toBeInTheDocument();
    await page.show(ran, idle);
    expect(region()).toBeNull();
    expect(saved).toMatchObject({ revision: 2 });
    expect(clears()).toEqual([]);
  });

  it('never shows an already finished card on a fresh page load, idle or during the next run', async () => {
    saved = card(157, 150, '+fix +check');
    const page = await open(ran, idle);
    expect(region()).toBeNull();
    page.close();
    await open(second);
    expect(region()).toBeNull();
    await save(card(158, 310, '>design build'));
    expect(region()).toBeInTheDocument();
  });

  it.each([ran, session])('keeps a finished card away when the next run starts before the session row catches up (%o)', async row => {
    saved = card(2, 150, '+fix +check');
    const page = await open(row, idle);
    const next = { ...row, endedAt: undefined };
    await page.show(next, { runStartedAt: 300 });
    expect(region()).toBeNull();
    gateway.connectionEpoch++;
    await page.show(next, { runStartedAt: 300 });
    expect(region()).toBeNull();
    await save(card(3, 310, '+fix +check >report'));
    expect(region()).toBeInTheDocument();
  });

  it('offers a retry without revealing a finished card when a later read fails', async () => {
    vi.useFakeTimers();
    saved = card(2, 150, '+fix +check');
    await open(ran, idle);
    rpc.mockRejectedValueOnce(new Error('Timeout')).mockRejectedValueOnce(new Error('Timeout'));
    await changed(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(region()).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('keeps unfinished and note-only cards after the run ends', async () => {
    saved = card(1, 150, '+fix check');
    await open(ran, idle);
    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
    await save(note(2, 160));
    expect(region()).toHaveTextContent('Blocked: waiting for a token');
  });
});

describe('session progress preview', () => {
  it('uses the same owner as chat for raw keys and ignores another owner’s card', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1, 'agent:main:global')).mockResolvedValueOnce(snapshot(2, 'agent:research:global'));
    render(<SessionInfoPanel session={{ key: 'global', parentSessionKey: 'working' }} running>
      <span>Raw session</span>
    </SessionInfoPanel>);
    fireEvent.mouseEnter(screen.getByText('Raw session'));
    await act(async () => { await vi.advanceTimersByTimeAsync(510); });
    expect(rpc.mock.calls[0][1]).toEqual({ sessionKey: 'global', agentId: 'research' });
    expect(screen.queryByText('Check 1')).toBeNull();
    await changed(2, 'agent:research:global');
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('only reads a running session after the hover delay and removes the subscription on leave', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(2));
    const panel = (running: boolean) => (
      <SessionInfoPanel session={session} running={running}><span>Hover session</span></SessionInfoPanel>
    );
    const { rerender } = render(panel(false));
    const row = screen.getByText('Hover session');
    fireEvent.mouseEnter(row);
    await act(async () => { await vi.advanceTimersByTimeAsync(510); });
    expect(rpc).not.toHaveBeenCalled();
    fireEvent.mouseLeave(row);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    rerender(panel(true));
    fireEvent.mouseEnter(row);
    await act(async () => { await vi.advanceTimersByTimeAsync(490); });
    expect(rpc).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(screen.getByText('1/3')).toBeInTheDocument();
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    await changed(2);
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.mouseLeave(row);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.queryByText('Check 2')).toBeNull();
    expect(listeners.size).toBe(0);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});

describe('progress updates', () => {
  it('blocks updates from the instant a newer save is announced until its card loads', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockResolvedValueOnce(snapshot(1))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ status: 'accepted', revision: 2 });
    render(widget());
    await screen.findByText('Check 1');
    const button = ask();
    await act(async () => {
      for (const fn of listeners) {
        fn({ type: 'event', event: 'progressCard.changed', payload: { sessionKey: key, revision: 2 } });
      }
      fireEvent.click(button);
    });
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(ask()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(button);
    expect(rpc).toHaveBeenCalledTimes(2);
    await act(async () => finish(snapshot(2)));
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    await act(async () => { fireEvent.click(ask()); });
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['progressCard.get', 'progressCard.get', 'progressCard.refresh']);
  });

  it('keeps reads available without granting an update to read-only users or restricted sessions', async () => {
    rpc.mockResolvedValueOnce(snapshot(1));
    gateway.nativeAttention.progressWrite = false;
    const { rerender } = render(widget());
    await screen.findByText('Check 1');
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    gateway.nativeAttention.progressWrite = true;
    rerender(widget({ ...session, invitedAccess: 'suggest' }));
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    rerender(widget({ ...session, sendDisabledReason: 'disabled' }));
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    rerender(widget({ ...session, sharingRole: 'viewer' }));
    expect(screen.getByText('Check 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    rerender(widget({ ...session, sharingRole: 'member' }));
    expect(ask()).toBeEnabled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('reads raw keys on legacy gateways but only sends an owner or refresh when supported', async () => {
    gateway.nativeAttention.progressAgentScope = false;
    const raw = { key: 'global' };
    rpc.mockResolvedValueOnce(snapshot(3, raw.key));
    const { rerender } = render(widget(raw));
    await screen.findByText('Check 3');
    expect(rpc.mock.calls[0][1]).toEqual({ sessionKey: 'global' });
    expect(screen.queryByRole('button', { name: /Ask agent/ })).toBeNull();
    await changed(4, 'agent:other:global');
    expect(rpc).toHaveBeenCalledTimes(1);
    gateway.nativeAttention.progressAgentScope = true;
    rpc.mockResolvedValueOnce(snapshot(1, 'agent:main:global')).mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    await act(async () => rerender(widget(raw)));
    expect(screen.queryByText('Check 3')).toBeNull();
    await act(async () => { fireEvent.click(ask()); });
    expect(rpc.mock.calls[1][1]).toEqual({ sessionKey: 'global', agentId: 'main' });
    expect(rpc.mock.calls[2][1]).toEqual({ sessionKey: 'global', agentId: 'main', idempotencyKey: expect.any(String) });
  });

  it('keeps ordinary qualified requests writable on gateways without agent scoping', async () => {
    gateway.nativeAttention.progressAgentScope = false;
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    render(widget());
    await screen.findByText('Check 1');
    await act(async () => { fireEvent.click(ask()); });
    expect(rpc.mock.calls[1][1]).toEqual({ sessionKey: key, idempotencyKey: expect.any(String) });
  });

  it('keeps the pending request of a new task at the accepted baseline', async () => {
    vi.useFakeTimers();
    const saved = (revision: number, updatedAt: number) => ({ card: { ...snapshot(revision).card, updatedAt } });
    rpc.mockResolvedValueOnce(saved(1, 110)).mockResolvedValueOnce({ status: 'accepted', revision: 2 })
      .mockResolvedValueOnce(saved(2, 210)).mockResolvedValueOnce(saved(2, 210))
      .mockResolvedValueOnce({ status: 'accepted', revision: 2 }).mockResolvedValueOnce(saved(3, 230));
    const { rerender } = render(widget({ ...session, startedAt: 100 }));
    await act(async () => {});
    rerender(widget({ ...session, startedAt: 200 }));
    await act(async () => { fireEvent.click(ask()); });
    await changed(2);
    expect(region()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Waiting for a progress update/ })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    expect(rpc.mock.calls[4]).toEqual(rpc.mock.calls[1]);
    await changed(3);
    expect(ask()).toBeEnabled();
  });

  it('waits past the accepted baseline and never sends a chat message', async () => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', runId: 'a', revision: 2 })
      .mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(3));
    render(widget());
    await screen.findByText('Check 1');
    expect(rpc).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(ask()); });
    expect(rpc).toHaveBeenLastCalledWith('progressCard.refresh', { sessionKey: key, idempotencyKey: expect.any(String) });
    await changed(2);
    const waiting = screen.getByRole('button', { name: /Waiting for a progress update/ });
    expect(waiting).toBeDisabled();
    fireEvent.click(waiting);
    await changed(3);
    expect(ask()).toBeEnabled();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'progressCard.get', 'progressCard.refresh', 'progressCard.get', 'progressCard.get',
    ]);
  });

  it('keeps a pending update and its original deadline across a session switch and reconnect', async () => {
    vi.useFakeTimers();
    let accept!: (value: unknown) => void;
    rpc.mockResolvedValue(snapshot(1)).mockResolvedValueOnce(snapshot(1))
      .mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const { rerender } = render(widget());
    await act(async () => {});
    fireEvent.click(ask());
    const firstRequest = rpc.mock.calls[1];
    await act(async () => rerender(widget({ ...session, sessionId: 'second' })));
    expect(ask()).toBeEnabled();
    await act(async () => accept({ status: 'accepted', revision: 1 }));
    expect(ask()).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    gateway.connectionState = 'reconnecting';
    rerender(widget());
    expect(region()).toBeNull();
    gateway.connectionEpoch++;
    gateway.connectionState = 'connected';
    await act(async () => rerender(widget()));
    expect(screen.getByRole('button', { name: /Waiting for a progress update/ })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    rpc.mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    expect(rpc.mock.calls.filter(([method]) => method === 'progressCard.refresh')).toEqual([firstRequest, firstRequest]);
    rpc.mockResolvedValueOnce(snapshot(2));
    await changed(2);
    await act(async () => { fireEvent.click(ask()); });
    expect(rpc.mock.calls.at(-1)?.[1]).not.toEqual(firstRequest[1]);
  });

  it('keeps the original request when a layout change replaces the chat panel', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 1 })
      .mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(1))
      .mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    const { rerender } = render(widget());
    await act(async () => {});
    await act(async () => { fireEvent.click(ask()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    await act(async () => rerender(widget(session, {}, 'phone')));
    expect(screen.getByRole('button', { name: /Waiting for a progress update/ })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(18_001); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    expect(rpc.mock.calls[4]).toEqual(rpc.mock.calls[1]);
  });

  it('keeps the same refresh key after a stale read temporarily hides the action', async () => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockRejectedValueOnce(new Error('Timeout'))
      .mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce(snapshot(1))
      .mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    render(widget());
    await screen.findByText('Check 1');
    await act(async () => { fireEvent.click(ask()); });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(screen.queryByRole('button', { name: /Retry progress update/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    expect(rpc.mock.calls[4]).toEqual(rpc.mock.calls[1]);
  });

  it('reads again at the original deadline even if stale data has hidden the write control', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 1 })
      .mockRejectedValueOnce(new Error('Timeout')).mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce(snapshot(2));
    await act(async () => { render(widget()); });
    await act(async () => { fireEvent.click(ask()); });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(rpc).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Waiting for a progress update/ })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(ask()).toBeEnabled();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'progressCard.get', 'progressCard.refresh', 'progressCard.get', 'progressCard.get', 'progressCard.get',
    ]);
  });

  it('leaves a gateway retry scheduled past the refresh deadline in charge of the next read', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 1 })
      .mockRejectedValueOnce(new GatewayRequestError('Busy', 'UNAVAILABLE', undefined, { retryAfterMs: 12_000 }))
      .mockResolvedValueOnce(snapshot(2));
    await act(async () => { render(widget()); });
    await act(async () => { fireEvent.click(ask()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    await changed(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(11_999); });
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText('Check 2')).toBeInTheDocument();
    expect(ask()).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'progressCard.get', 'progressCard.refresh', 'progressCard.get', 'progressCard.get',
    ]);
  });

  it.each(['timeout', 'older acceptance'])('preserves the highest accepted revision through a retry with %s', async result => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 2 })
      .mockResolvedValueOnce(snapshot(1));
    if (result === 'timeout') rpc.mockRejectedValueOnce(new Error('Timeout'));
    else rpc.mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    rpc.mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(3));
    await act(async () => { render(widget()); });
    await act(async () => { fireEvent.click(ask()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    expect(rpc.mock.calls[3]).toEqual(rpc.mock.calls[1]);
    await changed(2);
    expect(screen.queryByRole('button', { name: 'Ask agent for a progress update' })).toBeNull();
    const label = result === 'timeout' ? 'Retry progress update' : 'Waiting for a progress update';
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    await changed(3);
    expect(ask()).toBeEnabled();
  });

  it('drops a late acceptance if a clear already retired the request', async () => {
    let accept!: (value: unknown) => void;
    rpc.mockResolvedValueOnce(snapshot(1)).mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }))
      .mockResolvedValueOnce({ card: null }).mockResolvedValueOnce(snapshot(1));
    render(widget());
    await screen.findByText('Check 1');
    fireEvent.click(ask());
    await changed(null);
    await changed(1);
    await act(async () => accept({ status: 'accepted', revision: 1 }));
    expect(ask()).toBeEnabled();
  });

  it.each([false, true])('uses a new key for a replacement card on reconnect (saw empty slot %s)', async sawEmpty => {
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    const { rerender } = render(widget());
    await screen.findByText('Check 1');
    await act(async () => { fireEvent.click(ask()); });
    const refreshes = () => rpc.mock.calls.filter(([method]) => method === 'progressCard.refresh');
    expect(screen.getByRole('button', { name: 'Waiting for a progress update' })).toBeDisabled();
    gateway.connectionEpoch++;
    if (sawEmpty) {
      rpc.mockResolvedValueOnce({ card: null });
      await act(async () => rerender(widget()));
      expect(region()).toBeNull();
    }
    // OpenClaw increments the stored revision on both clear and replacement.
    rpc.mockResolvedValueOnce(snapshot(3)).mockResolvedValueOnce({ status: 'accepted', revision: 3 });
    if (sawEmpty) await changed(3);
    else await act(async () => rerender(widget()));
    expect(screen.getByText('Check 3')).toBeInTheDocument();
    expect(refreshes()).toHaveLength(1);
    await act(async () => { fireEvent.click(ask()); });
    const requests = refreshes();
    expect(requests).toHaveLength(2);
    for (const [, params] of requests) {
      expect(params).toEqual({ sessionKey: key, idempotencyKey: expect.any(String) });
    }
    expect(requests[1][1]).not.toEqual(requests[0][1]);
  });

  it.each([false, true])('starts a fresh request only after a confirmed terminal failure (terminal %s)', async terminal => {
    const code = terminal ? 'PROGRESS_CARD_REFRESH_TERMINAL' : 'BUSY';
    rpc.mockResolvedValueOnce(snapshot(1))
      .mockRejectedValueOnce(new GatewayRequestError('Unavailable', 'UNAVAILABLE', { code }))
      .mockResolvedValueOnce({ status: 'accepted', revision: 1 });
    render(widget());
    await screen.findByText('Check 1');
    await act(async () => { fireEvent.click(ask()); });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(screen.getByText(terminal ? 'The agent couldn’t update its plan.' : 'Couldn’t ask for an update.')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    const requests = rpc.mock.calls.filter(([method]) => method === 'progressCard.refresh');
    expect(requests).toHaveLength(2);
    for (const [, params] of requests) {
      expect(params).toEqual({ sessionKey: key, idempotencyKey: expect.any(String) });
    }
    if (terminal) expect(requests[1][1]).not.toEqual(requests[0][1]);
    else expect(requests[1][1]).toEqual(requests[0][1]);
  });

  it('rechecks once after a delay and reuses the same key on explicit retry', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce({ status: 'accepted', revision: 1 })
      .mockResolvedValueOnce(snapshot(1)).mockRejectedValueOnce(new Error('Timeout'));
    await act(async () => { render(widget()); });
    await act(async () => { fireEvent.click(ask()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
    expect(screen.getByText('No update yet.')).toBeInTheDocument();
    expect(rpc.mock.calls[2][0]).toBe('progressCard.get');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry progress update' })); });
    expect(rpc.mock.calls[3]).toEqual(rpc.mock.calls[1]);
    expect(screen.getByText('Couldn’t ask for an update.')).toBeInTheDocument();
    expect(screen.getByText('Check 1')).toBeInTheDocument();
  });
});
