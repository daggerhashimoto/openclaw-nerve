import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { Connection } from '../../src/protocol/connection.js';
import { parseDeviceBlock } from '../../src/protocol/device.js';
import { MethodError, okResponse, parseInboundFrame, unknownMethodError } from '../../src/protocol/frames.js';
import { buildHelloOk, parseConnectParams, tokenMatches } from '../../src/protocol/handshake.js';
import { ConnectionHub } from '../../src/protocol/hub.js';
import { optionalBoolean, optionalInteger, optionalString, requiredString } from '../../src/protocol/params.js';
import { MethodRegistry } from '../../src/protocol/registry.js';
import { grantedScopes, scopeAllows } from '../../src/protocol/scopes.js';

describe('parseInboundFrame', () => {
  it('takes a request frame and defaults params to an object', () => {
    expect(parseInboundFrame('{"type":"req","id":"1","method":"chat.history"}')).toEqual({ ok: true, frame: { type: 'req', id: '1', method: 'chat.history', params: {} } });
    expect(parseInboundFrame('{"type":"req","id":"2","method":"a.b","params":{"x":1}}')).toMatchObject({ ok: true, frame: { params: { x: 1 } } });
  });

  it('refuses everything else, keeping the id to answer by when there is one', () => {
    expect(parseInboundFrame('nope')).toEqual({ ok: false, id: null, reason: 'frame is not valid JSON' });
    expect(parseInboundFrame('[1]')).toMatchObject({ ok: false, id: null });
    expect(parseInboundFrame('{"type":"res","id":"3"}')).toMatchObject({ ok: false, id: '3' });
    expect(parseInboundFrame('{"type":"req","method":"x"}')).toMatchObject({ ok: false, id: null });
    expect(parseInboundFrame(`{"type":"req","id":"${'x'.repeat(129)}","method":"x"}`)).toMatchObject({ ok: false, id: null });
    expect(parseInboundFrame('{"type":"req","id":"4","method":"bad method"}')).toMatchObject({ ok: false, id: '4' });
    expect(parseInboundFrame('{"type":"req","id":"5","method":"x","params":[1]}')).toMatchObject({ ok: false, id: '5' });
    expect(parseInboundFrame('{"type":"req","id":"6","method":"x","params":"s"}')).toMatchObject({ ok: false, id: '6' });
  });
});

describe('errors and responses', () => {
  it('words an unknown method exactly as Nerve matches it', () => {
    expect(unknownMethodError('agents.create').toShape()).toEqual({ code: 'INVALID_REQUEST', message: 'unknown method: agents.create' });
    expect(new MethodError('UNAVAILABLE', 'x', { retryable: true, details: { a: 1 } }).toShape()).toEqual({ code: 'UNAVAILABLE', message: 'x', retryable: true, details: { a: 1 } });
    expect(okResponse('1', undefined)).toEqual({ type: 'res', id: '1', ok: true });
  });
});

describe('params', () => {
  const p = { s: 'text', e: '', n: 5, f: 1.5, b: true, x: 1 };
  it('reads and checks fields', () => {
    expect(requiredString(p, 's')).toBe('text');
    expect(() => requiredString(p, 'e')).toThrow('e is required');
    expect(() => requiredString(p, 's', { maxLength: 2 })).toThrow(/longer/);
    expect(optionalString(p, 'missing')).toBeUndefined();
    expect(optionalString(p, 'e')).toBeUndefined();
    expect(() => optionalString(p, 'n')).toThrow(/string/);
    expect(optionalInteger(p, 'n', { min: 1, max: 9 })).toBe(5);
    expect(() => optionalInteger(p, 'f')).toThrow(/integer/);
    expect(() => optionalInteger(p, 'n', { max: 4 })).toThrow(/at most/);
    expect(optionalBoolean(p, 'b')).toBe(true);
    expect(() => optionalBoolean(p, 'x')).toThrow(/boolean/);
  });
});

describe('the handshake', () => {
  const connect = {
    minProtocol: 4, maxProtocol: 4,
    client: { id: 'openclaw-control-ui', version: '0.1.0', platform: 'web', mode: 'webchat', instanceId: 'i-1' },
    role: 'operator', scopes: ['operator.admin', 'operator.read', 'bogus', 7], auth: { token: 'tok' }, caps: ['tool-events'],
    device: { id: 'dev', publicKey: 'pk', signature: 'sig', signedAt: 1, nonce: 'n' },
  };

  it('parses what Nerve and its proxy send', () => {
    expect(parseConnectParams(connect)).toEqual({
      clientId: 'openclaw-control-ui', clientMode: 'webchat', clientVersion: '0.1.0', instanceId: 'i-1', role: 'operator',
      scopes: ['operator.admin', 'operator.read'], token: 'tok', caps: ['tool-events'],
      device: { status: 'unverified', device: { id: 'dev', publicKey: 'pk', signature: 'sig', signedAt: 1, nonce: 'n' } },
    });
  });

  it('refuses another protocol or a missing client', () => {
    expect(() => parseConnectParams({ ...connect, minProtocol: 5, maxProtocol: 5 })).toThrow(/protocol mismatch/);
    expect(() => parseConnectParams({ ...connect, maxProtocol: 3, minProtocol: 3 })).toThrow(/protocol mismatch/);
    expect(() => parseConnectParams({ ...connect, minProtocol: 'x' })).toThrow(/required/);
    expect(() => parseConnectParams({ ...connect, client: null })).toThrow(/client/);
  });

  it('compares tokens without leaking by length, and never matches an empty secret', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abd', 'abc')).toBe(false);
    expect(tokenMatches('abcd', 'abc')).toBe(false);
    expect(tokenMatches(null, 'abc')).toBe(false);
    expect(tokenMatches('', '')).toBe(false);
  });

  it('builds hello-ok with no attachments policy', () => {
    const hello = buildHelloOk({
      connId: 'c1', serverVersion: 'v', methods: ['b', 'a'], events: ['chat'], scopes: ['operator.read'], role: 'operator',
      uptimeMs: 12.6, policy: { maxPayload: 1, maxBufferedBytes: 2, tickIntervalMs: 3 },
    });
    expect(hello).toEqual({
      type: 'hello-ok', protocol: 4, server: { version: 'v', connId: 'c1' }, features: { methods: ['b', 'a'], events: ['chat'] },
      snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 }, uptimeMs: 13 },
      auth: { method: 'token', role: 'operator', scopes: ['operator.read'] },
      policy: { maxPayload: 1, maxBufferedBytes: 2, tickIntervalMs: 3 },
    });
  });

  it('checks a device block for shape only', () => {
    expect(parseDeviceBlock(undefined)).toEqual({ status: 'absent' });
    expect(parseDeviceBlock('x')).toMatchObject({ status: 'malformed' });
    expect(parseDeviceBlock({ id: 'a', publicKey: 'b', signature: 'c', nonce: 'd', signedAt: -1 })).toMatchObject({ status: 'malformed' });
    expect(parseDeviceBlock({ id: 'a', publicKey: 'b', signature: 'x'.repeat(513), nonce: 'd', signedAt: 1 })).toMatchObject({ status: 'malformed' });
  });
});

describe('scopes', () => {
  it('grants only known scopes, and admin covers everything, write covers read', () => {
    expect(grantedScopes(['operator.read', 'operator.read', 'root', 3])).toEqual(['operator.read']);
    expect(grantedScopes('operator.admin')).toEqual([]);
    const admin = new Set(['operator.admin']);
    const write = new Set(['operator.write']);
    const read = new Set(['operator.read']);
    expect(scopeAllows(admin, 'operator.approvals')).toBe(true);
    expect(scopeAllows(write, 'operator.read')).toBe(true);
    expect(scopeAllows(write, 'dynamic')).toBe(true);
    expect(scopeAllows(read, 'dynamic')).toBe(false);
    expect(scopeAllows(read, 'operator.write')).toBe(false);
    expect(scopeAllows(read, 'operator.approvals')).toBe(false);
  });
});

describe('MethodRegistry', () => {
  const scopeOf = (m: string) => (m.startsWith('known.') ? 'operator.read' : null);

  it('advertises exactly the handlers it was given, and the events groups declare', () => {
    const registry = new MethodRegistry([
      { name: 'one', handlers: { 'known.b': () => 1, 'known.a': () => 2 }, events: ['x'] },
      { name: 'empty', handlers: {} },
    ], scopeOf, ['tick']);
    expect(registry.methods()).toEqual(['known.a', 'known.b']);
    expect(registry.events()).toEqual(['tick', 'x']);
    expect(registry.lookup('known.a')).toMatchObject({ group: 'one', scope: 'operator.read' });
    expect(registry.lookup('nope')).toBeNull();
  });

  it('refuses a method twice, a method without a scope, and connect', () => {
    expect(() => new MethodRegistry([{ name: 'a', handlers: { 'known.x': () => 1 } }, { name: 'b', handlers: { 'known.x': () => 1 } }], scopeOf)).toThrow(/both a and b/);
    expect(() => new MethodRegistry([{ name: 'a', handlers: { 'other.x': () => 1 } }], scopeOf)).toThrow(/no scope/);
    expect(() => new MethodRegistry([{ name: 'a', handlers: { connect: () => 1 } }], () => 'x')).toThrow(/connect/);
  });
});

class FakeSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  send(data: string) { this.sent.push(data); }
  close(code: number, reason: string) { this.closed = { code, reason }; this.readyState = 3; }
  terminate() { this.readyState = 3; }
}

describe('Connection and ConnectionHub', () => {
  it('numbers events from 1 after the handshake, none before', () => {
    const socket = new FakeSocket();
    const conn = new Connection('c', socket as unknown as WebSocket, 'nonce', { maxBufferedBytes: 1_000_000 });
    conn.sendEvent('connect.challenge', {});
    conn.phase = 'ready';
    conn.sendEvent('tick', {});
    conn.sendEvent('tick', {});
    expect(socket.sent.map((s) => JSON.parse(s).seq)).toEqual([undefined, 1, 2]);
  });

  it('closes a connection whose socket is backed up instead of buffering without bound', () => {
    const socket = new FakeSocket();
    const conn = new Connection('c', socket as unknown as WebSocket, 'n', { maxBufferedBytes: 1_000 });
    conn.phase = 'ready';
    socket.bufferedAmount = 990;
    expect(conn.sendEvent('chat', { text: 'x'.repeat(50) })).toBe(false);
    expect(socket.closed).toEqual({ code: 1013, reason: 'backlog exceeded' });
    expect(conn.sendEvent('chat', {})).toBe(false);
  });

  it('broadcasts to ready connections only', () => {
    const hub = new ConnectionHub();
    const a = new FakeSocket();
    const b = new FakeSocket();
    const ready = new Connection('a', a as unknown as WebSocket, 'n', { maxBufferedBytes: 1e6 });
    ready.phase = 'ready';
    hub.add(ready);
    hub.add(new Connection('b', b as unknown as WebSocket, 'n', { maxBufferedBytes: 1e6 }));
    expect(hub.broadcast('chat', { x: 1 })).toBe(1);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
    hub.delete(ready);
    expect(hub.size).toBe(1);
  });
});
