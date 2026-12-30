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

async function open(expected = card.title) {
  const { container } = render(<WorkboardSection agents={[{ id: 'nexus', name: 'Nexus' }, { id: 'tether', name: 'Tether' }]} />);
  const details = container.querySelector('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  await screen.findByText(expected);
  return details;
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

  it('waits for an outstanding move before rereading a revisited board', async () => {
    await open();
    let finish!: (response: Response) => void;
    fetchRoute.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText('Status for ' + card.title), { target: { value: 'review' } });
    const board = screen.getByLabelText('Workboard board');
    fireEvent.change(board, { target: { value: 'team/2' } });
    await screen.findByText('Team handoff');
    fireEvent.change(board, { target: { value: 'ops' } });
    expect(fetchRoute.mock.calls.filter(([path]) => path.includes('boardId=ops'))).toHaveLength(1);
    fetchRoute.mockResolvedValueOnce(Response.json({ ok: true, cards: [{ ...card, status: 'review' }] }));
    finish(Response.json({ ok: true }));
    expect(await screen.findByLabelText('Status for ' + card.title)).toHaveValue('review');
  });

  it('waits for an outstanding move across collapse and reopen', async () => {
    const details = await open();
    let finish!: (response: Response) => void;
    fetchRoute.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText('Status for ' + card.title), { target: { value: 'review' } });
    details.open = false;
    fireEvent(details, new Event('toggle'));
    expect(screen.queryByText(card.title)).not.toBeInTheDocument();
    details.open = true;
    fireEvent(details, new Event('toggle'));
    await screen.findByLabelText('Workboard board');
    expect(fetchRoute.mock.calls.filter(([path]) => path.includes('boardId=ops'))).toHaveLength(1);
    fetchRoute.mockResolvedValueOnce(Response.json({ ok: true, cards: [{ ...card, status: 'review' }] }));
    finish(Response.json({ ok: true }));
    expect(await screen.findByLabelText('Status for ' + card.title)).toHaveValue('review');
  });

  it('loads more from an empty filtered page', async () => {
    fetchRoute.mockResolvedValueOnce(Response.json({ ok: true, boards: [{ id: 'ops' }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [], nextCursor: { id: 'x' } }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [card] }));
    await open('Load more cards');
    fireEvent.click(screen.getByText('Load more cards'));
    expect(await screen.findByText(card.title)).toBeInTheDocument();
    expect(screen.queryByText('Load more cards')).not.toBeInTheDocument();
  });

  it('restarts from page one when revisions differ', async () => {
    fetchRoute.mockResolvedValueOnce(Response.json({ ok: true, boards: [{ id: 'ops' }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [card], revision: 1, nextCursor: { id: 'x' } }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [card], revision: 2 }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [{ ...card, title: 'Refreshed' }], revision: 2 }));
    await open();
    fireEvent.click(screen.getByText('Load more cards'));
    expect(await screen.findByText('Refreshed')).toBeInTheDocument();
    expect(screen.queryByText(card.title)).not.toBeInTheDocument();
  });

  it('merges overlapping pages without revisions by card id', async () => {
    fetchRoute.mockResolvedValueOnce(Response.json({ ok: true, boards: [{ id: 'ops' }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [card], nextCursor: { id: 'x' } }))
      .mockResolvedValueOnce(Response.json({ ok: true, cards: [card, { ...card, id: 'b', title: 'Another' }] }));
    await open();
    fireEvent.click(screen.getByText('Load more cards'));
    await screen.findByText('Another');
    expect(screen.getAllByText(card.title)).toHaveLength(1);
  });

  it('loads the next page with the returned cursor and appends its cards', async () => {
    fetchRoute.mockImplementation(async (path) => {
      if (path.endsWith('/boards')) return Response.json({ ok: true, boards: [{ id: 'ops', name: 'Operations' }] });
      if (path.includes('after=')) return Response.json({ ok: true, cards: [{ ...card, id: 'card/2', title: 'Next page card' }] });
      return Response.json({ ok: true, cards: [card], nextCursor: { position: 0, createdAt: 1, id: 'card/1' } });
    });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Load more cards' }));
    expect(await screen.findByText('Next page card')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more cards' })).not.toBeInTheDocument();
    expect(screen.getByText(card.title)).toBeInTheDocument();
    expect(fetchRoute).toHaveBeenCalledWith(
      '/api/workboard/cards?boardId=ops&limit=200&after=%7B%22position%22%3A0%2C%22createdAt%22%3A1%2C%22id%22%3A%22card%2F1%22%7D',
      undefined,
    );
  });
});
