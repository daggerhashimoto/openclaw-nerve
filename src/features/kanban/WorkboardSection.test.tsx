import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { WorkboardSection } from './WorkboardSection';

vi.mock('@/lib/gatewayMethods', () => ({ fetchGatewayRoute: vi.fn() }));
const fetchRoute = vi.mocked(fetchGatewayRoute);
const card = { id: 'card/1', title: 'Review deployment', status: 'todo', agentId: 'nexus' };

beforeEach(() => {
  fetchRoute.mockReset();
  fetchRoute.mockImplementation(async (path) => Response.json({ ok: true, ...(
    path.endsWith('/boards') ? { boards: [{ id: 'ops', name: 'Operations' }, { id: 'team/2', name: 'Team Two' }] }
      : path.includes('boardId=ops') ? { cards: [card] }
        : path.includes('boardId=team%2F2') ? { cards: [{ ...card, title: 'Team handoff' }] }
          : {}
  ) }));
});

async function open() {
  const { container } = render(<WorkboardSection agents={[{ id: 'nexus', name: 'Nexus' }, { id: 'tether', name: 'Tether' }]} />);
  const details = container.querySelector('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  await screen.findByText(card.title);
}

describe('Workboard in Tasks', () => {
  it('lists cards for the selected board', async () => {
    await open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Workboard board' }), { target: { value: 'team/2' } });
    expect(await screen.findByText('Team handoff')).toBeInTheDocument();
    expect(screen.queryByText(card.title)).not.toBeInTheDocument();
    expect(fetchRoute).toHaveBeenCalledWith('/api/workboard/cards?boardId=team%2F2&limit=200', expect.anything());
  });

  it('reassigns a card and reflects the accepted owner', async () => {
    await open();
    const owner = screen.getByRole('combobox', { name: 'Owner for ' + card.title });
    fireEvent.change(owner, { target: { value: 'tether' } });
    expect(fetchRoute).toHaveBeenCalledWith('/api/workboard/cards/card%2F1/reassign', expect.objectContaining({ method: 'POST', body: '{"agentId":"tether"}' }));
    await waitFor(() => expect(owner).toHaveValue('tether'));
    expect(owner).toBeEnabled();
  });

  it('moves a card and reflects the accepted status', async () => {
    await open();
    const status = screen.getByRole('combobox', { name: 'Status for ' + card.title });
    fireEvent.change(status, { target: { value: 'review' } });
    expect(fetchRoute).toHaveBeenCalledWith('/api/workboard/cards/card%2F1/move', expect.objectContaining({ method: 'POST', body: '{"status":"review"}' }));
    await waitFor(() => expect(status).toHaveValue('review'));
    expect(status).toBeEnabled();
  });

  it('keeps the original status when a move fails', async () => {
    await open();
    fetchRoute.mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }));
    const status = screen.getByRole('combobox', { name: 'Status for ' + card.title });
    fireEvent.change(status, { target: { value: 'review' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(card.title);
    expect(status).toHaveValue('todo');
    expect(status).toBeEnabled();
  });

  it('draws linked cards as a graph and traces one chain', async () => {
    const linked = [
      { id: 'root', title: 'Ship the feature', status: 'running', agentId: 'nexus', metadata: { links: [{ type: 'child', targetCardId: 'leaf' }] } },
      { id: 'leaf', title: 'Write the tests', status: 'todo', metadata: { links: [{ type: 'parent', targetCardId: 'root' }] } },
      { id: 'side', title: 'Unrelated chore', status: 'todo', metadata: { links: [{ type: 'blocks', targetCardId: 'other' }] } },
      { id: 'other', title: 'Waiting chore', status: 'blocked', metadata: { links: [] } },
      card,
    ];
    fetchRoute.mockImplementation(async (path) => Response.json({ ok: true, ...(path.endsWith('/boards') ? { boards: [{ id: 'ops', name: 'Operations' }] } : { cards: linked }) }));
    await open();
    fireEvent.click(screen.getByRole('radio', { name: 'Graph' }));
    const graph = screen.getByRole('group', { name: 'Card graph for Operations' });
    expect(graph.querySelectorAll('.workboard-dag-edge')).toHaveLength(2);
    expect(screen.queryByText(card.title)).not.toBeInTheDocument();
    expect(screen.getByText(/4 linked cards, 1 without links not shown/)).toBeInTheDocument();
    const root = screen.getByRole('button', { name: /Ship the feature/ });
    expect(root).toHaveTextContent('Running · Nexus');
    fireEvent.click(root);
    expect(root).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Unrelated chore/ })).toHaveAttribute('data-dim');
    expect(screen.getByRole('button', { name: /Write the tests/ })).not.toHaveAttribute('data-dim');
    fireEvent.click(screen.getByRole('radio', { name: 'List' }));
    expect(await screen.findByText(card.title)).toBeInTheDocument();
  });
});
