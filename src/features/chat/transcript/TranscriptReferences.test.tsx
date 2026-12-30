import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { resetSkills } from '@/features/workspace/hooks/useSkills';
import { Reading } from './Reading';
import { TranscriptReferences } from './TranscriptReferences';

const AGENTS = [{ id: 'ada', name: 'Ada', letters: 'A' }];
const READY = { description: '', emoji: '', eligible: true, disabled: false, blockedByAllowlist: false };
const catalog = vi.fn();

beforeAll(async () => {
  // The lazy renderer, so that the first test does not wait for it
  await import('@/features/markdown/MarkdownRenderer');
});

beforeEach(() => {
  resetSkills();
  catalog.mockReset().mockImplementation(async () => Response.json({ ok: true, skills: [
    { ...READY, name: 'review-pr' }, { ...READY, name: 'off', disabled: true },
    { ...READY, name: 'kept-back', blockedByAllowlist: true }, { ...READY, name: 'missing', eligible: false },
  ] }));
  vi.stubGlobal('fetch', catalog);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetSkills();
});

const chat = (agentId: string | undefined, ...texts: string[]) => (
  <TranscriptReferences agents={AGENTS} agentId={agentId}>
    {texts.map((text) => <Reading key={text} text={text} />)}
  </TranscriptReferences>
);

it('reads no skills for a chat that names none', async () => {
  const { container } = render(chat('main', 'Ask @Ada about the $5'));
  await waitFor(() => expect(container.querySelector('.md-chip-agent')).toHaveTextContent('@Ada'));
  expect(catalog).not.toHaveBeenCalled();
});

it('reads the skills of the chat’s agent once for all its messages, and draws only those that work', async () => {
  const { container } = render(chat('main', 'Use $review-pr', 'and $review-pr again', 'not $off, $kept-back or $missing'));
  await waitFor(() => expect(container.querySelectorAll('.md-chip-skill')).toHaveLength(2));
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(String(catalog.mock.calls[0][0])).toBe('/api/skills?agentId=main');
  expect(screen.getByText(/not \$off/)).toBeInTheDocument();
});

it('reads them again for another agent, and not at all without one', async () => {
  const { container, rerender } = render(chat(undefined, 'Use $review-pr'));
  await waitFor(() => expect(container.querySelector('p')).not.toBeNull());
  expect(catalog).not.toHaveBeenCalled();
  rerender(chat('ada', 'Use $review-pr'));
  await waitFor(() => expect(container.querySelector('.md-chip-skill')).not.toBeNull());
  expect(String(catalog.mock.calls[0][0])).toBe('/api/skills?agentId=ada');
});
