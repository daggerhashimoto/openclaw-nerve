/**
 * Who may reach the sidecar's port: peer addresses, origins and Host headers (HS-10).
 *
 * Pure functions over what an HTTP request or WebSocket upgrade carries. `hardening.ts` applies them
 * at each door; the rules themselves are described in docs/security.md.
 *
 * - A peer is its socket's remote address. An IPv4-mapped IPv6 address is the IPv4 address, an
 *   IPv6 peer is counted by its /64, the block one host usually holds, and every loopback address
 *   is one peer: a local process can connect from any address in 127.0.0.0/8.
 * - A request that carries `Forwarded`, `X-Forwarded-*` or `X-Real-IP` came through a reverse proxy:
 *   its socket peer is the proxy, not the client, so it is not taken as a loopback peer.
 * - A browser is told apart by fetch metadata: browsers send `Sec-Fetch-Site` and `Sec-Fetch-Dest` on
 *   every request, WebSocket upgrades included. Node's fetch sends only `Sec-Fetch-Mode`, and the `ws`
 *   client none, so Nerve's server (its /ws proxy, its gateway RPC client, its /health probe and its
 *   tool calls) is not taken for a browser even though it sends the page's Origin.
 */
import net from 'node:net';
import type { IncomingMessage } from 'node:http';

/** An address in canonical form: IPv4 dotted, IPv6 as eight hex groups; null when not an IP. */
export function normalizeAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  let bare = address.trim().replace(/^\[(.*)\]$/, '$1');
  // The whole address is checked first: a zone (`%eth0`) belongs to an IPv6 address only, so
  // `10.0.0.5%eth0` is not an address. A valid IPv6 one has its zone dropped before its groups are read
  const version = net.isIP(bare);
  if (version === 6) {
    const zone = bare.indexOf('%');
    if (zone !== -1) bare = bare.slice(0, zone);
  }
  if (version === 4) return bare;
  if (version !== 6) return null;
  const groups = ipv6Groups(bare);
  if (!groups) return null;
  // ::ffff:a.b.c.d is the IPv4 peer a dual-stack listener reports
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }
  return groups.map((g) => g.toString(16)).join(':');
}

/** The eight 16-bit groups of an IPv6 address (net.isIP already said it is one). */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  // A trailing dotted quad (::ffff:1.2.3.4) is two groups
  const quad = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number);
    text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const groups = parts.map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : NaN));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

export function isLoopbackAddress(address: string | null | undefined): boolean {
  const normal = normalizeAddress(address);
  if (!normal) return false;
  return normal.includes(':') ? normal === '0:0:0:0:0:0:0:1' : normal.startsWith('127.');
}

/**
 * The key failed attempts and rates are counted under for a peer: `loopback` for every loopback
 * address (a local process can pick any of 127.0.0.0/8), the address, or for IPv6 its /64 (a host
 * gets a whole /64 and can rotate within it).
 */
export function peerBucket(address: string | null | undefined): string {
  const normal = normalizeAddress(address);
  if (!normal) return 'unknown';
  if (isLoopbackAddress(normal)) return 'loopback';
  if (!normal.includes(':')) return normal;
  return `${normal.split(':').slice(0, 4).join(':')}::/64`;
}

export interface Cidr {
  version: 4 | 6;
  /** The network as a bigint, already masked. */
  base: bigint;
  bits: number;
}

function toBigInt(normal: string): { version: 4 | 6; value: bigint } {
  if (!normal.includes(':')) {
    return { version: 4, value: normal.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n) };
  }
  return { version: 6, value: normal.split(':').reduce((acc, group) => (acc << 16n) | BigInt(parseInt(group, 16)), 0n) };
}

function mask(version: 4 | 6, bits: number): bigint {
  const width = version === 4 ? 32 : 128;
  return bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(width - bits);
}

/** An address (`10.0.0.5`, `::1`) or a block (`10.0.0.0/8`, `fd00::/8`); null when malformed. */
export function parseCidr(text: string): Cidr | null {
  const [addr, prefix, extra] = text.trim().split('/');
  if (extra !== undefined || !addr) return null;
  const normal = normalizeAddress(addr);
  if (!normal) return null;
  const { version, value } = toBigInt(normal);
  const width = version === 4 ? 32 : 128;
  let bits = width;
  if (prefix !== undefined) {
    if (!/^\d{1,3}$/.test(prefix)) return null;
    bits = Number(prefix);
    // An IPv4-mapped IPv6 block (::ffff:100.64.0.0/106) is the IPv4 block it maps (100.64.0.0/10):
    // its prefix counts the 96 bits in front of the IPv4 address. A shorter one is not all mapped
    if (version === 4 && addr.includes(':')) {
      if (bits < 96 || bits > 128) return null;
      bits -= 96;
    }
    if (bits > width) return null;
  }
  return { version, base: value & mask(version, bits), bits };
}

export function cidrContains(block: Cidr, address: string | null | undefined): boolean {
  const normal = normalizeAddress(address);
  if (!normal) return false;
  const { version, value } = toBigInt(normal);
  return version === block.version && (value & mask(version, block.bits)) === block.base;
}

const FORWARDING_HEADER = /^(forwarded|x-real-ip|x-forwarded-.+)$/;

/** Whether a request names a client other than its socket peer (it came through a reverse proxy). */
export function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some((name) => FORWARDING_HEADER.test(name));
}

/** Whether a request comes from a browser itself (fetch metadata), rather than a server or a CLI. */
export function isBrowserRequest(req: IncomingMessage): boolean {
  return req.headers['sec-fetch-site'] !== undefined || req.headers['sec-fetch-dest'] !== undefined;
}

export interface ParsedOrigin {
  /** `scheme://host[:port]`, lower case, default port left out. */
  origin: string;
  /** `host[:port]` as in a Host header. */
  host: string;
  /** The host name without brackets. */
  hostname: string;
}

/** An http(s) origin; null for `null`, another scheme, a path, credentials or anything malformed. */
export function parseOrigin(value: string | null | undefined): ParsedOrigin | null {
  const text = (value ?? '').trim();
  if (!text || text.length > 256 || !/^https?:\/\/[^/?#\\@]+\/?$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username || url.password || !url.host) return null;
  return { origin: url.origin.toLowerCase(), host: url.host.toLowerCase(), hostname: url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1') };
}

/** `localhost`, a `*.localhost` name or a loopback address. */
export function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return bare === 'localhost' || bare.endsWith('.localhost') || isLoopbackAddress(bare);
}

/** The host name of a Host header (`127.0.0.1:18791`, `[::1]:18791`, `box.example`). */
export function hostHeaderName(value: string | undefined): string | null {
  if (!value || value.length > 300) return null;
  const text = value.trim().toLowerCase();
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    return end > 1 ? text.slice(1, end) : null;
  }
  const colon = text.lastIndexOf(':');
  return colon === -1 ? text : text.slice(0, colon);
}

/**
 * Whether a Host header is one a page cannot have pointed at this port by renaming it: an IP address
 * or a loopback name. A page that reaches the sidecar under a DNS name of its own (DNS rebinding)
 * sends that name.
 */
export function isLiteralOrLoopbackHost(value: string | undefined): boolean {
  const name = hostHeaderName(value);
  if (!name) return false;
  return net.isIP(name) !== 0 || isLoopbackHostname(name);
}
