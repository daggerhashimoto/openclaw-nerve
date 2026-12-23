import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem } from '../types';
import { NewReplies } from './NewReplies';
import { InDesk } from './InDesk';
import { testEnv } from './testEnv';

const marker = { received: 100, preview: 'Build verified', runId: 'run-2' };
const FORGE = 'agent:forge:main';
const markSessionRead = vi.fn();
const session = vi.fn();
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => session() }));

const props = { now: 1100, decisions: [], answered: new Set<string>(), prompts: new Set<string>() };

beforeEach(() => {
  markSessionRead.mockReset();
  session.mockReturnValue({
    sessions: [{ sessionKey: FORGE }, { sessionKey: 'agent:scout:main' }],
    replyMarkers: new Map([[FORGE, marker], ['agent:removed:main', marker]]),
    markSessionRead,
  });
});

describe('new replies', () => {
  it('lists the chats that are in the list, opens one beside, and leaves it unread until it was read', () => {
    const env = testEnv();
    render(<InDesk env={env}><NewReplies {...props} /></InDesk>);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(screen.getByText('Build verified'));
    expect(env.showChat).toHaveBeenCalledWith(FORGE);
    expect(markSessionRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Mark the reply from Forge as read' }));
    expect(markSessionRead).toHaveBeenCalledWith(FORGE, marker);
  });

  it('leaves out a chat that stands above with its question, until that is answered', () => {
    const show = (over: Partial<typeof props>) => <InDesk><NewReplies {...props} {...over} /></InDesk>;
    const view = render(show({ prompts: new Set([FORGE]) }));
    expect(screen.queryByText('Build verified')).toBeNull();
    const question = { key: 'ask-1', kind: 'ask', detail: { sessionKey: FORGE } } as AttentionItem;
    view.rerender(show({ decisions: [question] as never }));
    expect(screen.queryByText('Build verified')).toBeNull();
    view.rerender(show({ decisions: [question] as never, answered: new Set([question.key]) }));
    expect(screen.getByText('Build verified')).toBeVisible();
  });

  it('shows the three latest first, and the others on request', () => {
    const keys = [1, 2, 3, 4, 5].map((n) => `agent:a${n}:main`);
    session.mockReturnValue({
      sessions: keys.map((sessionKey) => ({ sessionKey })),
      replyMarkers: new Map(keys.map((key, i) => [key, { received: 100 + i, preview: `Reply ${i + 1}` }])),
      markSessionRead,
    });
    render(<InDesk><NewReplies {...props} /></InDesk>);
    expect(screen.getAllByText(/^Reply \d$/).map((el) => el.textContent)).toEqual(['Reply 5', 'Reply 4', 'Reply 3']);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 5' }));
    expect(screen.getAllByText(/^Reply \d$/)).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });
});
