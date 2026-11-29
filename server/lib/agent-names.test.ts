/** Agent display names from the Gateway: parsing, caching and the bounded wait. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayRpcCall = vi.hoisted(() => vi.fn());
vi.mock('./gateway-rpc.js', () => ({ gatewayRpcCall }));

const { lookupAgentDisplayName, parseAgentNames, resetAgentNames } = await import('./agent-names.js');

const AGENTS = {
  agents: [
    { id: 'main', name: 'main', identity: { name: 'Kim' } },
    { id: 'lifestyle', name: 'Lifestyle', identity: { name: 'Tuna' } },
    { id: 'linus', name: 'Linus', identity: { name: '  ' } },
    { id: 'plain', name: 'plain' },
    { name: 'no id' },
    null,
  ],
};

describe('agent display names', () => {
  beforeEach(() => {
    resetAgentNames();
    gatewayRpcCall.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prefers the identity name, then a name that differs from the id', () => {
    expect([...parseAgentNames(AGENTS)]).toEqual([
      ['main', 'Kim'],
      ['lifestyle', 'Tuna'],
      ['linus', 'Linus'],
    ]);
    expect(parseAgentNames(null).size).toBe(0);
    expect(parseAgentNames({ agents: 'nope' }).size).toBe(0);
  });

  it('reads agents.list once and answers later lookups from the cache', async () => {
    gatewayRpcCall.mockResolvedValue(AGENTS);

    await expect(lookupAgentDisplayName('main')).resolves.toBe('Kim');
    await expect(lookupAgentDisplayName('lifestyle')).resolves.toBe('Tuna');
    await expect(lookupAgentDisplayName('plain')).resolves.toBeUndefined();
    expect(gatewayRpcCall).toHaveBeenCalledTimes(1);
    expect(gatewayRpcCall).toHaveBeenCalledWith('agents.list', {}, expect.any(Number));
  });

  it('gives up after the wait when the Gateway is slow, and has the names next time', async () => {
    vi.useFakeTimers();
    let answer!: (value: unknown) => void;
    gatewayRpcCall.mockReturnValue(new Promise((resolve) => { answer = resolve; }));

    const first = lookupAgentDisplayName('main', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(first).resolves.toBeUndefined();

    answer(AGENTS);
    await vi.advanceTimersByTimeAsync(0);
    await expect(lookupAgentDisplayName('main', 1_000)).resolves.toBe('Kim');
    expect(gatewayRpcCall).toHaveBeenCalledTimes(1);
  });

  it('answers undefined when the Gateway fails', async () => {
    gatewayRpcCall.mockRejectedValue(new Error('gateway down'));
    await expect(lookupAgentDisplayName('main')).resolves.toBeUndefined();
  });
});
