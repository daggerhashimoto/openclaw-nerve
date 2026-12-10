/**
 * HS-10: operator scopes (src/protocol/scopes.ts), against OpenClaw 2026.12.2's rules.
 */
import { describe, expect, it } from 'vitest';
import { grantedScopes, KNOWN_SCOPES, requiredScope, scopeAllows, signedScopesOf } from '../../src/protocol/scopes.js';

const has = (...scopes: string[]) => new Set(scopes);

describe('scopeAllows', () => {
  it('follows OpenClaw\'s operatorScopeSatisfied', () => {
    const cases: Array<[string[], string, boolean]> = [
      [['operator.admin'], 'operator.approvals', true],
      [['operator.admin'], 'dynamic', true],
      [['operator.write'], 'operator.read', true],
      [['operator.write'], 'operator.cron', true],
      [['operator.write'], 'operator.talk', true],
      [['operator.write'], 'operator.sessions.write', true],
      [['operator.write'], 'operator.approvals', false],
      [['operator.write'], 'operator.questions', false],
      [['operator.write'], 'operator.pairing', false],
      [['operator.write'], 'operator.admin', false],
      [['operator.read'], 'operator.write', false],
      [['operator.read'], 'operator.sessions.read', true],
      [['operator.sessions.write'], 'operator.sessions.read', true],
      [['operator.sessions.read'], 'operator.read', false],
      [['operator.approvals'], 'operator.approvals', true],
      [['operator.questions'], 'operator.approvals', false],
      [['operator.write'], 'dynamic', true],
      [['operator.read'], 'dynamic', false],
      [[], 'none', true],
      [['operator.write'], 'node', false],
      [[], 'operator.read', false],
    ];
    for (const [granted, required, allowed] of cases) expect([granted, required, scopeAllows(has(...granted), required)]).toEqual([granted, required, allowed]);
  });

  it('grants the known scopes asked for, once each', () => {
    expect(grantedScopes(['operator.read', 'operator.cron', 'operator.read', 'made.up', 42, 'operator.talk.secrets'])).toEqual(['operator.read', 'operator.cron', 'operator.talk.secrets']);
    expect(grantedScopes('operator.admin')).toEqual([]);
    expect(KNOWN_SCOPES).toHaveLength(13);
  });

  it('keeps the list as sent, which a device block signs, next to the granted one', () => {
    const granted = grantedScopes(['operator.read', 'operator.read', 'made.up']);
    expect(granted).toEqual(['operator.read']);
    expect(signedScopesOf(granted)).toEqual(['operator.read', 'operator.read', 'made.up']);
    expect(signedScopesOf(grantedScopes(undefined))).toEqual([]);
    expect(signedScopesOf(grantedScopes(['operator.read', 42]))).toBeNull();
    expect(signedScopesOf(['operator.read'])).toBeNull();
  });
});

describe('requiredScope', () => {
  it('keeps a fixed scope as it is', () => {
    expect(requiredScope('chat.send', { anything: true }, 'operator.write')).toBe('operator.write');
  });

  it('works out the dynamic methods Nerve uses the way OpenClaw does', () => {
    expect(requiredScope('sessions.create', { key: 'agent:hermes:direct:x', label: 'x' }, 'dynamic')).toBe('operator.write');
    expect(requiredScope('sessions.create', { incognito: true }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.create', { toolOverrides: {} }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.create', { permissionMode: 'full' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.patch', { key: 'k', label: 'x', model: 'p/m', pinned: true }, 'dynamic')).toBe('operator.write');
    expect(requiredScope('sessions.patch', { key: 'k', sandboxMode: 'off' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.patch', { key: 'k', execHost: 'x' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.patch', { key: 'k', permissionMode: 'full' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.delete', { key: 'k' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('sessions.delete', { key: 'k', archivedOnly: true }, 'dynamic')).toBe('operator.write');
    expect(requiredScope('sessions.delete', { key: 'k', archivedOnly: true, force: true }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('agent', { message: 'Summarise this' }, 'dynamic')).toBe('operator.write');
    expect(requiredScope('agent', { message: '/reset now' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('agent', { message: '/NEW' }, 'dynamic')).toBe('operator.admin');
    expect(requiredScope('some.other', {}, 'dynamic')).toBe('operator.write');
  });
});
