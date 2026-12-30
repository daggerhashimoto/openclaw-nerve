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

  it('lists cards and applies status, owner and archived filters locally', async () => {
    gatewayRpcCallMock.mockResolvedValue({ cards: [
      { id: 'c1', title: 'Card', status: 'todo', agentId: 'nexus' },
      { id: 'c2', title: 'Other owner', status: 'todo', agentId: 'tether' },
      { id: 'c3', title: 'Archived', status: 'todo', agentId: 'nexus', archivedAt: 10 },
    ], total: 3 });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards?boardId=default&status=todo&agentId=nexus');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      cards: [{ id: 'c1', title: 'Card', status: 'todo', agentId: 'nexus' }],
    });
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.list', { boardId: 'default' }, expect.any(Number));
  });

  it('continues after the scan budget even when every card was archived', async () => {
    for (let position = 1; position <= 50; position++) {
      const nextCursor = { id: String(position), position, createdAt: 10 };
      gatewayRpcCallMock.mockResolvedValueOnce({ cards: [{ ...nextCursor, title: 'Old', status: 'done', archivedAt: 20 }], nextCursor });
    }
    const active = { id: 'active', title: 'Active', status: 'todo' };
    gatewayRpcCallMock.mockResolvedValueOnce({ cards: [active] });
    const app = await buildApp();
    const first = await app.request('/api/workboard/cards');
    const after = { id: '50', position: 50, createdAt: 10 };
    await expect(first.json()).resolves.toEqual({ ok: true, cards: [], nextCursor: after });
    expect(gatewayRpcCallMock).toHaveBeenCalledTimes(50);
    const second = await app.request('/api/workboard/cards?after=' + encodeURIComponent(JSON.stringify(after)));
    await expect(second.json()).resolves.toEqual({ ok: true, cards: [active] });
    expect(gatewayRpcCallMock).toHaveBeenLastCalledWith('workboard.cards.list', { after }, expect.any(Number));
  });

  it('hides metadata archives unless explicitly included', async () => {
    const archived = { id: 'old', title: 'Old', status: 'done', metadata: { archivedAt: 10 } };
    gatewayRpcCallMock.mockResolvedValue({ cards: [archived] });
    const app = await buildApp();
    const normal = await app.request('/api/workboard/cards');
    await expect(normal.json()).resolves.toEqual({ ok: true, cards: [] });
    const all = await app.request('/api/workboard/cards?includeArchived=true');
    await expect(all.json()).resolves.toEqual({ ok: true, cards: [archived] });
  });

  it('resumes locally when an older Gateway ignores after', async () => {
    const cards = Array.from({ length: 201 }, (_, position) => ({
      id: String(position), title: 'Card', status: 'todo', position, createdAt: 100,
    }));
    gatewayRpcCallMock.mockResolvedValue({ cards });
    const app = await buildApp();
    const first = await app.request('/api/workboard/cards?limit=200');
    const { nextCursor } = await first.json();
    const second = await app.request('/api/workboard/cards?limit=200&after=' + encodeURIComponent(JSON.stringify(nextCursor)));
    await expect(second.json()).resolves.toEqual({ ok: true, cards: [cards[200]] });
  });

  it('replays a page locally when the boundary card lacks sort fields', async () => {
    const cards = ['a', 'b'].map((id) => ({ id, title: id, status: 'todo' }));
    gatewayRpcCallMock.mockResolvedValue({ cards });
    const app = await buildApp();
    const first = await app.request('/api/workboard/cards?limit=1');
    const { nextCursor } = await first.json();
    const second = await app.request('/api/workboard/cards?limit=1&after=' + encodeURIComponent(JSON.stringify(nextCursor)));
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ ok: true, cards: [cards[1]] });
    expect(gatewayRpcCallMock).toHaveBeenLastCalledWith('workboard.cards.list', {}, expect.any(Number));
  });

  it('retains the Gateway page boundary when replaying a later page', async () => {
    const cards = ['a', 'b', 'c'].map((id) => ({ id, title: id, status: 'todo' }));
    const after = { id: 'a', position: 0, createdAt: 10 };
    gatewayRpcCallMock.mockResolvedValueOnce({ cards: cards.slice(0, 1), nextCursor: after })
      .mockResolvedValue({ cards: cards.slice(1) });
    const app = await buildApp();
    const first = await app.request('/api/workboard/cards?limit=2');
    const { nextCursor } = await first.json();
    const second = await app.request('/api/workboard/cards?limit=2&after=' + encodeURIComponent(JSON.stringify(nextCursor)));
    await expect(second.json()).resolves.toEqual({ ok: true, cards: [cards[2]] });
    expect(gatewayRpcCallMock).toHaveBeenLastCalledWith('workboard.cards.list', { after }, expect.any(Number));
  });

  it('bounds the page with limit and returns a resume cursor', async () => {
    gatewayRpcCallMock.mockResolvedValue({ cards: [
      { id: 'c1', title: 'One', status: 'todo', position: 1, createdAt: 100 },
      { id: 'c2', title: 'Two', status: 'todo', position: 2, createdAt: 200 },
    ] });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards?boardId=default&limit=1');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      cards: [{ id: 'c1', title: 'One', status: 'todo', position: 1, createdAt: 100 }],
      nextCursor: { position: 1, createdAt: 100, id: 'c1' },
    });
  });

  it('forwards after to the Gateway and rejects an invalid cursor', async () => {
    gatewayRpcCallMock.mockResolvedValue({ cards: [] });
    const app = await buildApp();
    const cursor = encodeURIComponent(JSON.stringify({ position: 1, createdAt: 100, id: 'c1' }));
    const res = await app.request('/api/workboard/cards?after=' + cursor);
    expect(res.status).toBe(200);
    expect(gatewayRpcCallMock).toHaveBeenCalledWith('workboard.cards.list', {
      after: { position: 1, createdAt: 100, id: 'c1' },
    }, expect.any(Number));
    const bad = await app.request('/api/workboard/cards?after=not-json');
    expect(bad.status).toBe(400);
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

  it('rejects a cross-board move instead of reporting a move that did not happen', async () => {
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards/c1/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ready', boardId: 'other' }),
    });
    expect(res.status).toBe(400);
    expect(gatewayRpcCallMock).not.toHaveBeenCalled();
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
