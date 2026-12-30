import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { errorHandler } from '../middleware/error-handler.js';

const gatewayRpcCallMock = vi.fn();
const gatewayLacksMethodMock = vi.fn();

const {
  GatewayMethodUnsupportedError, GatewayRpcClosedError, GatewayRpcResponseError, GatewayRpcTransportError,
} = await vi.importActual<typeof import('../lib/gateway-rpc.js')>('../lib/gateway-rpc.js');

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: (...args: unknown[]) => gatewayRpcCallMock(...args),
  gatewayLacksMethod: (...args: unknown[]) => gatewayLacksMethodMock(...args),
  GatewayMethodUnsupportedError,
  GatewayRpcResponseError,
  GatewayRpcTransportError,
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
    app.onError(errorHandler);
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

  it('hands back the cursor when a sparse filter uses up its pages', async () => {
    let page = 0;
    gatewayRpcCallMock.mockImplementation(async () => {
      page += 1;
      return { cards: [{ id: `c${page}`, title: 'Other', status: 'done' }], nextCursor: { position: page, createdAt: 1, id: `c${page}` } };
    });
    const app = await buildApp();
    const res = await app.request('/api/workboard/cards?status=review');
    await expect(res.json()).resolves.toEqual({ ok: true, cards: [], nextCursor: { position: page, createdAt: 1, id: `c${page}` } });
    expect(gatewayRpcCallMock).toHaveBeenLastCalledWith('workboard.cards.list', { after: { position: page - 1, createdAt: 1, id: `c${page - 1}` } }, expect.any(Number));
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
    gatewayRpcCallMock.mockRejectedValue(new GatewayMethodUnsupportedError('workboard.cards.list'));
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

  describe('when the Gateway fails a call', () => {
    const actions = [
      ['create', 'POST', '/api/workboard/cards', { title: 'New' }],
      ['patch', 'PATCH', '/api/workboard/cards/c1', { title: 'Renamed' }],
      ['move', 'POST', '/api/workboard/cards/c1/move', { status: 'ready' }],
      ['reassign', 'POST', '/api/workboard/cards/c1/reassign', { agentId: 'nexus' }],
      ['comment', 'POST', '/api/workboard/cards/c1/comment', { body: 'Hi' }],
    ] as const;
    const reads = ['/api/workboard/boards', '/api/workboard/cards', '/api/workboard/stats'];
    const mayHaveChanged = 'The change may have gone through: check the card before you try again.';
    let logged: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      logged.mockRestore();
    });

    /** An error reply as the plugin sends it: refusals and faults of its store share one code. */
    const pluginError = (message: string, code = 'workboard_error') => new GatewayRpcResponseError(message, { code });

    async function act(method: string, path: string, body: unknown) {
      const app = await buildApp();
      return app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }

    const move = () => act('POST', '/api/workboard/cards/c1/move', { status: 'ready' });

    it.each(actions)('passes a refused %s on with the reason', async (_name, method, path, body) => {
      gatewayRpcCallMock.mockRejectedValue(pluginError('card not found: c1'));
      const res = await act(method, path, body);
      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({ ok: false, code: 'gateway_refused', error: 'card not found: c1' });
    });

    it.each([
      ['card dependencies are not done.', 409],
      ['card is scheduled for later.', 409],
      ['card is claimed by nexus.', 409],
      ['Ambiguous card id prefix: 3f (at least 2 matches)', 422],
      ['Sessions boards do not hold cards', 422],
      ['board id must match [a-z0-9][a-z0-9._-]{0,79}.', 422],
      ['title is required.', 422],
      ['comment body must be 2000 characters or fewer (got 2001).', 422],
      ['missing scope: operator.write', 403],
    ])('answers "%s" with %i', async (message, status) => {
      gatewayRpcCallMock.mockRejectedValue(pluginError(message));
      const res = await move();
      expect(res.status).toBe(status);
      await expect(res.json()).resolves.toEqual({ ok: false, code: 'gateway_refused', error: message });
    });

    it('knows a write conflict by its code, whatever its words', async () => {
      gatewayRpcCallMock.mockRejectedValue(pluginError('reworded /srv/secret', 'workboard_conflict'));
      const res = await move();
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual({
        ok: false, code: 'gateway_refused', error: 'The card changed while this request ran. Read it again and retry.',
      });
    });

    it.each([
      'SQLITE_BUSY: database is locked',
      'unable to open database file /home/op/.openclaw/workboard.sqlite',
      'card not found: c1 | ENOENT: no such file, open /home/op/.openclaw/secret',
      'card not found: c1\n    at Store.get (/home/op/openclaw/dist/store.js:1:2)',
      'title is required. /home/op/.openclaw/secret',
    ])('keeps the text of an internal gateway error in the log: %s', async (message) => {
      gatewayRpcCallMock.mockRejectedValue(pluginError(message));
      const res = await move();
      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toEqual({
        ok: false, code: 'gateway_error', error: `The gateway reported an error. The Nerve log has the details. ${mayHaveChanged}`,
      });
      expect(logged).toHaveBeenCalledWith('[workboard] Gateway error:', message);
    });

    it.each(actions)('says that an unanswered %s may have gone through', async (_name, method, path, body) => {
      const message = 'Gateway RPC timeout after 15000ms calling workboard';
      gatewayRpcCallMock.mockRejectedValue(new GatewayRpcTransportError(message));
      const res = await act(method, path, body);
      expect(res.status).toBe(504);
      await expect(res.json()).resolves.toEqual({
        ok: false, code: 'gateway_unavailable', error: `The gateway did not answer. ${mayHaveChanged}`,
      });
      expect(logged).toHaveBeenCalledWith('[workboard] No answer from the gateway:', message);
    });

    it('counts a closed connection as no answer', async () => {
      gatewayRpcCallMock.mockRejectedValue(new GatewayRpcClosedError());
      expect((await move()).status).toBe(504);
    });

    it.each(reads)('answers a failed read of %s without talk of a change', async (path) => {
      const app = await buildApp();
      gatewayRpcCallMock.mockRejectedValue(new GatewayRpcTransportError('Gateway connection closed'));
      const unanswered = await app.request(path);
      expect(unanswered.status).toBe(504);
      await expect(unanswered.json()).resolves.toEqual({ ok: false, code: 'gateway_unavailable', error: 'The gateway did not answer.' });
      gatewayRpcCallMock.mockRejectedValue(pluginError('SQLITE_CORRUPT: malformed'));
      const failed = await app.request(path);
      expect(failed.status).toBe(502);
      await expect(failed.json()).resolves.toEqual({
        ok: false, code: 'gateway_error', error: 'The gateway reported an error. The Nerve log has the details.',
      });
    });

    it('leaves a fault of Nerve itself to the generic 500, even with the words of a refusal', async () => {
      gatewayRpcCallMock.mockRejectedValue(new TypeError('card not found: c1'));
      const res = await move();
      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({ error: 'Internal server error' });
    });
  });
});
