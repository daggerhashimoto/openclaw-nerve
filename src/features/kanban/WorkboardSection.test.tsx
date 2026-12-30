import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { WorkboardSection } from './WorkboardSection';

vi.mock('@/lib/gatewayMethods', () => ({ fetchGatewayRoute: vi.fn() }));
const fetchRoute = vi.mocked(fetchGatewayRoute);
const card = { id: 'card/1', title: 'Review deployment', status: 'todo', agentId: 'nexus' };

beforeEach(() => {
  localStorage.removeItem('nerve.workboard.triageDeps.applied');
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

  it('counts completed cards, includes them in both views when pressed, and resets the count for another board', async () => {
    const active = { ...card, metadata: { links: [{ type: 'child', targetCardId: 'done' }] } };
    const completed = { id: 'done', title: 'Publish release', status: 'done' };
    fetchRoute.mockImplementation(async (path) => Response.json({ ok: true, ...(
      path.endsWith('/boards') ? { boards: [{ id: 'ops', name: 'Operations' }, { id: 'other', name: 'Other' }] }
        : { cards: path.includes('boardId=ops') ? [active, completed] : [card] }
    ) }));
    await open();
    const done = screen.getByRole('button', { name: 'Done 1' });
    expect(done).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText(completed.title)).not.toBeInTheDocument();
    fireEvent.click(done);
    expect(done).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(completed.title)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Graph' }));
    expect(screen.getByRole('button', { name: /Publish release/ })).toBeInTheDocument();
    fireEvent.click(done);
    expect(done).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: /Publish release/ })).not.toBeInTheDocument();
    expect(screen.getByText(/No linked cards on Operations/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Workboard board' }), { target: { value: 'other' } });
    expect(await screen.findByRole('button', { name: 'Done 0' })).toBeInTheDocument();
  });

  it('clears selection when Done hides the selected card but another chain remains', async () => {
    const cards = [
      card,
      { ...card, id: 'active', title: 'Active follow-up', parents: [card.id] },
      { ...card, id: 'done', title: 'Published release', status: 'done', parents: [card.id] },
    ];
    fetchRoute.mockImplementation(async (path) => Response.json({ ok: true, ...(
      path.endsWith('/boards') ? { boards: [{ id: 'ops', name: 'Operations' }] } : { cards }
    ) }));
    await open();
    const done = screen.getByRole('button', { name: 'Done 1' });
    fireEvent.click(done);
    fireEvent.click(screen.getByRole('radio', { name: 'Graph' }));
    fireEvent.click(screen.getByRole('button', { name: /Published release/ }));
    const active = screen.getByRole('button', { name: /Active follow-up/ });
    expect(active).toHaveAttribute('data-dim');
    fireEvent.click(done);
    expect(active).not.toHaveAttribute('data-dim');
    expect(screen.getByRole('group', { name: /Card graph/ }).querySelector('[data-dim]')).toBeNull();
    fireEvent.click(done);
    expect(screen.getByRole('button', { name: /Published release/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('updates the Done count after a card moves to Done', async () => {
    await open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Status for ' + card.title }), { target: { value: 'done' } });
    const done = await screen.findByRole('button', { name: 'Done 1' });
    expect(screen.getByText('All cards on Operations are done.')).toBeInTheDocument();
    fireEvent.click(done);
    expect(screen.getByRole('combobox', { name: 'Status for ' + card.title })).toHaveValue('done');
  });

  it.each([{ total: 4 }, { nextCursor: { position: 3 } }])('never links on partial pages: %j', async (page) => {
    const cards = [card, { id: 'p', title: 'Plan: step 1', status: 'todo' }, { id: 'c', title: 'Plan: step 2', status: 'triage' }];
    fetchRoute.mockImplementation(async (path) => Response.json({ ok: true, ...(
      path.endsWith('/boards') ? { boards: [{ id: 'ops' }] } : { cards, ...page }
    ) }));
    await open();
    expect(screen.getByText('Showing the first 3 cards.')).toBeInTheDocument();
    expect(fetchRoute.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it.each(['todo', 'review'])('keeps the latest status after linking: %s', async (expected) => {
    const child = { id: 'c', title: 'Plan: step 2', status: 'triage' };
    const cards = [card, { id: 'p', title: 'Plan: step 1', status: 'todo' }, child];
    let finish!: (response: Response) => void;
    fetchRoute.mockImplementation(async (path, init) => {
      if (init?.method === 'PATCH') return new Promise<Response>((resolve) => { finish = resolve; });
      return Response.json({ ok: true, ...(path.endsWith('/boards') ? { boards: [{ id: 'ops' }] } : { cards }) });
    });
    await open();
    const status = screen.getByRole('combobox', { name: 'Status for ' + child.title });
    if (expected === 'review') {
      fireEvent.change(status, { target: { value: 'review' } });
      await waitFor(() => expect(status).toHaveValue('review'));
    }
    finish(Response.json({ ok: true, card: { ...child, status: 'todo', parents: ['p'] } }));
    await waitFor(() => expect(localStorage.getItem('nerve.workboard.triageDeps.applied')).toContain('p>c'));
    expect(status).toHaveValue(expected);
  });

  it('does not remember a successful PATCH when the child lacks the requested parent', async () => {
    const parent = { ...card, id: 'p', title: 'Plan: step 1' };
    const child = { ...card, id: 'c', title: 'Plan: step 2', status: 'triage' };
    fetchRoute.mockImplementation(async (path, init) => Response.json({ ok: true, ...(
      init?.method === 'PATCH' ? { card: { ...child, parents: ['other'] } }
        : path.endsWith('/boards') ? { boards: [{ id: 'ops' }] } : { cards: [card, parent, child] }
    ) }));
    await open();
    expect(await screen.findByRole('alert')).toHaveTextContent('did not confirm the dependency');
    expect(localStorage.getItem('nerve.workboard.triageDeps.applied')).toBeNull();
    expect(fetchRoute.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
  });

  it('serializes parent writes, preserves concurrent storage and retries failures on remount', async () => {
    const key = 'nerve.workboard.triageDeps.applied';
    const steps = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, title: 'Plan: step ' + (i + 1), status: 'triage' }));
    const writes: string[] = [];
    const pending: ((response: Response) => void)[] = [];
    fetchRoute.mockImplementation(async (path, init) => {
      if (init?.method === 'PATCH') {
        writes.push(path.split('/').pop()!);
        return new Promise<Response>((resolve) => pending.push(resolve));
      }
      return Response.json({ ok: true, ...(path.endsWith('/boards') ? { boards: [{ id: 'ops' }] } : { cards: [card, ...steps] }) });
    });
    await open();
    await waitFor(() => expect(writes).toEqual(['b']));
    localStorage.setItem(key, JSON.stringify(['other>board']));
    pending.shift()!(Response.json({ ok: true, card: { ...steps[1], parents: ['a'] } }));
    await waitFor(() => expect(writes).toEqual(['b', 'c']));
    pending.shift()!(Response.json({ ok: false }, { status: 503 }));
    await waitFor(() => expect(writes).toEqual(['b', 'c', 'd']));
    pending.shift()!(Response.json({ ok: true, card: { ...steps[3], parents: ['c'] } }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['other>board', 'a>b', 'c>d']));
    cleanup();
    await open();
    await waitFor(() => expect(writes).toEqual(['b', 'c', 'd', 'c']));
    pending.shift()!(Response.json({ ok: true, card: { ...steps[2], parents: ['b'] } }));
    await waitFor(() => expect(localStorage.getItem(key)).toContain('b>c'));
  });

  it('keeps inferred triage parent writes when Done is hidden', async () => {
    const parent = { ...card, id: 'parent', title: 'Release plan: step 1' };
    const child = { ...card, id: 'child', title: 'Release plan: step 2', status: 'triage' };
    const completed = { ...card, id: 'complete', title: 'Previous release', status: 'done' };
    fetchRoute.mockImplementation(async (path) => Response.json({ ok: true, ...(
      path.endsWith('/boards') ? { boards: [{ id: 'ops', name: 'Operations' }] }
        : path.includes('boardId=ops') ? { cards: [card, parent, child, completed] }
          : { card: { ...child, metadata: { links: [{ type: 'parent', targetCardId: parent.id }] } } }
    ) }));
    await open();
    expect(screen.getByRole('button', { name: 'Done 1' })).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledWith('/api/workboard/cards/child', expect.objectContaining({
      method: 'PATCH', body: '{"parents":["parent"]}',
    })));
    fireEvent.click(screen.getByRole('radio', { name: 'Graph' }));
    const graph = await screen.findByRole('group', { name: 'Card graph for Operations' });
    expect(graph.querySelectorAll('.workboard-dag-edge:not([data-hint])')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Release plan: step 2/ })).toBeInTheDocument();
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
