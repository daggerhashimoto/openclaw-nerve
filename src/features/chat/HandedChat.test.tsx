/** Tests for the card of a chat this one started. */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentIdentityProvider } from '@/features/identity/agentIdentity';
import type { ProgressCard } from '@/features/progress/cardModel';
import { HandedChat } from './HandedChat';
import { TranscriptEnvProvider } from './transcript/env';

const KEY = 'agent:forge:subagent:one';
const { world } = vi.hoisted(() => ({ world: { sessions: [] as unknown[], card: null as unknown, busy: false } }));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: world.sessions, busyState: world.busy ? { 'agent:forge:subagent:one': true } : {}, agentStatus: {} }),
}));
vi.mock('@/features/progress/useProgressCard', () => ({ useProgressCard: () => ({ card: world.card }) }));

const card = (...statuses: ('completed' | 'in_progress' | 'pending')[]) => ({
  steps: statuses.map((status, i) => ({ step: `Step ${i + 1}`, status })), updatedAt: 1,
}) as unknown as ProgressCard;

function show(onOpen = vi.fn()) {
  render(
    <TranscriptEnvProvider value={{ agentName: 'Ada', describeParty: () => ({ name: 'Bo', listed: true }) as never }}>
      <AgentIdentityProvider value={{ forge: { emoji: '🔨' } }}>
        <HandedChat sessionKey={KEY} agentId="main" title="Count the files" onOpen={onOpen} />
      </AgentIdentityProvider>
    </TranscriptEnvProvider>,
  );
  return onOpen;
}

describe('HandedChat', () => {
  beforeEach(() => { Object.assign(world, { sessions: [{ sessionKey: KEY }], card: null, busy: false }); });

  it('names the agent and the task, tells the step it is at, and opens the chat', () => {
    Object.assign(world, { busy: true, card: card('completed', 'in_progress', 'pending') });
    const onOpen = show();
    expect(screen.getByText('🔨')).toBeInTheDocument();
    expect(screen.getByText('Count the files')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Count the files, Bo works on it, .*Step 2/ }));
    expect(onOpen).toHaveBeenCalledWith(KEY);
  });

  it('says that a plan is done once its chat rests', () => {
    world.card = card('completed', 'completed');
    show();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('keeps its name when the chat is gone, and opens nothing', () => {
    world.sessions = [];
    show();
    expect(screen.getByText('Count the files')).toBeInTheDocument();
    expect(screen.getByRole('button')).toBeDisabled();
  });
});
