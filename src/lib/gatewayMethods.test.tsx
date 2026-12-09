/** Asking whether the connected Gateway lacks a method: present, absent, and no list at all. */
import { describe, it, expect, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { gatewayLacks, isGatewayUnsupportedResponse } from './gatewayPolicy';
import { gatewayLacksNow, publishGatewayMethods, useGatewayLacks } from './gatewayMethods';

describe('gatewayLacks', () => {
  const listed = new Set(['chat.send', 'cron.list']);

  it('is true only for a method left off a list the Gateway sent', () => {
    expect(gatewayLacks(listed, 'cron.add')).toBe(true);
    expect(gatewayLacks(listed, 'cron.list')).toBe(false);
  });

  it('is false for every method when the Gateway sent no list: unknown is never "nothing supported"', () => {
    expect(gatewayLacks(null, 'cron.list')).toBe(false);
    expect(gatewayLacks(undefined, 'anything.at.all')).toBe(false);
  });

  it('is true when any of several methods is absent', () => {
    expect(gatewayLacks(listed, 'chat.send', 'cron.add')).toBe(true);
    expect(gatewayLacks(listed, 'chat.send', 'cron.list')).toBe(false);
  });

  it('never rules out a method OpenClaw serves without listing it', () => {
    for (const method of ['sessions.get', 'sessions.usage', 'sessions.usage.logs']) {
      expect(gatewayLacks(listed, method)).toBe(false);
    }
  });
});

describe('isGatewayUnsupportedResponse', () => {
  it('is true only for a 501 with the typed code', () => {
    expect(isGatewayUnsupportedResponse(501, { ok: false, code: 'gateway_unsupported', missing: 'cron.list' })).toBe(true);
    expect(isGatewayUnsupportedResponse(501, { ok: false, error: 'something else' })).toBe(false);
    expect(isGatewayUnsupportedResponse(502, { code: 'gateway_unsupported' })).toBe(false);
    expect(isGatewayUnsupportedResponse(501, null)).toBe(false);
  });
});

function Probe({ method }: { method: string }) {
  return <span>{useGatewayLacks(method) ? 'absent' : 'usable'}</span>;
}

describe('useGatewayLacks', () => {
  afterEach(() => { publishGatewayMethods(null); });

  it('follows each connect: unknown, then a list without the method, then a list with it', () => {
    render(<Probe method="cron.list" />);
    expect(screen.getByText('usable')).toBeInTheDocument();

    act(() => publishGatewayMethods(new Set(['chat.send'])));
    expect(screen.getByText('absent')).toBeInTheDocument();
    expect(gatewayLacksNow('cron.list')).toBe(true);

    act(() => publishGatewayMethods(new Set(['chat.send', 'cron.list'])));
    expect(screen.getByText('usable')).toBeInTheDocument();

    act(() => publishGatewayMethods(null));
    expect(screen.getByText('usable')).toBeInTheDocument();
  });
});
