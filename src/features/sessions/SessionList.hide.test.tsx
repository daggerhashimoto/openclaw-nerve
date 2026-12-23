import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Session } from '@/types';
import { SessionList } from './SessionList';
import { HIDDEN_ROWS_STORAGE_KEY, resetHiddenRowsCache } from './hiddenRows';

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({ rpc: vi.fn() }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false }),
}));

const SESSIONS: Session[] = [
  { sessionKey: 'agent:main:main', label: 'Kim' },
  { sessionKey: 'agent:main:subagent:scout', label: 'Scout' },
  { sessionKey: 'agent:main:telegram:tuna:direct:4699', label: 'On the road' },
  { sessionKey: 'agent:lifestyle:main', label: 'Lifestyle' },
  { sessionKey: 'agent:lifestyle:cron:loc1', label: 'Lifestyle' },
  { sessionKey: 'agent:lifestyle:cron:brief2', label: 'Lifestyle' },
];

const fetchMock = vi.fn<(url: string) => Promise<Response>>();

function renderList(currentSession = '') {
  return render(
    <SessionList sessions={SESSIONS} currentSession={currentSession} busyState={{}} onSelect={() => {}} />,
  );
}

function openDialog() {
  fireEvent.click(screen.getByRole('button', { name: 'Hide crons and subagents' }));
  return screen.getByRole('dialog');
}

beforeEach(() => {
  localStorage.clear();
  resetHiddenRowsCache();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { jobs: [
    { id: 'loc1', name: 'location-watch' },
    { id: 'brief2', name: 'lifestyle-daily-brief' },
  ] } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SessionList hiding', () => {
  it('hides every subagent from the column and counts what it hid', () => {
    renderList();
    expect(screen.getByText('Scout')).toBeInTheDocument();
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole('switch', { name: /All subagents/ }));
    expect(screen.queryByText('Scout')).not.toBeInTheDocument();
    expect(screen.getByTitle('1 hidden. Choose what to hide')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(HIDDEN_ROWS_STORAGE_KEY) ?? '{}')).toMatchObject({ subagents: true });
  });

  it('hides the chats that came in through Telegram', () => {
    renderList();
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole('switch', { name: /Telegram chats/ }));
    expect(screen.queryByText('On the road')).not.toBeInTheDocument();
    expect(screen.getByText('Scout')).toBeInTheDocument();
    expect(screen.getByTitle('1 hidden. Choose what to hide')).toBeInTheDocument();
  });

  it('names each cron by its job and hides only the one switched off', async () => {
    renderList();
    const dialog = openDialog();
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledWith('/api/crons', expect.anything());
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Lifestyle · location-watch' }));
    expect(within(dialog).getByRole('switch', { name: 'Lifestyle · location-watch' })).toHaveAttribute('aria-checked', 'true');
    expect(within(dialog).getByRole('switch', { name: 'Lifestyle · lifestyle-daily-brief' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTitle('1 hidden. Choose what to hide')).toBeInTheDocument();
  });

  it('names a cron by its agent, not the agent\'s main chat', async () => {
    render(
      <SessionList
        sessions={[{ sessionKey: 'agent:main:main' }, { sessionKey: 'agent:main:cron:brief2' }]}
        currentSession=""
        busyState={{}}
        onSelect={() => {}}
        agentName="Kim"
      />,
    );
    const dialog = openDialog();
    await act(async () => {});
    expect(within(dialog).getByRole('switch', { name: 'Kim · lifestyle-daily-brief' })).toBeInTheDocument();
  });

  it('all crons covers each cron, whose own switches then read on and locked', async () => {
    renderList();
    const dialog = openDialog();
    await act(async () => {});
    fireEvent.click(within(dialog).getByRole('switch', { name: /All crons/ }));
    for (const name of ['Lifestyle · location-watch', 'Lifestyle · lifestyle-daily-brief']) {
      const control = within(dialog).getByRole('switch', { name });
      expect(control).toHaveAttribute('aria-checked', 'true');
      expect(control).toBeDisabled();
    }
    expect(screen.getByTitle('2 hidden. Choose what to hide')).toBeInTheDocument();
  });

  it('keeps the open session in the column while its kind is hidden', () => {
    localStorage.setItem(HIDDEN_ROWS_STORAGE_KEY, JSON.stringify({ subagents: true }));
    renderList('agent:main:subagent:scout');
    expect(screen.getByText('Scout')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide crons and subagents' })).toHaveAttribute('aria-pressed', 'true');
  });
});
