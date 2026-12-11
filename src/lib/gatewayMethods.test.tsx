/** Asking whether the connected Gateway lacks a method: present, absent, and no list at all. */
import { describe, it, expect, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { gatewayLacks, isGatewayUnsupported } from './gatewayPolicy';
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

describe('isGatewayUnsupported', () => {
  it('reads the typed code only, whatever came with it (200 for a read, 501 for an action)', () => {
    expect(isGatewayUnsupported({ ok: false, code: 'gateway_unsupported', missing: 'cron.list' })).toBe(true);
    expect(isGatewayUnsupported({ jobs: [], ok: false, code: 'gateway_unsupported', missing: 'cron.list' })).toBe(true);
    expect(isGatewayUnsupported({ ok: false, error: 'something else' })).toBe(false);
    expect(isGatewayUnsupported({ ok: true, jobs: [] })).toBe(false);
    expect(isGatewayUnsupported(null)).toBe(false);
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
