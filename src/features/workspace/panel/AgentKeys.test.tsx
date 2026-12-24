import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgentKeys } from './AgentKeys';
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

  it('shows who is picked even when that key did not fit', () => {
    renderBar(360, { picked: 'kai' });
    expect(names()).toEqual(['All agents', 'Atlas', 'Forge', 'Scout', 'Kai, and more agents']);
    expect(screen.getByRole('button', { name: 'Kai, and more agents' })).toHaveAttribute('aria-pressed', 'true');
  });
});
