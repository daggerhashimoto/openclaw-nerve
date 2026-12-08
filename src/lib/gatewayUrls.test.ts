import { describe, expect, it } from 'vitest';
import { areGatewayUrlsEquivalent } from './gatewayUrls';

describe('areGatewayUrlsEquivalent', () => {
  it('treats IPv4, IPv6 bracketed loopback, and localhost aliases as equivalent', () => {
    expect(areGatewayUrlsEquivalent('ws://[::1]:18789/ws', 'ws://127.0.0.1:18789/ws')).toBe(true);
    expect(areGatewayUrlsEquivalent('ws://[::1]:18789', 'ws://localhost:18789/')).toBe(true);
    expect(areGatewayUrlsEquivalent('wss://[::1]/ws/', 'wss://localhost:443/ws')).toBe(true);
  });

  it('rejects mismatched ports, protocols, paths, or hosts', () => {
    expect(areGatewayUrlsEquivalent('ws://[::1]:18789', 'ws://127.0.0.1:18790')).toBe(false);
    expect(areGatewayUrlsEquivalent('ws://[::1]:18789', 'wss://[::1]:18789')).toBe(false);
    expect(areGatewayUrlsEquivalent('ws://[::1]:18789/a', 'ws://[::1]:18789/b')).toBe(false);
    expect(areGatewayUrlsEquivalent('ws://[::1]:18789', 'ws://example.com:18789')).toBe(false);
  });
});
