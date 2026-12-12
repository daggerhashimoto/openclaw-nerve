/**
 * HS-10: the peer, origin and Host rules (src/protocol/peers.ts), as pure functions.
 */
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { isLoopbackHost } from '../../src/config.js';
import {
  cidrContains,
  hasForwardingHeaders,
  hostHeaderName,
  isBrowserRequest,
  isLiteralOrLoopbackHost,
  isLoopbackAddress,
  isLoopbackHostname,
  normalizeAddress,
  parseCidr,
  parseOrigin,
  peerBucket,
} from '../../src/protocol/peers.js';

const req = (headers: Record<string, string>): IncomingMessage => ({ headers } as unknown as IncomingMessage);

describe('addresses', () => {
  it('normalises IPv4, IPv6, mapped and bracketed forms', () => {
    expect(normalizeAddress('127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeAddress('::FFFF:7f00:1')).toBe('127.0.0.1');
    expect(normalizeAddress('[::1]')).toBe('0:0:0:0:0:0:0:1');
    expect(normalizeAddress('fe80::1%eth0')).toBe('fe80:0:0:0:0:0:0:1');
    expect(normalizeAddress('2001:db8::')).toBe('2001:db8:0:0:0:0:0:0');
    for (const bad of [null, undefined, '', 'localhost', '127.1', '1.2.3.256', ':::1', '1:2:3:4:5:6:7:8:9']) expect(normalizeAddress(bad)).toBeNull();
    // A zone belongs to an IPv6 address only: an IPv4 one with a zone is not an address
    expect(normalizeAddress('10.0.0.5%eth0')).toBeNull();
    expect(parseCidr('10.0.0.5%eth0/24')).toBeNull();
    expect(normalizeAddress('[fe80::1%eth0]')).toBe('fe80:0:0:0:0:0:0:1');
  });

  it('knows loopback in every spelling, and nothing else', () => {
    for (const a of ['127.0.0.1', '127.255.0.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '[::1]']) expect(isLoopbackAddress(a)).toBe(true);
    for (const a of ['0.0.0.0', '::', '10.0.0.1', '128.0.0.1', '::ffff:10.0.0.1', '::2', 'localhost', null]) expect(isLoopbackAddress(a)).toBe(false);
  });

  it('counts an IPv6 peer by its /64, an IPv4 peer by its address, and loopback as one peer', () => {
    expect(peerBucket('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(peerBucket('2001:db8:1:2:bbbb::9')).toBe('2001:db8:1:2::/64');
    expect(peerBucket('::ffff:10.1.2.3')).toBe('10.1.2.3');
    for (const a of ['127.0.0.1', '127.9.8.7', '::1', '::ffff:127.0.0.2']) expect(peerBucket(a)).toBe('loopback');
    expect(peerBucket(undefined)).toBe('unknown');
  });

  it('matches address blocks', () => {
    const tailnet = parseCidr('100.64.0.0/10')!;
    expect(cidrContains(tailnet, '100.101.102.103')).toBe(true);
    expect(cidrContains(tailnet, '::ffff:100.64.0.1')).toBe(true);
    expect(cidrContains(tailnet, '100.128.0.1')).toBe(false);
    expect(cidrContains(tailnet, 'fd00::1')).toBe(false);
    const one = parseCidr('10.0.0.5')!;
    expect(cidrContains(one, '10.0.0.5')).toBe(true);
    expect(cidrContains(one, '10.0.0.6')).toBe(false);
    const ula = parseCidr('fd00::/8')!;
    expect(cidrContains(ula, 'fd12:3456::1')).toBe(true);
    expect(cidrContains(ula, 'fe80::1')).toBe(false);
    expect(cidrContains(parseCidr('0.0.0.0/0')!, '8.8.8.8')).toBe(true);
    for (const bad of ['10.0.0.0/33', 'fd00::/129', '10.0.0.0/8/1', 'host.example', '10.0.0.0/x', '']) expect(parseCidr(bad)).toBeNull();
    // An IPv4-mapped block is the IPv4 block it maps: its prefix counts the 96 bits in front
    expect(parseCidr('::ffff:100.64.0.0/106')).toEqual(parseCidr('100.64.0.0/10'));
    expect(cidrContains(parseCidr('::ffff:100.64.0.0/106')!, '100.100.1.1')).toBe(true);
    expect(cidrContains(parseCidr('::ffff:100.64.0.0/106')!, '100.128.0.1')).toBe(false);
    expect(parseCidr('::ffff:10.0.0.5')).toEqual(parseCidr('10.0.0.5'));
    expect(parseCidr('::ffff:10.0.0.5/128')).toEqual(parseCidr('10.0.0.5/32'));
    for (const bad of ['::ffff:10.0.0.0/95', '::ffff:10.0.0.0/129']) expect(parseCidr(bad)).toBeNull();
  });

  it('takes the same loopback spellings for the bind host (config.ts)', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ['0.0.0.0', '10.0.0.1', 'example.com', '::', '128.0.0.1', '127.0.0.256', 'app.localhost']) expect(isLoopbackHost(host)).toBe(false);
  });
});

describe('origins and Host headers', () => {
  it('parses http(s) origins only', () => {
    expect(parseOrigin('https://Nerve.Example:443')).toEqual({ origin: 'https://nerve.example', host: 'nerve.example', hostname: 'nerve.example' });
    expect(parseOrigin('http://[::1]:3080')).toEqual({ origin: 'http://[::1]:3080', host: '[::1]:3080', hostname: '::1' });
    for (const bad of [null, '', 'null', 'file://x', 'chrome-extension://abc', 'https://a.example/path', 'https://u:p@a.example', 'https://a.example?x', 'x'.repeat(300)]) {
      expect(parseOrigin(bad)).toBeNull();
    }
  });

  it('tells a loopback page and a literal or loopback Host', () => {
    for (const name of ['localhost', 'app.localhost', '127.0.0.1', '::1', '[::1]']) expect(isLoopbackHostname(name)).toBe(true);
    expect(isLoopbackHostname('nerve.example')).toBe(false);
    expect(hostHeaderName('[::1]:18791')).toBe('::1');
    expect(hostHeaderName('Box.Example:18791')).toBe('box.example');
    for (const host of ['127.0.0.1:18791', 'localhost:18791', '[::1]:18791', '10.0.0.5:18791', '[fd00::1]:1']) expect(isLiteralOrLoopbackHost(host)).toBe(true);
    for (const host of [undefined, '', 'evil.example:18791', 'box.tailnet.example']) expect(isLiteralOrLoopbackHost(host)).toBe(false);
  });

  it('tells a browser by fetch metadata, which Node\'s fetch and the ws client do not send', () => {
    expect(isBrowserRequest(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'websocket' }))).toBe(true);
    expect(isBrowserRequest(req({ 'sec-fetch-dest': 'empty' }))).toBe(true);
    // What Node's fetch sends (checked on Node 24): sec-fetch-mode only
    expect(isBrowserRequest(req({ 'sec-fetch-mode': 'cors', 'user-agent': 'node' }))).toBe(false);
    expect(isBrowserRequest(req({ origin: 'https://nerve.example' }))).toBe(false);
  });

  it('sees a reverse proxy by its forwarding headers', () => {
    for (const name of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip']) expect(hasForwardingHeaders(req({ [name]: 'x' }))).toBe(true);
    expect(hasForwardingHeaders(req({ origin: 'x', host: 'y' }))).toBe(false);
  });
});
