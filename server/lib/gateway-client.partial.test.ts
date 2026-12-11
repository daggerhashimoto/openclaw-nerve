/** A 404 for a tool: the same message as before, marked as missing, remembered only on a listing gateway. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('invokeGatewayTool and a tool the gateway lacks', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function notFound() {
    return vi.fn().mockResolvedValue({ ok: false, status: 404, text: async () => '{"ok":false,"error":{"type":"not_found","message":"Tool not available: memory_store"}}' });
  }

  it('throws the usual message for a 404, marked with what is missing, on a gateway that lists its methods without tools.invoke', async () => {
    globalThis.fetch = notFound();
    const { invokeGatewayTool, GatewayToolUnavailableError } = await import('./gateway-client.js');
    const { noteGatewayConnect, setGatewayMethodProbe, unsupportedRequirement } = await import('./gateway-support.js');
    noteGatewayConnect(true);
    setGatewayMethodProbe({ known: (m) => m === 'tools.invoke', afterConnect: async (m) => m === 'tools.invoke' });

    const err = await invokeGatewayTool('memory_store', {}).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GatewayToolUnavailableError);
    expect((err as Error).message).toMatch(/^Gateway tool invoke failed: 404 /);
    expect(unsupportedRequirement(err)).toBe('tool:memory_store');
  });

  it('fails a 404 exactly as before on a gateway that sends no method list: a plain error, not marked', async () => {
    globalThis.fetch = notFound();
    const { invokeGatewayTool, GatewayToolUnavailableError } = await import('./gateway-client.js');
    const { unsupportedRequirement } = await import('./gateway-support.js');

    const err = await invokeGatewayTool('memory_store', {}).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(GatewayToolUnavailableError);
    expect((err as Error).message).toMatch(/^Gateway tool invoke failed: 404 /);
    expect(unsupportedRequirement(err)).toBeNull();
  });

  it('asks again every time when the gateway sends no method list (unchanged)', async () => {
    globalThis.fetch = notFound();
    const { invokeGatewayTool } = await import('./gateway-client.js');

    await invokeGatewayTool('memory_store', {}).catch(() => {});
    await invokeGatewayTool('memory_store', {}).catch(() => {});

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('does not ask again on the same connection of a gateway without tools.invoke, and asks after a reconnect', async () => {
    globalThis.fetch = notFound();
    const { invokeGatewayTool } = await import('./gateway-client.js');
    const support = await import('./gateway-support.js');
    support.noteGatewayConnect(true);
    support.setGatewayMethodProbe({ known: (m) => m === 'tools.invoke', afterConnect: async (m) => m === 'tools.invoke' });

    await invokeGatewayTool('memory_store', {}).catch(() => {});
    const second = await invokeGatewayTool('memory_store', {}).catch((e: unknown) => e);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(support.unsupportedRequirement(second)).toBe('tool:memory_store');

    support.noteGatewayConnect(true);
    await invokeGatewayTool('memory_store', {}).catch(() => {});
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('fails a 404 exactly as before, and asks every time, on a gateway that lists tools.invoke (current OpenClaw)', async () => {
    globalThis.fetch = notFound();
    const { invokeGatewayTool, GatewayToolUnavailableError } = await import('./gateway-client.js');
    const support = await import('./gateway-support.js');
    support.noteGatewayConnect(true);
    support.setGatewayMethodProbe({ known: () => false, afterConnect: async () => false });

    const first = await invokeGatewayTool('session_status', {}).catch((e: unknown) => e);
    await invokeGatewayTool('session_status', {}).catch(() => {});

    expect(first).not.toBeInstanceOf(GatewayToolUnavailableError);
    expect((first as Error).message).toMatch(/^Gateway tool invoke failed: 404 /);
    expect(support.unsupportedRequirement(first)).toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps any other failure a plain error', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });
    const { invokeGatewayTool } = await import('./gateway-client.js');
    const { unsupportedRequirement } = await import('./gateway-support.js');

    const err = await invokeGatewayTool('sessions_list', {}).catch((e: unknown) => e);

    expect((err as Error).message).toBe('Gateway tool invoke failed: 500 boom');
    expect(unsupportedRequirement(err)).toBeNull();
  });
});
