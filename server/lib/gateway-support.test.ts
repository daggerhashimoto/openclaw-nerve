/** The typed "not available on this gateway" answer, and what is known with no gateway connection. */
import { describe, it, expect, afterEach } from 'vitest';
import { Hono } from 'hono';
import {
  GATEWAY_UNSUPPORTED_CODE,
  gatewayKnownToLack,
  gatewayLacks,
  gatewayUnsupportedAction,
  gatewayUnsupportedBody,
  gatewayUnsupportedRead,
  setGatewayMethodProbe,
  unsupportedRequirement,
} from './gateway-support.js';

describe('gateway-support', () => {
  afterEach(() => setGatewayMethodProbe(null));

  it('answers a read with 200 and an action with 501, the same typed body after the route\'s own fields', async () => {
    const app = new Hono();
    app.get('/read', (c) => gatewayUnsupportedRead(c, 'cron.list', { jobs: [], ok: true }));
    app.post('/action', (c) => gatewayUnsupportedAction(c, 'cron.list', { jobs: [], ok: true }));

    const read = await app.request('/read');
    const res = await app.request('/action', { method: 'POST' });

    expect(read.status).toBe(200);
    expect(res.status).toBe(501);
    expect(await read.json()).toEqual(await res.clone().json());
    expect(await res.json()).toEqual({
      jobs: [],
      ok: false,
      code: GATEWAY_UNSUPPORTED_CODE,
      error: 'Not available on this gateway.',
      missing: 'cron.list',
    });
  });

  it('reads what is missing from a marked error only', () => {
    expect(unsupportedRequirement(Object.assign(new Error('unknown method: x'), { gatewayUnsupported: 'x' }))).toBe('x');
    expect(unsupportedRequirement(new Error('unknown method: x'))).toBeNull();
    expect(unsupportedRequirement(null)).toBeNull();
    expect(gatewayUnsupportedBody('tool:memory_store').missing).toBe('tool:memory_store');
  });

  it('knows nothing without a probe (no gateway client loaded), so routes behave as before', async () => {
    expect(gatewayKnownToLack('cron.list')).toBe(false);
    expect(await gatewayLacks('cron.list')).toBe(false);
  });

  it('asks the probe, and treats a probe that throws as knowing nothing', async () => {
    setGatewayMethodProbe({ known: (m) => m === 'cron.list', afterConnect: async (m) => m === 'cron.list' });
    expect(gatewayKnownToLack('cron.list')).toBe(true);
    expect(await gatewayLacks('cron.list')).toBe(true);
    expect(await gatewayLacks('chat.send')).toBe(false);

    setGatewayMethodProbe({ known: () => false, afterConnect: async () => { throw new Error('down'); } });
    expect(await gatewayLacks('cron.list')).toBe(false);
  });
});
