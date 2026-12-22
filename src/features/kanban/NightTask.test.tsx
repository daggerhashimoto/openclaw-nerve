import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NightTask } from './NightTask';
import type { KanbanTask } from './types';

const session = vi.hoisted(() => ({ agentStatus: {} as Record<string, unknown> }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => session }));

it('says that a task’s run waits for its model, with the time left', () => {
  const message = 'Provider temporarily unavailable. Retrying in 90s (6/8).';
  session.agentStatus = { 'agent:ben:subagent:one': { status: 'THINKING', since: 0, retry: { message, retryAt: Date.now() + 30_000 } } };
  const task = {
    id: 't', title: 'Fix the build', status: 'in-progress', priority: 'normal', labels: [],
    run: { status: 'running', sessionKey: 'root', childSessionKey: 'agent:ben:subagent:one', startedAt: 1 },
  } as unknown as KanbanTask;
  render(<NightTask task={task} elapsed={null} />);
  expect(screen.getByText('Retrying in 30s (6/8).')).toBeInTheDocument();
  expect(screen.getByTitle(message)).toHaveClass('night-task-step');
});
