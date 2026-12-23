/**
 * useWorkspaceFile: read a single workspace file by key, and save it over the version that was read and
 * over no other.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { fetchGatewayRoute, gatewayRouteEpochNow, useGatewayRouteEpoch, workspaceFilesRouteKey } from '@/lib/gatewayMethods';

interface WorkspaceFileState {
  /** The agent and file all of this is about, as `workspaceFileOwner` names them; null before the first load. */
  owner: string | null;
  content: string | null;
  /** The version shown: null when there is no file behind it, undefined when the server named none. */
  mtime?: number | null;
  /** When this text replaced another one, and the agent that did it when that is known. */
  changed?: FileChange;
  isLoading: boolean;
  /** Why the last read failed. A save says so in its result. */
  error: string | null;
  exists: boolean;
  missing?: boolean;
  readFailed?: boolean;
  /** The gateway keeps no such file at all. */
  unsupported?: boolean;
  /** The workspace is on the gateway, and the gateway does not offer its files. */
  unavailable?: boolean;
  /** The server says a save of this file cannot happen: it lives on a gateway that takes no writes. */
  readOnly?: boolean;
  /** A save answered "not available on this gateway": the file can be read but not written. */
  writeUnavailable?: boolean;
}

/** When a text became what it is, in ms, and who made it so. Null where nobody knows. */
export interface FileChange {
  at: number | null;
  by: string | null;
}

/**
 * `changed`: somebody else wrote the file since it was read. Nothing was saved, and the newer text has been read.
 * `unavailable`: the gateway takes no write of this file, and nothing changed.
 * An error says why nothing was written.
 */
export type WorkspaceFileSaveResult = 'saved' | 'stale' | 'changed' | 'unavailable' | { error: string };

interface SaveOptions {
  /** The text this was made from. A newer version that reads the same is saved over without asking. */
  madeFrom?: string;
  /** There is no such file yet: it is written only while that is so. */
  isNew?: boolean;
  /** Hears the text now on disk as soon as the write is done, also when the result is 'stale'. */
  onWritten?: (saved: string) => void;
}

export function workspaceFileOwner(agentId: string, key: string): string {
  return `${agentId}|${key}`;
}

/**
 * When a text was written. The file knows best, unless its time went backwards: then an older copy was
 * put in its place, and only the event says when that was.
 */
function changedAt(mtime: number | null | undefined, before: number | null | undefined, cause: FileChange | undefined): number | null {
  if (typeof mtime !== 'number') return cause?.at ?? null;
  return typeof before === 'number' && mtime < before ? cause?.at ?? null : mtime;
}

const INITIAL_STATE: WorkspaceFileState = {
  owner: null,
  content: null,
  isLoading: false,
  error: null,
  exists: false,
};

/** Hook to read and write a single file in the agent workspace via the gateway API. */
export function useWorkspaceFile(agentId: string) {
  const [state, setState] = useState<WorkspaceFileState>(INITIAL_STATE);
  const abortRef = useRef<AbortController>(undefined);
  const requestVersionRef = useRef(0);
  const agentIdRef = useRef(agentId);

  useEffect(() => {
    agentIdRef.current = agentId;
    requestVersionRef.current += 1;
    abortRef.current?.abort();
    setState(INITIAL_STATE);

    return () => abortRef.current?.abort();
  }, [agentId]);

  // What the gateway said about this file holds for one connection. On the next: a refused save is
  // forgotten, a file that could not be read is read again, and a read-only file is asked again
  // whether it can be saved, keeping what is shown and any draft. Nothing happens on a gateway that
  // never said any of it.
  const connection = useGatewayRouteEpoch();
  const [seenOn, setSeenOn] = useState(connection);
  const [recheck, setRecheck] = useState<{ n: number; reread: boolean }>({ n: 0, reread: false });
  if (seenOn !== connection) {
    setSeenOn(connection);
    if (state.writeUnavailable) setState(s => ({ ...s, writeUnavailable: false }));
    if (state.unavailable || state.readOnly) setRecheck(r => ({ n: r.n + 1, reread: Boolean(state.unavailable) }));
  }
  const lastKeyRef = useRef<string | null>(null);
  /** Counts read-only rechecks, so only the newest one may change what is shown. */
  const recheckSeqRef = useRef(0);

  /** The version last read or saved. State would be a render behind for a save that follows a read. */
  const versionRef = useRef<{ owner: string; mtime: number | null | undefined } | null>(null);

  /** Reads the file, and answers with its text: '' when there is none, null when it could not be read. */
  const load = useCallback(async (key: string, cause?: FileChange): Promise<string | null> => {
    const switchingFile = lastKeyRef.current !== key;
    lastKeyRef.current = key;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const requestAgentId = agentId;
    const requestVersion = ++requestVersionRef.current;
    const requestConnection = gatewayRouteEpochNow();
    const params = new URLSearchParams({ agentId: requestAgentId });

    // A refresh can keep the current file. A new selection must never show its predecessor.
    const owner = workspaceFileOwner(requestAgentId, key);
    setState(s => ({ ...(switchingFile ? INITIAL_STATE : s), owner, isLoading: true, missing: false, error: null }));
    try {
      const res = await fetchGatewayRoute(`/api/workspace/${key}?${params.toString()}`, { signal: controller.signal }, workspaceFilesRouteKey(requestAgentId));
      if (controller.signal.aborted || requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return null;
      }

      const data = await res.json().catch(() => null) as {
        ok?: boolean; content?: string; mtime?: number | null; remoteWorkspace?: boolean; error?: string; code?: string; readOnly?: boolean;
      } | null;
      if (controller.signal.aborted || requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) return null;
      if (res.status === 404 && data?.ok === false && data.code === 'UNSUPPORTED_FILE') {
        setState({ ...INITIAL_STATE, owner, unsupported: true });
        return null;
      }
      if (res.status === 404 && data?.ok === false && data.error === 'File not found') {
        versionRef.current = { owner, mtime: null };
        setState(s => ({ ...INITIAL_STATE, owner, missing: true, mtime: null, changed: s.missing ? s.changed : { at: cause?.at ?? null, by: cause?.by ?? null } }));
        return '';
      }

      // What an earlier connection's gateway said about this file ("not available", read-only) does not
      // hold on this one: read it again here instead. Any other answer is shown as before.
      if (requestConnection !== gatewayRouteEpochNow() && (isGatewayUnsupported(data) || data?.readOnly === true)) {
        setRecheck(r => ({ n: r.n + 1, reread: true }));
        return null;
      }
      if (isGatewayUnsupported(data)) {
        setState({ ...INITIAL_STATE, owner, unavailable: true });
        return null;
      }
      if (!res.ok || !data?.ok || typeof data.content !== 'string') throw new Error(data?.error || 'Failed to load');

      const { content, mtime } = data;
      versionRef.current = { owner, mtime };
      setState(s => ({
        owner, content, mtime, isLoading: false, error: null, exists: true,
        // Events of the operator's own saves come back with the text that is shown already
        changed: s.content === content && s.changed ? s.changed : { at: changedAt(mtime, s.mtime, cause), by: cause?.by ?? null },
        ...(data.readOnly === true ? { readOnly: true } : {}),
        ...(s.writeUnavailable ? { writeUnavailable: true } : {}),
      }));
      return content;
    } catch (err) {
      if ((err as Error).name === 'AbortError') return null;
      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return null;
      }
      setState(s => ({ ...s, isLoading: false, readFailed: true, error: (err as Error).message }));
      return null;
    }
  }, [agentId]);

  /** Whether the shown read-only file can be saved on this connection; only `readOnly` may change. */
  const recheckReadOnly = useCallback(async (key: string) => {
    const requestAgentId = agentId;
    const requestConnection = gatewayRouteEpochNow();
    const requestVersion = requestVersionRef.current;
    const seq = ++recheckSeqRef.current;
    const params = new URLSearchParams({ agentId: requestAgentId });
    try {
      const res = await fetchGatewayRoute(`/api/workspace/${key}?${params.toString()}`, undefined, workspaceFilesRouteKey(requestAgentId));
      const data = await res.json().catch(() => null) as { ok?: boolean; readOnly?: boolean } | null;
      // Only the newest recheck, on the connection it was made on, for the file still shown, counts
      const current = seq === recheckSeqRef.current && requestConnection === gatewayRouteEpochNow()
        && requestVersion === requestVersionRef.current && agentIdRef.current === requestAgentId && lastKeyRef.current === key;
      if (!current || !res.ok || !data?.ok || isGatewayUnsupported(data)) return;
      if (data.readOnly !== true) setState(s => (s.readOnly ? { ...s, readOnly: undefined } : s));
    } catch {
      // Keep what is shown
    }
  }, [agentId]);

  useEffect(() => {
    const key = lastKeyRef.current;
    if (recheck.n === 0 || !key) return;
    void (recheck.reread ? load(key) : recheckReadOnly(key));
  }, [recheck, load, recheckReadOnly]);

  /** Writes `content` over the version last read, and over no other. */
  const save = useCallback(async (key: string, content: string, { madeFrom, isNew = false, onWritten }: SaveOptions = {}): Promise<WorkspaceFileSaveResult> => {
    const requestAgentId = agentId;
    const owner = workspaceFileOwner(requestAgentId, key);
    let requestVersion = ++requestVersionRef.current;
    const requestConnection = gatewayRouteEpochNow();
    const gone = () => requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId;

    const send = async () => {
      const version = isNew ? null : versionRef.current?.owner === owner ? versionRef.current.mtime : undefined;
      const res = await fetch(`/api/workspace/${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, expectedMtime: version, agentId: requestAgentId }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; mtime?: number | null; content?: string } | null;
      return { res, data };
    };

    setState(s => ({ ...s, isLoading: true }));
    try {
      let { res, data } = await send();
      if (res.status === 409) {
        if (gone()) return 'stale';
        const read = load(key);
        requestVersion = requestVersionRef.current;
        const there = await read;
        if (gone()) return 'stale';
        if (there === null) return { error: 'It changed in the meantime, and the new version could not be read.' };
        if (there !== madeFrom) return 'changed';
        // Another version of the same text: there is nothing to decide, so it goes over that one
        requestVersion = ++requestVersionRef.current;
        setState(s => ({ ...s, isLoading: true }));
        ({ res, data } = await send());
      }
      if (isGatewayUnsupported(data)) {
        if (gone()) return 'stale';
        // Not saved either way; but a refusal from an earlier connection does not hold on this one
        const sameConnection = requestConnection === gatewayRouteEpochNow();
        setState(s => ({ ...s, isLoading: false, ...(sameConnection ? { writeUnavailable: true } : {}) }));
        return 'unavailable';
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to save');
      // Hermes writes a memory file down in its own form
      const saved = data.content ?? content;
      const mtime = data.mtime;
      // Beside the state below, so nobody draws the one without the other
      onWritten?.(saved);

      if (gone()) return 'stale';
      versionRef.current = { owner, mtime };
      setState({ ...INITIAL_STATE, owner, exists: true, content: saved, mtime, changed: { at: null, by: null } });
      return 'saved';
    } catch (err) {
      if (gone()) return 'stale';
      setState(s => ({ ...s, isLoading: false }));
      return { error: (err as Error).message };
    }
  }, [agentId, load]);

  return { ...state, load, save };
}
