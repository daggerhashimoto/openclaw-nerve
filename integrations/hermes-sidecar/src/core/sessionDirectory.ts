/**
 * Which Hermes session a Nerve session key means, through the session-key map in the state.
 *
 * - A mapped key resolves to its Hermes session.
 * - An unmapped `direct:` key (the map was lost or the mapping evicted) is found again: a plain id
 *   by asking Hermes for that session, a hashed slug among the sessions Hermes lists.
 * - One Hermes session has one key: a direct key naming a session another key maps is refused,
 *   so two run queues never drive one Hermes session.
 * - Only the main conversation gets a Hermes session made for it (on its first send, or after
 *   Hermes deleted the one it had). A send to any other key with no Hermes session is NOT_FOUND:
 *   a deleted conversation stays deleted. A card that creates conversations (HS-01) maps the new
 *   key itself before sending to it. Creation is serialized per key.
 * - Listing Hermes sessions is cached briefly: Nerve asks for the session list often.
 *
 * Compression rotates a Hermes session's id while its lineage root stays (Hermes resolves an old id
 * to the live tip on reads and runs, gateway/platforms/api_server_runs.py:664
 * `_resolve_live_session_id`). The map keeps the root and the latest id seen; `noteSessionId`
 * records a rotation.
 */
import { randomBytes } from 'node:crypto';
import { HermesError } from '../hermes/http.js';
import type { HermesClient } from '../hermes/client.js';
import type { HermesSession } from '../hermes/types.js';
import type { Logger } from '../log.js';
import type { SessionKeys } from '../mapping/sessionKeys.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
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
 * (test/fixtures/runs-start-error-deleted-session.json, messages-error-unknown-session.json).
 */
export function isSessionGone(err: unknown): boolean {
  if (!(err instanceof HermesError)) return false;
  return (err.status === 409 && err.code === 'not_found') || (err.status === 404 && err.code === 'session_not_found');
}

/** When a failed removal of an unused session is tried again (ms after the one before). */
export const DISCARD_RETRY_MS: readonly number[] = [1_000, 5_000, 30_000];

/** Removed sessions remembered, so a list Hermes answered before their removal does not show them. */
const MAX_REMEMBERED_REMOVALS = 1_000;

/** How many Hermes sessions the list shows (one Hermes call). */
export const LISTED_SESSIONS = 200;
/** Sessions read past LISTED_SESSIONS (one more call, only when Hermes has more), to fill in for those left out. */
export const LIST_BACKFILL = 50;

/**
 * A naming rule for Hermes sessions that are not plain conversations (HS-03's cron runs under
 * `agent:<id>:cron:<job>:run:<session>`, say). A group adds it from its `attach`. A session already
 * mapped keeps its key; an unmapped one gets the first rule's key, else the default `direct:` key.
 */
export interface SessionKeyRule {
  /** The key a listed Hermes session gets, or null to leave it to the next rule. Keys must be this agent's. */
  keyFor(session: HermesSession): string | null;
  /** The Hermes session id a key of this rule names, or null when the key is not this rule's. */
  sessionIdFor(key: string): string | null;
}

/** An id in Hermes' own form for the sessions it names itself (api_server.py:2585). */
export function newHermesSessionId(): string {
  return `api_${Math.floor(Date.now() / 1000)}_${randomBytes(4).toString('hex')}`;
}

/** What `chat.history` reports as the session of a conversation Hermes deleted. */
export function deletedSessionId(hermesSessionId: string): string {
  return `hermes-deleted:${hermesSessionId}`;
}

export class SessionDirectory {
  private readonly deps: DirectoryDeps;
  private readonly creating = new Map<string, Promise<BoundSession>>();
  private listCache: { at: number; page: { rows: HermesSession[]; hasMore: boolean } } | null = null;
  private listing: { generation: number; promise: Promise<{ rows: HermesSession[]; hasMore: boolean }> } | null = null;
  /** Bumped by `invalidate`: a list read that began before it is not cached. */
  private listGeneration = 0;
  private readonly rules: SessionKeyRule[] = [];
  private readonly exclusions: Array<(hermesId: string) => boolean> = [];
  /** Ids of Hermes sessions being made here now (`makeSession`), not bound to their key yet. */
  private readonly making = new Set<string>();
  /**
   * Sessions removed here (`discard`) or deleted by a group (`noteDeleted`), by id and lineage root,
   * newest last: a list Hermes answered before a removal still holds them.
   */
  private readonly removed = new Set<string>();
  /** Removals of unused sessions waiting to be tried again (`discard`). */
  private readonly discarding = new Set<{ timer: ReturnType<typeof setTimeout>; release: () => void }>();
  private closed = false;

  constructor(deps: DirectoryDeps) {
    this.deps = deps;
  }

  get keys(): SessionKeys {
    return this.deps.keys;
  }

  /**
   * Leave the Hermes sessions `exclude` says yes to (by id or lineage root id) out of `listHermes`,
   * so they never reach the session list: a group's own throwaway sessions. Returns its removal. The
   * server adds each enabled group's `excludeSession`.
   */
  excludeSessions(exclude: (hermesId: string) => boolean): () => void {
    this.exclusions.push(exclude);
    this.invalidate();
    return () => {
      const at = this.exclusions.indexOf(exclude);
      if (at >= 0) this.exclusions.splice(at, 1);
      this.invalidate();
    };
  }

  private excluded(session: HermesSession): boolean {
    for (const exclude of this.exclusions) {
      try {
        if (exclude(session.id) || (session._lineage_root_id && exclude(session._lineage_root_id))) return true;
      } catch (err) {
        this.deps.log.warn('a session exclusion failed; the session is listed', { error: err });
      }
    }
    return false;
  }

  /** Add a naming rule (see SessionKeyRule); returns its removal. */
  addKeyRule(rule: SessionKeyRule): () => void {
    this.rules.push(rule);
    return () => {
      const at = this.rules.indexOf(rule);
      if (at >= 0) this.rules.splice(at, 1);
    };
  }

  private ruleKeyFor(session: HermesSession): string | null {
    for (const rule of this.rules) {
      const key = rule.keyFor(session);
      if (key && this.deps.keys.owns(key)) return key;
    }
    return null;
  }

  private ruleSessionIdFor(key: string): string | null {
    for (const rule of this.rules) {
      const id = rule.sessionIdFor(key);
      if (id) return id;
    }
    return null;
  }

  /**
   * The mapping for a key, finding an unmapped direct key again from Hermes; null when there is
   * none. A plain direct key whose session Hermes does not have answers an unstored tombstone
   * (`sessionId` null, `goneSessionId` set). Throws INVALID_REQUEST for a direct key naming a
   * session another key maps.
   *
   * A key mapped while Hermes was being asked (by a read or a send that got there first, or by a
   * card) keeps that mapping: the late answer neither overwrites it nor reports it deleted.
   */
  async resolve(key: string): Promise<SessionMapEntry | null> {
    const entry = this.deps.state.session(key);
    if (entry) return entry;
    if (!this.deps.keys.owns(key)) return null;
    const mappedSince = () => this.deps.state.session(key);
    const ruled = this.ruleSessionIdFor(key);
    if (ruled) {
      this.refuseAlias(key, [ruled]);
      let session: HermesSession;
      try {
        session = await this.deps.hermes.sessions.get(ruled);
      } catch (err) {
        if (err instanceof HermesError && err.status === 404) return mappedSince() ?? this.tombstone(key, ruled);
        throw err;
      }
      return mappedSince() ?? this.adopt(key, session);
    }
    const plain = this.deps.keys.plainIdOf(key);
    if (plain) {
      this.refuseAlias(key, [plain]);
      let session: HermesSession;
      try {
        session = await this.deps.hermes.sessions.get(plain);
      } catch (err) {
        if (err instanceof HermesError && err.status === 404) return mappedSince() ?? this.tombstone(key, plain);
        throw err;
      }
      return mappedSince() ?? this.adopt(key, session);
    }
    if (this.deps.keys.isDirect(key)) {
      // A hashed slug: the session is one of those Hermes lists, under the same slug
      const session = (await this.listHermes()).find((s) => this.deps.keys.directKeyFor(s._lineage_root_id ?? s.id) === key
        || this.deps.keys.directKeyFor(s.id) === key);
      const since = mappedSince();
      if (since) return since;
      if (session) return this.adopt(key, session);
    }
    return null;
  }

  private tombstone(key: string, goneSessionId: string): SessionMapEntry {
    return {
      key, sessionId: null, lineageRootId: null, hermesSessionKey: null, createdBySidecar: false,
      lastBoundRowId: 0, updatedAt: Date.now(), goneSessionId,
    };
  }

  /** Refuse `key` when another key already maps one of these Hermes ids. */
  private refuseAlias(key: string, ids: readonly string[]): void {
    for (const id of ids) {
      const other = this.deps.state.sessionByHermesId(id);
      if (other && other.key !== key) {
        throw invalidRequest(`Hermes session ${id.slice(0, 128)} is the conversation ${other.key}; use that key`);
      }
    }
  }

  /**
   * The Hermes session a send to `key` goes to. The main conversation gets one made when it has
   * none; any other key with no Hermes session is NOT_FOUND.
   */
  ensureForSend(key: string): Promise<BoundSession> {
    const pending = this.creating.get(key);
    if (pending) return pending;
    const work = (async () => {
      const entry = await this.resolve(key);
      if (entry?.sessionId) return entry as BoundSession;
      if (!this.deps.keys.owns(key)) throw invalidRequest(`session ${key.slice(0, 80)} does not belong to agent ${this.deps.keys.agentId}`);
      if (!this.deps.keys.isMain(key)) {
        throw new MethodError(ErrorCodes.NOT_FOUND, entry?.goneSessionId ? 'this Hermes session was deleted' : 'this conversation has no Hermes session');
      }
      const { session: created, done } = await this.makeSession();
      try {
        // Mapped to a session while this one was made (a card reset the conversation, say): send
        // there, and remove the empty session made here so it does not show up as a conversation
        const since = this.deps.state.session(key);
        if (since?.sessionId) {
          this.removeUnused(created.id, done);
          return since as BoundSession;
        }
        const bound = this.bindMade(key, created, { lastBoundRowId: entry?.lastBoundRowId ?? 0 });
        done();
        this.deps.log.info('created Hermes session', { key, sessionId: created.id });
        return bound;
      } catch (err) {
        this.removeUnused(created.id, done);
        throw err;
      }
    })();
    this.creating.set(key, work);
    void work.finally(() => this.creating.delete(key)).catch(() => {});
    return work;
  }

  /**
   * Make a Hermes session with an id chosen here (`newHermesSessionId`), retried once with another
   * id when Hermes has that one already. From before the POST until `done()` the id is left out of
   * `listHermes`, so a listing while it is being made cannot give it a key of its own: bind it with
   * `bindMade`, then call `done`. For every session the sidecar makes for a conversation (a send to
   * main, sessions.create, a reset).
   */
  async makeSession(options: { title?: string | null } = {}): Promise<{ session: HermesSession; done: () => void }> {
    for (let attempt = 0; ; attempt++) {
      const id = newHermesSessionId();
      this.making.add(id);
      try {
        const session = await this.deps.hermes.sessions.create({ id, ...(options.title ? { title: options.title } : {}) });
        return { session, done: () => this.making.delete(id) };
      } catch (err) {
        // No answer: Hermes may have made it. Remove it if it is there (a 404 says it never was),
        // keeping the id out of the list until that is settled, so nothing is left behind
        if (err instanceof HermesError && (err.kind === 'network' || err.kind === 'timeout')) {
          this.discard(id, () => this.making.delete(id));
          throw err;
        }
        this.making.delete(id);
        const taken = err instanceof HermesError && err.status === 409 && (err.code === 'session_exists' || err.code === 'session_deleted');
        if (!taken || attempt > 0) throw err;
      }
    }
  }

  /**
   * Remove a Hermes session made here that no key will use, keeping it out of the list until Hermes
   * confirms it is gone (a 404 says so too), then `release` (which ends that). A failed removal is
   * tried again (DISCARD_RETRY_MS); after the last try, or at close, it is let go and shows as a
   * conversation of its own.
   */
  discard(sessionId: string, release: () => void): void {
    const finish = (gone: boolean) => {
      // A list read while it was being removed may hold it: read again before it can show, and a
      // read Hermes answered before the removal never shows it (Hermes never gives the id out again)
      if (gone) this.noteRemoved(sessionId);
      this.invalidate();
      release();
    };
    const attempt = (tries: number): void => {
      void this.removeSession(sessionId).then((gone) => {
        if (gone) return finish(true);
        if (this.closed || tries >= DISCARD_RETRY_MS.length) {
          this.deps.log.warn('left an unused Hermes session in Hermes', { sessionId });
          return finish(false);
        }
        const slot = {
          release: () => finish(false),
          timer: setTimeout(() => {
            this.discarding.delete(slot);
            attempt(tries + 1);
          }, DISCARD_RETRY_MS[tries]),
        };
        slot.timer.unref();
        this.discarding.add(slot);
      });
    };
    attempt(0);
  }

  /**
   * Delete a session; true once Hermes no longer has it: it answered `deleted: true`, or 404 (it had
   * none). An answer that does not confirm it is not taken as removal.
   */
  private async removeSession(sessionId: string): Promise<boolean> {
    try {
      const deleted = await this.deps.hermes.sessions.delete(sessionId);
      if (!deleted) this.deps.log.warn('Hermes did not confirm it removed an unused session', { sessionId });
      return deleted;
    } catch (err) {
      if (err instanceof HermesError && err.status === 404) return true;
      this.deps.log.warn('could not remove an unused Hermes session', { sessionId, error: err });
      return false;
    }
  }

  private noteRemoved(sessionId: string): void {
    this.removed.add(sessionId);
    while (this.removed.size > MAX_REMEMBERED_REMOVALS) this.removed.delete(this.removed.values().next().value as string);
  }

  /**
   * A group deleted a Hermes session (Hermes answered `deleted: true`, or 404: it had none): a list
   * Hermes answered before the delete never shows it, nor maps it to a key. Hermes deletes a session
   * with its whole compression lineage (gateway/platforms/api_server_store.py:56-57), so pass the
   * lineage root too when it is known: a list can hold a tip the group never saw. Call it only for
   * a deletion Hermes confirmed: Hermes never gives a deleted id out again, so the note stays true.
   * Drop the key's mapping with `forget` as well.
   */
  noteDeleted(sessionId: string, lineageRootId?: string | null): void {
    this.noteRemoved(sessionId);
    if (lineageRootId && lineageRootId !== sessionId) this.noteRemoved(lineageRootId);
    this.invalidate();
  }

  /** Whether a listed session was removed here or deleted by a group, by its id or its lineage root. */
  private isRemoved(session: HermesSession): boolean {
    const root = session._lineage_root_id;
    return this.removed.has(session.id) || (typeof root === 'string' && this.removed.has(root));
  }

  /** At shutdown: stop the removals still to be tried, and let their sessions go. */
  close(): void {
    this.closed = true;
    for (const slot of this.discarding) {
      clearTimeout(slot.timer);
      slot.release();
    }
    this.discarding.clear();
  }

  /**
   * Bind `key` to a Hermes session made here (`makeSession`). A key that something else gave the
   * session while it was being made (an untouched direct mapping: not made here, no send under it)
   * is taken back first, so the session has one key; one that has been used meanwhile keeps it, and
   * this throws UNAVAILABLE (retryable). Also UNAVAILABLE when the session map would not keep the
   * mapping. The caller removes the session when this throws.
   */
  bindMade(key: string, session: HermesSession, init: { lastBoundRowId?: number } = {}): BoundSession {
    const { state } = this.deps;
    for (const id of new Set([session.id, session._lineage_root_id ?? session.id])) {
      const holder = state.sessionByHermesId(id);
      if (!holder || holder.key === key) continue;
      const untouched = !holder.createdBySidecar && state.sendsForSession(holder.key).length === 0;
      if (!untouched) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'the new Hermes session was taken up under another key; try again', { retryable: true });
      }
      state.deleteSession(holder.key);
    }
    const bound: BoundSession = {
      key,
      sessionId: session.id,
      lineageRootId: session._lineage_root_id ?? session.id,
      hermesSessionKey: null,
      createdBySidecar: true,
      lastBoundRowId: init.lastBoundRowId ?? 0,
      goneSessionId: null,
      updatedAt: Date.now(),
    };
    state.putSession(bound);
    if (state.session(key)?.sessionId !== session.id) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar\'s session map is full; remove sessions you no longer need', { retryable: true });
    }
    this.invalidate();
    return bound;
  }

  /**
   * Remove a session made here that no key took (`discard`). A session another key holds by now (it
   * was read, or used, under its own key meanwhile) is that key's conversation: it is kept, and
   * listed again.
   */
  private removeUnused(sessionId: string, done: () => void): void {
    if (this.deps.state.sessionByHermesId(sessionId)) {
      this.invalidate();
      done();
      return;
    }
    this.discard(sessionId, done);
  }

  private adopt(key: string, session: HermesSession): SessionMapEntry {
    this.refuseAlias(key, [session.id, session._lineage_root_id ?? session.id]);
    const entry: SessionMapEntry = {
      key,
      sessionId: session.id,
      lineageRootId: session._lineage_root_id ?? session.id,
      hermesSessionKey: null,
      createdBySidecar: false,
      lastBoundRowId: 0,
      updatedAt: Date.now(),
      goneSessionId: null,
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
    const ruled = this.ruleKeyFor(session);
    if (ruled && !this.deps.state.session(ruled)) {
      this.adopt(ruled, session);
      return ruled;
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
   * differs from the one held: the conversation rotated under compression. With
   * `expectedSessionId` (the id a read started from), nothing changes unless the key still maps
   * that id: a late answer never takes a key back from a session it moved to since.
   */
  noteSessionId(key: string, sessionId: string, expectedSessionId?: string | null): boolean {
    const entry = this.deps.state.session(key);
    if (!entry || entry.sessionId === sessionId) return false;
    if (expectedSessionId !== undefined && entry.sessionId !== expectedSessionId) return false;
    this.deps.state.putSession({ ...entry, sessionId });
    this.deps.log.info('Hermes session rotated', { key, from: entry.sessionId, to: sessionId });
    return true;
  }

  /**
   * Hermes deleted the session a key maps to. The main key keeps a tombstone (its next send makes
   * a new session); any other key loses its mapping. With `expectedSessionId`, nothing changes
   * unless the key still maps that id. Returns whether it forgot.
   */
  forget(key: string, expectedSessionId?: string | null): boolean {
    const entry = this.deps.state.session(key);
    if (!entry) return expectedSessionId === undefined;
    if (expectedSessionId !== undefined && entry.sessionId !== expectedSessionId) return false;
    if (this.deps.keys.isMain(key)) {
      this.deps.state.putSession({
        ...entry, sessionId: null, lineageRootId: null, createdBySidecar: false,
        goneSessionId: entry.sessionId ?? entry.goneSessionId ?? null,
      });
    } else {
      this.deps.state.deleteSession(key);
    }
    this.invalidate();
    this.deps.log.info('Hermes session is gone; mapping dropped', { key, sessionId: entry.sessionId });
    return true;
  }

  /**
   * Remember that Hermes deleted the conversation under a direct key (`forget` dropped its mapping):
   * later reads answer it as deleted without asking Hermes again, and a hashed key, which cannot be
   * traced back to its id, still names the deletion. Only for a deletion Hermes confirmed (a read or
   * a run refused for a gone session), never for a lookup that found nothing: Hermes never gives a
   * deleted id out again, so the tombstone stays true. Main keeps its own. Bounded like every direct
   * mapping: it can be evicted.
   */
  rememberGone(key: string, goneSessionId: string): void {
    if (!this.deps.keys.isDirect(key) || this.deps.state.session(key)) return;
    this.deps.state.putSession({
      key, sessionId: null, lineageRootId: null, hermesSessionKey: null, createdBySidecar: false,
      lastBoundRowId: 0, updatedAt: Date.now(), goneSessionId,
    });
  }

  /** Hermes' sessions, newest activity first (cached for a moment). */
  async listHermes(): Promise<HermesSession[]> {
    return (await this.listHermesPage()).sessions;
  }

  /**
   * Hermes' sessions, newest activity first (cached for a moment), up to LISTED_SESSIONS:
   * - `truncated`: Hermes holds more than were shown, or may: true whenever Hermes' first read said
   *   it has more or filled its window, even when the backfill brought the rest (two reads are two
   *   queries);
   * - `oldestActive`: a read boundary, the `last_active` of the oldest unpinned session the read
   *   went through (Hermes adds pinned ones after its window); null when there is none. When
   *   `truncated` is false the list came from one query, which held every unpinned session last
   *   active after it. It does not prove a session missing from `sessions` is absent from Hermes:
   *   `sessions` leaves some out (below), and a list from two queries can miss one that moved.
   * Hidden, archived and delegate-child sessions are left out, as are the ones a group excludes
   * (`excludeSession`), those being made here (`makeSession`) until they are bound, and those removed
   * here (`discard`) or deleted by a group (`noteDeleted`), by id or lineage root; all apply to a
   * cached list too. When Hermes has more than LISTED_SESSIONS, up to LIST_BACKFILL more are read
   * once (one more request), so the sessions left out do not shrink the list. Pinned sessions Hermes
   * adds after its window are kept on top of the LISTED_SESSIONS shown.
   */
  async listHermesPage(): Promise<{ sessions: HermesSession[]; truncated: boolean; oldestActive: number | null }> {
    const ttl = this.deps.listTtlMs ?? 1_500;
    if (this.listCache && Date.now() - this.listCache.at < ttl) return this.shown(this.listCache.page);
    const generation = this.listGeneration;
    if (this.listing && this.listing.generation === generation) return this.shown(await this.listing.promise);
    const promise = (async () => {
      const first = await this.deps.hermes.sessions.list({ limit: LISTED_SESSIONS });
      let rows = first.sessions;
      // Each Hermes page is its own LIMIT/OFFSET query (persistence/sqlite/conversation/_store/
      // sessions.py:1411-1412): a session can move between two of them. Hermes' window is the first
      // LISTED_SESSIONS rows by activity, pinned ones included, with the pinned sessions outside it
      // appended after (sessions.py:1436-1461), and its has_more counts unpinned rows only: a full
      // window can hold more than it says. So the backfill reads on from the window's end (not from
      // the end of an answer with pins appended) whenever the answer fills the window, and a list
      // made from two reads is never complete
      let backfilled = false;
      let backfillFailed = false;
      if (first.hasMore || first.sessions.length >= LISTED_SESSIONS) {
        try {
          const more = await this.deps.hermes.sessions.list({ limit: LIST_BACKFILL, offset: LISTED_SESSIONS });
          const seen = new Set(rows.map((s) => s.id));
          rows = [...rows, ...more.sessions.filter((s) => !seen.has(s.id))];
        } catch (err) {
          // The first page Hermes gave is still the list: shown as cut short, and read again next time
          this.deps.log.warn('could not read more of the session list; showing the first page', { error: err });
          backfillFailed = true;
        }
        backfilled = true;
      }
      const page = { rows, hasMore: first.hasMore || backfilled };
      // A list read that began before a change, or whose backfill failed, is not kept: the next read asks again
      if (generation === this.listGeneration && !backfillFailed) this.listCache = { at: Date.now(), page };
      return page;
    })();
    const listing = { generation, promise };
    this.listing = listing;
    void promise.finally(() => {
      if (this.listing === listing) this.listing = null;
    }).catch(() => {});
    return this.shown(await promise);
  }

  /** Hermes' rows as the list shows them, applying what changes between reads (exclusions, sessions being made). */
  private shown(page: { rows: HermesSession[]; hasMore: boolean }): { sessions: HermesSession[]; truncated: boolean; oldestActive: number | null } {
    const sessions: HermesSession[] = [];
    let windowed = 0;
    let oldestActive: number | null = null;
    let cut = false;
    for (const row of page.rows) {
      // Hermes adds its pinned sessions after the activity window (sessions.py:1436-1461): they are
      // part of its answer, not overflow, so they are kept on top of the LISTED_SESSIONS shown, and
      // say nothing about where the window stopped
      const pinned = row.pinned === true;
      if (!pinned && windowed >= LISTED_SESSIONS) {
        cut = true;
        continue;
      }
      if (!pinned && typeof row.last_active === 'number') oldestActive = row.last_active;
      if (row.hidden || row.archived || row.is_internal_child || this.making.has(row.id) || this.isRemoved(row) || this.excluded(row)) continue;
      sessions.push(row);
      if (!pinned) windowed += 1;
    }
    return { sessions, truncated: page.hasMore || cut, oldestActive };
  }

  /** Forget the cached list (a session was created or changed). */
  invalidate(): void {
    this.listCache = null;
    this.listGeneration += 1;
  }
}
