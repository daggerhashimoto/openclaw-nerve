import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgentKeys } from './AgentKeys';
import { moveAgent, PanelSessions, recentAgents } from './agentOrder';
import { keysThatFit } from './keysThatFit';
import { PanelBar, PanelSearch } from './PanelParts';

describe('keysThatFit', () => {
  it.each([
    [3, Infinity, true, 3],
    // All, 36, and three keys of 28 with gaps of 4 take 132
    [3, 132, true, 3],
    [3, 131, true, 1],
    [3, 92, false, 3],
    [12, 300, true, 7],
    [12, 0, true, 0],
    [1, 0, false, 1],
  ])('%i agents in %d, with All %s: %i keys', (count, room, all, keys) => {
    expect(keysThatFit(count, room, all)).toBe(keys);
  });
});

const AGENTS = ['Atlas', 'Forge', 'Scout', 'Mira', 'Kai'].map((name) => ({ id: name.toLowerCase(), name, letters: name[0] }));

describe('agent activity', () => {
  it('takes the newest timestamp across chats, breaking ties in roster order and ignoring invalid dates', () => {
    const ordered = recentAgents(AGENTS, [
      { key: 'agent:atlas:main', updatedAt: 10 },
      { key: 'agent:forge:main', lastActivityAt: 20 },
      { key: 'agent:atlas:subagent:child', endedAt: 20 },
      { key: 'agent:scout:main', updatedAt: Infinity },
      { key: 'agent:kai:other:chat', lastActivityAt: 30 },
      { key: 'agent:kai:main', updatedAt: 1 },
    ]);
    expect(ordered.map(agent => agent.id)).toEqual(['kai', 'atlas', 'forge', 'scout', 'mira']);
  });

  it('preserves the place of an absent agent on a filtered tab', () => {
    expect(moveAgent(['forge', 'mira', 'atlas'], AGENTS.slice(0, 3), 2, 0)).toEqual(['scout', 'mira', 'atlas', 'forge']);
  });
});

function renderBar(width: number, props: Partial<React.ComponentProps<typeof AgentKeys>> = {}) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  document.documentElement.style.fontSize = '15px';
  const onPick = vi.fn();
  const view = render(
    <PanelBar style={{ paddingLeft: 0, paddingRight: 0, columnGap: 12 }}>
      <AgentKeys agents={AGENTS} picked={null} onPick={onPick} all label="Whose crons to show" {...props} />
      <PanelSearch label="Search crons" value="" onChange={() => {}} />
    </PanelBar>,
  );
  return { onPick, ...view };
}
const names = () => screen.getAllByRole('button').map((key) => key.getAttribute('aria-label'));

describe('AgentKeys', () => {
  beforeAll(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = () => {};
    Element.prototype.hasPointerCapture = () => false;
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('shows a key for everyone where there is room', async () => {
    const { onPick } = renderBar(600);
    expect(names()).toEqual(['All agents', 'Atlas', 'Forge', 'Scout', 'Mira', 'Kai']);
    expect(screen.getByRole('button', { name: 'All agents' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Forge' }));
    expect(onPick).toHaveBeenLastCalledWith('forge');
    await userEvent.click(screen.getByRole('button', { name: 'All agents' }));
    expect(onPick).toHaveBeenLastCalledWith(null);
  });

  it('puts the rest into a menu behind the last key, which leaves the search its room', async () => {
    const user = userEvent.setup();
    // 360 less 180 for the search and its gap of 12: 168 for All and four places
    const { onPick } = renderBar(360);
    expect(names()).toEqual(['All agents', 'Atlas', 'Forge', 'Scout', 'More agents']);
    await user.click(screen.getByRole('button', { name: 'More agents' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Kai' }));
    expect(onPick).toHaveBeenCalledWith('kai');
  });

  it('moves a hidden agent to the front without picking it, then restores recent activity', async () => {
    const user = userEvent.setup();
    const { onPick } = renderBar(360);
    await user.click(screen.getByRole('button', { name: 'More agents' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to front…' }));
    await user.click(screen.getByRole('menuitem', { name: 'Kai' }));
    expect(names()).toEqual(['All agents', 'Kai', 'Atlas', 'Forge', 'More agents']);
    expect(onPick).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'More agents' }));
    await user.click(screen.getByRole('menuitem', { name: 'Recent activity' }));
    expect(names()).toEqual(['All agents', 'Atlas', 'Forge', 'Scout', 'More agents']);
  });

  it('keeps keyboard order across remounts and appends new agents by activity until reset', async () => {
    const user = userEvent.setup();
    const { unmount, onPick } = renderBar(600, { agents: AGENTS.slice(0, 2) });
    screen.getByRole('button', { name: 'Forge' }).focus();
    await user.keyboard('{Alt>}{ArrowLeft}{/Alt}');
    expect(onPick).not.toHaveBeenCalled();
    expect(names()).toEqual(['All agents', 'Forge', 'Atlas', 'More agents']);
    unmount();
    render(
      <PanelSessions.Provider value={[{ key: 'agent:kai:main', updatedAt: 30 }, { key: 'agent:mira:main', updatedAt: 20 }]}>
        <PanelBar style={{ paddingLeft: 0, paddingRight: 0 }}>
          <AgentKeys agents={AGENTS} picked="forge" label="Whose files to show" onPick={onPick} />
        </PanelBar>
      </PanelSessions.Provider>,
    );
    expect(names()).toEqual(['Forge', 'Atlas', 'Kai', 'Mira', 'Scout', 'More agents']);
    await user.click(screen.getByRole('button', { name: 'More agents' }));
    await user.click(screen.getByRole('menuitem', { name: 'Recent activity' }));
    expect(names()).toEqual(['Kai', 'Mira', 'Atlas', 'Forge', 'Scout']);
    expect(screen.getByRole('button', { name: 'Forge' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows who is picked even when that key did not fit', () => {
    renderBar(360, { picked: 'kai' });
    expect(names()).toEqual(['All agents', 'Atlas', 'Forge', 'Scout', 'Kai, and more agents']);
    expect(screen.getByRole('button', { name: 'Kai, and more agents' })).toHaveAttribute('aria-pressed', 'true');
  });
});
