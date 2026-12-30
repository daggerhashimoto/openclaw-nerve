import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const gatewayRpcCallMock = vi.fn();
const gatewayLacksMethodMock = vi.fn();

class MockGatewayMethodUnsupportedError extends Error {
  constructor(method: string) {
    super(`Gateway does not take method: ${method}`);
    this.name = 'GatewayMethodUnsupportedError';
  }
}

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => gatewayRpcCallMock(...args),
  gatewayLacksMethod: (...args: unknown[]) => gatewayLacksMethodMock(...args),
  GatewayMethodUnsupportedError: MockGatewayMethodUnsupportedError,
}));

describe('workboard routes', () => {
  beforeEach(() => {
    gatewayRpcCallMock.mockReset();
    gatewayLacksMethodMock.mockReset();
    gatewayLacksMethodMock.mockReturnValue(false);
  });

  async function buildApp() {
    vi.resetModules();
    const mod = await import('./workboard.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  it('lists boards through workboard.boards.list', async () => {
    gatewayRpcCallMock.mockResolvedValue({ boards: [{ id: 'default', name: 'Default' }] });
    const app = await buildApp();
    const res = await app.request('/api/workboard/boards');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, boards: [{ id: 'default', name: 'Default' }] });
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.boards.list', {}, expect.any(Number));
  });

  it('lists cards with board, status, owner and paging filters', async () => {
    const match = { id: 'c1', title: 'Card', status: 'todo', agentId: 'nexus', archivedAt: 1 };
    gatewayRpcCallMock.mockResolvedValue({ cards: [match, { ...match, status: 'done' }, { ...match, agentId: 'other' }], total: 3, nextCursor: { position: 1 } });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards?boardId=default&status=todo&agentId=nexus&limit=25&includeArchived=true');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      cards: [match],
      total: 3,
      nextCursor: { position: 1 },
    });
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.list', {
      boardId: 'default', status: 'todo', agentId: 'nexus', includeArchived: true, limit: 25,
    }, expect.any(Number));
  });

  it('keeps the cursor on empty filtered pages and refuses unsafe truncation', async () => {
    const app = await buildApp();
    const nextCursor = { position: 3 };
    gatewayRpcCallMock.mockResolvedValue({ cards: [
      { status: 'triage', archivedAt: 1 }, { status: 'todo' }, { status: 'done' },
    ], nextCursor });
    const empty = await app.request('/api/workboard/cards?status=triage');
    expect(await empty.json()).toEqual({ ok: true, cards: [], nextCursor });
    expect((await app.request('/api/workboard/cards?limit=1')).status).toBe(422);
  });

  it('refuses a mixed patch before writing fields when links are unavailable', async () => {
    gatewayLacksMethodMock.mockImplementation((method) => method === 'workboard.cards.linkDependency');
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'New', parents: ['p'] }),
    });
    expect(res.status).toBe(501);
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
  });

  it('forwards a JSON cursor and rejects malformed cursors before RPC', async () => {
    const app = await buildApp();
    const after = { position: 2, createdAt: 123, id: 'a+b' };
    gatewayRpcCallMock.mockResolvedValue({ cards: [] });
    for (const invalid of ['bad', 'null', '[]']) {
      expect((await app.request('/api/workboard/cards?after=' + invalid)).status).toBe(400);
    }
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
    const res = await app.request('/api/workboard/cards?limit=1&after=' + encodeURIComponent(JSON.stringify(after)));
    expect(res.status).toBe(200);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.list', { limit: 1, after }, expect.any(Number));
  });

  it('rejects an unknown status with the allowed list', async () => {
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards?status=nonsense');
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; allowed: string[] };
    expect(body.error).toBe('invalid_request');
    expect(body.allowed).toContain('todo');
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
  });

  it('creates a card through workboard.cards.create', async () => {
    gatewayRpcCallMock.mockResolvedValue({ card: { id: 'c9', title: 'New', status: 'todo' } });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'New', status: 'todo', agentId: 'nexus' }),
    });
    expect(res.status).toBe(201);
    await expect(res.json()).resolves.toEqual({ ok: true, card: { id: 'c9', title: 'New', status: 'todo' } });
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.create', { title: 'New', status: 'todo', agentId: 'nexus' }, expect.any(Number));
  });

  it('rejects a create with no title', async () => {
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'todo' }),
    });
    expect(res.status).toBe(400);
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
  });

  it('patches a card through workboard.cards.update', async () => {
    gatewayRpcCallMock.mockResolvedValue({ card: { id: 'c1', title: 'Renamed', status: 'todo' } });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    });
    expect(res.status).toBe(200);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.update', { id: 'c1', patch: { title: 'Renamed' } }, expect.any(Number));
  });

  it('links parents through the dependency RPC instead of the field update', async () => {
    const card = { id: 'c1', metadata: { links: [{ type: 'parent', targetCardId: 'p' }] } };
    gatewayRpcCallMock.mockResolvedValue({ card });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parents: ['p'] }),
    });
    expect(await res.json()).toEqual({ ok: true, card });
    expect(gatewayRpcCallMock).toHaveBeenCalledTimes(1);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.linkDependency', { parentId: 'p', childId: 'c1' }, expect.any(Number));
  });

  it('rejects an empty patch', async () => {
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
  });

  it('moves a card through workboard.cards.move', async () => {
    gatewayRpcCallMock.mockResolvedValue({ card: { id: 'c1', title: 'Card', status: 'ready' } });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ready' }),
    });
    expect(res.status).toBe(200);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.move', { id: 'c1', status: 'ready' }, expect.any(Number));
  });

  it('reassigns a card by patching its owner', async () => {
    gatewayRpcCallMock.mockResolvedValue({ card: { id: 'c1', title: 'Card', status: 'todo', agentId: 'nexus' } });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1/reassign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'nexus' }),
    });
    expect(res.status).toBe(200);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.update', { id: 'c1', patch: { agentId: 'nexus' } }, expect.any(Number));
  });

  it('comments on a card through workboard.cards.comment', async () => {
    gatewayRpcCallMock.mockResolvedValue({ ok: true });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1/comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Looks good' }),
    });
    expect(res.status).toBe(200);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.comment', { id: 'c1', body: 'Looks good' }, expect.any(Number));
  });

  it('answers a read with gateway_unsupported 200 when the Gateway has no Workboard', async () => {
    gatewayRpcCallMock.mockRejectedValue(new MockGatewayMethodUnsupportedError('workboard.cards.list'));
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards');
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; code: string; missing: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('gateway_unsupported');
    expect(body.missing).toBe('workboard.cards.list');
  });

  it('answers an action with gateway_unsupported 501 when the Gateway has no Workboard', async () => {
    gatewayLacksMethodMock.mockReturnValue(true);
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ready' }),
    });
    expect(res.status).toBe(501);
    const body = await res.json() as { code: string; missing: string };
    expect(body.code).toBe('gateway_unsupported');
    expect(body.missing).toBe('workboard.cards.move');
  });
});
