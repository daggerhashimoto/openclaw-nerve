/**
 * Which Hermes session a Nerve session key means, through the session-key map in the state.
 *
 * - A mapped key resolves to its Hermes session.
 * - An unmapped `direct:<plain id>` key (the map was lost, say) is recovered by asking Hermes for
 *   that session.
 * - A send to an unmapped key of this agent (the main key's first send) creates a Hermes session.
 *   Creation is serialized per key, so two sends at once make one session.
 * - Listing Hermes sessions is cached briefly: Nerve asks for the session list often.
 *
 * Compression rotates a Hermes session's id while its lineage root stays (Hermes resolves an old id
 * to the live tip on reads and runs, gateway/platforms/api_server_runs.py:664
 * `_resolve_live_session_id`). The map keeps the root and the latest id seen; `noteSessionId`
 * records a rotation.
 */
import { HermesError } from '../hermes/http.js';
import type { HermesClient } from '../hermes/client.js';
import type { HermesSession } from '../hermes/types.js';
import type { Logger } from '../log.js';
import type { SessionKeys } from '../mapping/sessionKeys.js';
import { invalidRequest } from '../protocol/frames.js';
import type { SessionMapEntry, SidecarState } from '../state/store.js';

export interface DirectoryDeps {
  hermes: HermesClient;
  state: SidecarState;
  keys: SessionKeys;
  log: Logger;
  listTtlMs?: number;
}

export type BoundSession = SessionMapEntry & { sessionId: string };

/**
 * Whether Hermes refused a request because the session is gone: a run addressed to a deleted
 * (fenced) id is 409 `not_found`, a read of an unknown id 404 `session_not_found`
 * (HS-R0 captures runs-start-error-deleted-session.json, messages-error-unknown-session.json).
 */
export function isSessionGone(err: unknown): boolean {
  if (!(err instanceof HermesError)) return false;
  return (err.status === 409 && err.code === 'not_found') || (err.status === 404 && err.code === 'session_not_found');
}

/** How many Hermes sessions the list reads (one Hermes call). */
export const LISTED_SESSIONS = 200;

export class SessionDirectory {
  private readonly deps: DirectoryDeps;
  private readonly creating = new Map<string, Promise<BoundSession>>();
  private listCache: { at: number; sessions: HermesSession[] } | null = null;
  private listing: Promise<HermesSession[]> | null = null;

  constructor(deps: DirectoryDeps) {
    this.deps = deps;
  }

  get keys(): SessionKeys {
    return this.deps.keys;
  }

  /** The mapping for a key, recovering a plain direct key from Hermes; null when there is none. */
  async resolve(key: string): Promise<SessionMapEntry | null> {
    const entry = this.deps.state.session(key);
    if (entry) return entry;
    const plain = this.deps.keys.owns(key) ? this.deps.keys.plainIdOf(key) : null;
    if (!plain) return null;
    try {
      const session = await this.deps.hermes.sessions.get(plain);
      return this.adopt(key, session);
    } catch (err) {
      if (err instanceof HermesError && err.status === 404) return null;
      throw err;
    }
  }

  /** The Hermes session a send to `key` goes to, created on first use. */
  ensureForSend(key: string): Promise<BoundSession> {
    const pending = this.creating.get(key);
    if (pending) return pending;
    const work = (async () => {
      const entry = await this.resolve(key);
      if (entry?.sessionId) return entry as BoundSession;
      if (!this.deps.keys.owns(key)) throw invalidRequest(`session ${key.slice(0, 80)} does not belong to agent ${this.deps.keys.agentId}`);
      const created = await this.deps.hermes.sessions.create({});
      const bound: BoundSession = {
        key,
        sessionId: created.id,
        lineageRootId: created._lineage_root_id ?? created.id,
        hermesSessionKey: null,
        createdBySidecar: true,
        lastBoundRowId: entry?.lastBoundRowId ?? 0,
        updatedAt: Date.now(),
      };
      this.deps.state.putSession(bound);
      this.listCache = null;
      this.deps.log.info('created Hermes session', { key, sessionId: created.id });
      return bound;
    })();
    this.creating.set(key, work);
    void work.finally(() => this.creating.delete(key)).catch(() => {});
    return work;
  }

  private adopt(key: string, session: HermesSession): SessionMapEntry {
    const entry: SessionMapEntry = {
      key,
      sessionId: session.id,
      lineageRootId: session._lineage_root_id ?? session.id,
      hermesSessionKey: null,
      createdBySidecar: false,
      lastBoundRowId: 0,
      updatedAt: Date.now(),
    };
    this.deps.state.putSession(entry);
    return entry;
  }

  /** The key a listed Hermes session has in Nerve, mapping it on first sight. */
  keyFor(session: HermesSession): string {
    const root = session._lineage_root_id ?? session.id;
    const mapped = this.deps.state.sessionByHermesId(session.id) ?? this.deps.state.sessionByHermesId(root);
    if (mapped) {
      if (mapped.sessionId !== session.id && mapped.lineageRootId === root) this.noteSessionId(mapped.key, session.id);
      return mapped.key;
    }
    const key = this.deps.keys.directKeyFor(root);
    const taken = this.deps.state.session(key);
    if (taken && taken.lineageRootId !== root) {
      // Two ids with the same slug (only possible for hashed slugs): keep the first, list this one by id
      const alt = this.deps.keys.directKeyFor(session.id);
      if (!this.deps.state.session(alt)) this.adopt(alt, session);
      return alt;
    }
    if (!taken) this.adopt(key, session);
    return key;
  }

  /**
   * Record the session id Hermes answered with for a key (the live tip). Returns true when it
   * differs from the one held: the conversation rotated under compression.
   */
  noteSessionId(key: string, sessionId: string): boolean {
    const entry = this.deps.state.session(key);
    if (!entry || entry.sessionId === sessionId) return false;
    this.deps.state.putSession({ ...entry, sessionId });
    this.deps.log.info('Hermes session rotated', { key, from: entry.sessionId, to: sessionId });
    return true;
  }

  /**
   * Hermes deleted the session a key maps to. The main key loses its session (the next send makes
   * a new one); any other key loses its mapping.
   */
  forget(key: string): void {
    const entry = this.deps.state.session(key);
    if (!entry) return;
    if (this.deps.keys.isMain(key)) this.deps.state.putSession({ ...entry, sessionId: null, lineageRootId: null, createdBySidecar: false });
    else this.deps.state.deleteSession(key);
    this.listCache = null;
    this.deps.log.info('Hermes session is gone; mapping dropped', { key, sessionId: entry.sessionId });
  }

  /** Hermes' sessions, newest activity first (cached for a moment). */
  async listHermes(): Promise<HermesSession[]> {
    const ttl = this.deps.listTtlMs ?? 1_500;
    if (this.listCache && Date.now() - this.listCache.at < ttl) return this.listCache.sessions;
    if (this.listing) return this.listing;
    this.listing = (async () => {
      try {
        const { sessions } = await this.deps.hermes.sessions.list({ limit: LISTED_SESSIONS });
        const visible = sessions.filter((s) => !s.hidden && !s.archived && !s.is_internal_child);
        this.listCache = { at: Date.now(), sessions: visible };
        return visible;
      } finally {
        this.listing = null;
      }
    })();
    return this.listing;
  }

  /** Forget the cached list (a session was created or changed). */
  invalidate(): void {
    this.listCache = null;
  }
}
