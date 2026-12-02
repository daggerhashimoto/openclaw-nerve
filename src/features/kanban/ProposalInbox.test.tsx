import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ProposalInbox } from './ProposalInbox';
import type { KanbanProposal } from './hooks/useProposals';

function update(id: string, payload: Record<string, unknown>): KanbanProposal {
  return {
    id,
    type: 'update',
    payload,
    proposedBy: 'agent:designer',
    proposedAt: Date.now(),
    status: 'pending',
    version: 1,
  };
}

const slug = 'fix-login-redirect';

describe('ProposalInbox update proposals', () => {
  it('names the task by its title and lists each field with its new value', () => {
    render(
      <ProposalInbox
        proposals={[update('p-1', { id: slug, status: 'done', result: 'Shipped the fix', labels: ['bug', 'auth'] })]}
        taskTitles={{ [slug]: 'Fix the login redirect' }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByText('Fix the login redirect')).toBeInTheDocument();
    expect(screen.getByText('status:').parentElement).toHaveTextContent('status: done');
    expect(screen.getByText('result:').parentElement).toHaveTextContent('result: Shipped the fix');
    expect(screen.getByText('labels:').parentElement).toHaveTextContent('labels: bug, auth');
  });

  it('shows the whole task id, not a cut one, when the board does not hold the task', () => {
    render(
      <ProposalInbox
        proposals={[update('p-1', { id: slug, priority: 'high' })]}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByText(slug)).toBeInTheDocument();
    expect(screen.queryByText('fix-logi')).not.toBeInTheDocument();
  });
});

describe('ProposalInbox answer errors', () => {
  it('shows why Approve failed on the row and lets the operator press it again', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn().mockRejectedValueOnce(new Error(`Referenced task not found: ${slug}`)).mockResolvedValue(undefined);
    render(
      <ProposalInbox
        proposals={[update('p-1', { id: slug, status: 'done' })]}
        onApprove={onApprove}
        onReject={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Approve proposal' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(`Referenced task not found: ${slug}`);
    expect(onApprove).toHaveBeenCalledWith('p-1');
    expect(screen.getByRole('button', { name: 'Approve proposal' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reject proposal' })).toBeEnabled();

    // The next try clears the old message
    await user.click(screen.getByRole('button', { name: 'Approve proposal' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(onApprove).toHaveBeenCalledTimes(2);
  });

  it('shows why Reject failed on the row', async () => {
    const user = userEvent.setup();
    const onReject = vi.fn().mockRejectedValue(new Error('HTTP 500'));
    render(
      <ProposalInbox
        proposals={[{ ...update('p-1', { id: slug }), type: 'create', payload: { title: 'Alpha' } }]}
        onApprove={vi.fn()}
        onReject={onReject}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Reject proposal' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500');
  });
});
