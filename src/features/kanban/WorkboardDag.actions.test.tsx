import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorkboardDag } from './WorkboardDag';
import type { WorkboardCard } from '../../../server/lib/workboard-client';

const card = (id: string, extra: Partial<WorkboardCard> = {}) => ({ id, title: 'Task ' + id, status: 'todo', boardId: 'b', updatedAt: 1, parentIds: [], ...extra }) as unknown as WorkboardCard;

describe('WorkboardDag actions', () => {
  it('comments on and reassigns the selected card', async () => {
    const comment = vi.fn().mockResolvedValue(undefined);
    const reassign = vi.fn().mockResolvedValue(undefined);
    render(<WorkboardDag loose boardName="Nerve" cards={[card('a', { agentId: 'forge' })]} agents={[{ id: 'forge', name: 'Forge' }, { id: 'nexus', name: 'Nexus' }]} actions={{ comment, reassign }} />);
    fireEvent.click(screen.getByRole('button', { name: /Task a/ }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'nexus' } });
    await waitFor(() => expect(reassign).toHaveBeenCalledWith('a', 'nexus'));
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'looks good' } });
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(comment).toHaveBeenCalledWith('a', 'looks good'));
    expect(await screen.findByText('Comment added')).toBeTruthy();
  });
});
