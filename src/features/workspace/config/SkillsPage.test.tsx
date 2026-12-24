import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Skill, useSkills } from '../hooks/useSkills';
import { SkillsPage } from './SkillsPage';

const skill = (name: string, rest: Partial<Skill> = {}): Skill => ({
  name, description: `What ${name} does`, emoji: '', eligible: true, disabled: false, blockedByAllowlist: false, source: 'openclaw-bundled', bundled: true, ...rest,
});
const readAgain = vi.fn();
const onBack = vi.fn();
const list = (skills: Skill[], rest: Partial<ReturnType<typeof useSkills>> = {}): ReturnType<typeof useSkills> => ({
  skills, known: true, isLoading: false, error: null, refresh: vi.fn(), readAgain, unavailable: false, ...rest,
});
const SKILLS = [
  skill('calendar'),
  skill('pdf', { homepage: 'https://example.com/pdf' }),
  skill('video', { eligible: false, missing: { bins: ['ffmpeg'], env: ['VIDEO_KEY'] } }),
];
const page = (skills: ReturnType<typeof useSkills>) => <SkillsPage agentName="Atlas" skills={skills} onBack={onBack} />;

describe('SkillsPage', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('counts what is ready and what needs help, with every reason on its own line', () => {
    render(page(list(SKILLS)));
    expect(screen.getByRole('heading', { name: 'Two skills are ready for Atlas' })).toBeInTheDocument();
    expect(screen.getByText('One more would work with a little help.')).toBeInTheDocument();
    const stuck = screen.getByRole('button', { name: /^video/ });
    expect(within(stuck).getByText('ffmpeg is not installed')).toBeInTheDocument();
    expect(within(stuck).getByText('VIDEO_KEY is not set')).toBeInTheDocument();
    expect(readAgain).toHaveBeenCalledTimes(1);
  });

  it.each([
    [[skill('pdf')], 'One skill is ready for Atlas', null],
    [[SKILLS[2]], 'No skill is ready for Atlas', 'One would work with a little help.'],
    [[], 'Atlas has no skills yet', null],
  ])('says what there is: %#', (skills, title, note) => {
    render(page(list(skills)));
    const heading = screen.getByRole('heading', { name: title });
    if (note) expect(screen.getByText(note)).toBeInTheDocument();
    else expect(heading.nextElementSibling).toBeNull();
  });

  it('opens one row at a time, with its source, what it needs and a link when it has one', async () => {
    render(page(list(SKILLS)));
    await userEvent.click(screen.getByRole('button', { name: /^pdf/ }));
    expect(screen.getByText('Bundled with OpenClaw')).toBeInTheDocument();
    expect(screen.queryByText('Needs')).toBeNull();
    expect(screen.getByRole('link', { name: 'Read more about pdf' })).toHaveAttribute('href', 'https://example.com/pdf');
    await userEvent.click(screen.getByRole('button', { name: /^video/ }));
    expect(screen.getByRole('button', { name: /^pdf/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getAllByRole('definition').map((need) => need.textContent)).toEqual([
      'Bundled with OpenClaw', 'ffmpeg on the machine the gateway runs on.', 'VIDEO_KEY in the environment.',
    ]);
    await userEvent.click(screen.getByRole('button', { name: /^video/ }));
    expect(screen.queryByRole('definition')).toBeNull();
  });

  it('searches the name, what it does and the reason, and says when nothing matches', async () => {
    render(page(list(SKILLS)));
    const search = screen.getByRole('searchbox', { name: 'Search skills' });
    await userEvent.type(search, 'ffmpeg');
    expect(screen.queryByRole('button', { name: /^pdf/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^video/ })).toBeInTheDocument();
    await userEvent.type(search, ' banana');
    expect(screen.getByRole('heading', { name: 'No skill matches' })).toBeInTheDocument();
    // The first Escape empties the search, the next one leaves
    await userEvent.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(onBack).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('keeps the old list while a new one is read, and when that fails', async () => {
    const { rerender } = render(page(list(SKILLS, { isLoading: true })));
    expect(screen.getByRole('button', { name: /^pdf/ })).toBeInTheDocument();
    rerender(page(list(SKILLS, { error: 'openclaw skills list timed out after 15 seconds' })));
    expect(screen.getByText(/Could not refresh\. The gateway took longer than 15 seconds to answer\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^pdf/ })).toBeInTheDocument();
  });

  it('says why when there is no list to show', () => {
    const { rerender } = render(page(list([], { known: false, error: 'Failed to fetch skills' })));
    expect(screen.getByRole('heading', { name: 'The skills did not load' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    rerender(page(list([], { known: false, unavailable: true })));
    expect(screen.getByRole('heading', { name: 'Skills are not available here' })).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});
