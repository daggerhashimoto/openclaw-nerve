/**
 * Nerve session keys for Hermes conversations.
 *
 * - `agent:<agentId>:main` is the default conversation. The sidecar creates its Hermes session on
 *   the first send.
 * - Every other Hermes session, including ones made in Hermes' own apps or CLI before the sidecar
 *   existed, gets `agent:<agentId>:direct:<slug>`. Nerve files a `direct` key under the agent's main
 *   session (src/features/sessions/sessionKeys.ts DIRECT_RE). The slug is the Hermes session id when
 *   that is plain (letters, digits, `.`, `_`, `-`), else a hash of it; the session-key map in the
 *   state holds the real id either way.
 *
 * Keys come from clients, so they are checked before anything is looked up by them, and a Hermes
 * id is never taken from a key without going through the map or `slugOf`'s strict pattern.
 */
import { createHash } from 'node:crypto';
import { invalidRequest } from '../protocol/frames.js';

export const MAX_SESSION_KEY_LENGTH = 256;

const KEY_CHARS = /^[\x21-\x7e]+$/;
const PLAIN_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** A Hermes id usable as a key segment as it is: plain characters, and never `.` or `..`, which a URL path would read as a step. */
function isPlainId(id: string): boolean {
  return PLAIN_ID.test(id) && id !== '.' && id !== '..';
}

export class SessionKeys {
  readonly agentId: string;
  readonly mainKey: string;
  private readonly prefix: string;

  constructor(agentId: string) {
    this.agentId = agentId;
    this.prefix = `agent:${agentId}:`;
    this.mainKey = `${this.prefix}main`;
  }

  /** Check a key a client sent: printable ASCII, bounded, `agent:` shaped. Throws INVALID_REQUEST. */
  check(key: unknown, field = 'sessionKey'): string {
    if (typeof key !== 'string' || key.length === 0) throw invalidRequest(`${field} is required`);
    if (key.length > MAX_SESSION_KEY_LENGTH || !KEY_CHARS.test(key) || !key.startsWith('agent:')) {
      throw invalidRequest(`${field} is not a valid session key`);
    }
    return key;
  }

  /** Whether a key belongs to this sidecar's agent. */
  owns(key: string): boolean {
    return key.startsWith(this.prefix) && key.length > this.prefix.length;
  }

  isMain(key: string): boolean {
    return key === this.mainKey;
  }

  /** The key a Hermes session gets in Nerve, when it is not already mapped. */
  directKeyFor(hermesSessionId: string): string {
    return `${this.prefix}direct:${slugOf(hermesSessionId)}`;
  }

  /** Whether a key is a direct key of this agent (`agent:<id>:direct:<slug>`). */
  isDirect(key: string): boolean {
    return key.startsWith(`${this.prefix}direct:`) && key.length > `${this.prefix}direct:`.length;
  }

  /** The Hermes id a direct key names, when its slug is a plain id (not a hash); else null. */
  plainIdOf(key: string): string | null {
    const direct = `${this.prefix}direct:`;
    if (!key.startsWith(direct)) return null;
    const slug = key.slice(direct.length);
    return isPlainId(slug) ? slug : null;
  }
}

/** A Hermes session id as a key segment: the id itself when plain, else `h~<sha256 prefix>`. */
export function slugOf(hermesSessionId: string): string {
  if (isPlainId(hermesSessionId)) return hermesSessionId;
  return `h~${createHash('sha256').update(hermesSessionId, 'utf8').digest('hex').slice(0, 24)}`;
}
