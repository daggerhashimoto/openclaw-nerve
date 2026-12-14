import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { NightReplies } from './NightReplies';
import type { AttentionItem } from './types';

const marker = { received: 100, preview: 'Build verified', runId: 'run-2' };
const agent = 'agent:ember:main';
const markSessionRead = vi.fn();
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: [{ sessionKey: agent }, { sessionKey: 'agent:atlas:main' }],
    replyMarkers: new Map([[agent, marker], ['agent:removed:main', marker]]),
    markSessionRead,
  }),
}));
const props = {
  now: 1100, onOpen: vi.fn(), nameOf: () => 'Ember', hueFor: () => undefined,
  decisions: [], answered: new Set<string>(), prompts: new Set<string>(),
};

describe('Desk unread replies', () => {
  it('only lists visible sessions and leaves read acknowledgement to chat', () => {
    render(<NightReplies {...props} />);
    fireEvent.click(screen.getByText('Build verified'));
    expect(props.onOpen).toHaveBeenCalledWith({ type: 'session', key: agent });
    expect(markSessionRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Mark reply from Ember as read' }));
    expect(markSessionRead).toHaveBeenCalledWith(agent, marker);
  });
  it('gives a pending question precedence over its reply preview', () => {
    const view = render(<NightReplies {...props} prompts={new Set([agent])} />);
    expect(screen.queryByText('Build verified')).toBeNull();
    const question = { key: 'ask-1', kind: 'ask', detail: { sessionKey: agent } } as AttentionItem;
    view.rerender(<NightReplies {...props} decisions={[question]} />);
    expect(screen.queryByText('Build verified')).toBeNull();
    view.rerender(<NightReplies {...props} decisions={[question]} answered={new Set([question.key])} />);
    expect(screen.getByText('Build verified')).toBeVisible();
  });
});
