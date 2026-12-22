/**
 * useWorkspaceFile: read a single workspace file by key, and save it over the version that was read.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { fetchGatewayRoute, gatewayRouteEpochNow, useGatewayRouteEpoch, workspaceFilesRouteKey } from '@/lib/gatewayMethods';
import { configFileName } from '../tabs/configFiles';

interface WorkspaceFileState {
  /** The agent and file all of this is about, as `workspaceFileOwner` names them; null before the first load. */
  owner: string | null;
  content: string | null;
  /** The version shown: null when there is no file behind it, undefined when the server named none. */
  mtime?: number | null;
  /** Where the read found the file, or looked for it. */
  source?: 'local' | 'gateway';
  isLoading: boolean;
  error: string | null;
  exists: boolean;
  missing?: boolean;
  readFailed?: boolean;
  /** The workspace is on the gateway, and the gateway does not offer its files. */
  unavailable?: boolean;
  /** The server says a save of this file cannot happen: it lives on a gateway that takes no writes. */
  readOnly?: boolean;
  /** A save answered "not available on this gateway": the file can be read but not written. */
  writeUnavailable?: boolean;
}

/**
 * `changed`: somebody else wrote the file since it was read. Nothing was saved, and the file is being read again.
 * `unavailable`: the gateway takes no write of this file; the draft is kept and nothing changed.
 */
export type WorkspaceFileSaveResult = 'saved' | 'stale' | 'changed' | 'error' | 'unavailable';

export function workspaceFileOwner(agentId: string, key: string): string {
  return `${agentId}|${key}`;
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

  const load = useCallback(async (key: string) => {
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
        return;
      }

      const data = await res.json().catch(() => null) as {
        ok?: boolean; content?: string; mtime?: number | null; remoteWorkspace?: boolean; error?: string; code?: string; readOnly?: boolean;
      } | null;
      if (controller.signal.aborted || requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) return;
      if (res.status === 404 && data?.ok === false && data.code === 'UNSUPPORTED_FILE') {
        setState({ ...INITIAL_STATE, owner, error: data.error || 'This gateway does not support this file.' });
        return;
      }
      if (res.status === 404 && data?.ok === false && data.error === 'File not found') {
        setState({ ...INITIAL_STATE, owner, missing: true, mtime: null, ...(data.remoteWorkspace ? { source: 'gateway' } : {}) });
        return;
      }

      // What an earlier connection's gateway said about this file ("not available", read-only) does not
      // hold on this one: read it again here instead. Any other answer is shown as before.
      if (requestConnection !== gatewayRouteEpochNow() && (isGatewayUnsupported(data) || data?.readOnly === true)) {
        setRecheck(r => ({ n: r.n + 1, reread: true }));
        return;
      }
      if (isGatewayUnsupported(data)) {
        setState({ ...INITIAL_STATE, owner, unavailable: true });
        return;
      }
      if (!res.ok || !data?.ok || typeof data.content !== 'string') throw new Error(data?.error || 'Failed to load');

      setState(s => ({
        owner, content: data.content ?? '', mtime: data.mtime, isLoading: false, error: null, exists: true,
        // A template the gateway offers for a file a local workspace lacks has no version and no place yet
        ...(data.mtime === null ? {} : { source: data.remoteWorkspace ? 'gateway' : 'local' }),
        ...(data.readOnly === true ? { readOnly: true } : {}),
        ...(s.writeUnavailable ? { writeUnavailable: true } : {}),
      }));
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }
      setState(s => ({ ...s, isLoading: false, readFailed: true, error: (err as Error).message }));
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

  const { mtime, source } = state;
  /**
   * Writes `content` over the version shown, and over no other. `onWritten` hears the text now on disk
   * as soon as the write is done, also when the tab has moved on and the result is 'stale'.
   */
  const save = useCallback(async (key: string, content: string, onWritten?: (saved: string) => void): Promise<WorkspaceFileSaveResult> => {
    const requestAgentId = agentId;
    const requestVersion = ++requestVersionRef.current;
    const requestConnection = gatewayRouteEpochNow();

    setState(s => ({ ...s, isLoading: true, error: null }));
    try {
      const res = await fetch('/api/files/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: configFileName(key), content, expectedMtime: mtime, source, agentId: requestAgentId }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; mtime?: number; content?: string; remoteWorkspace?: boolean } | null;
      if (isGatewayUnsupported(data)) {
        if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) return 'stale';
        // Not saved either way; but a refusal from an earlier connection does not hold on this one
        const sameConnection = requestConnection === gatewayRouteEpochNow();
        setState(s => ({ ...s, isLoading: false, ...(sameConnection ? { writeUnavailable: true } : {}) }));
        return 'unavailable';
      }
      if (res.status === 409) {
        if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) return 'stale';
        void load(key);
        return 'changed';
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to save');
      // Hermes writes a memory file down in its own form
      const saved = data.content ?? content;
      onWritten?.(saved);

      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return 'stale';
      }

      setState({
        ...INITIAL_STATE, owner: workspaceFileOwner(requestAgentId, key), exists: true,
        content: saved, mtime: data.mtime, source: data.remoteWorkspace ? 'gateway' : 'local',
      });
      return 'saved';
    } catch (err) {
      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return 'stale';
      }
      setState(s => ({ ...s, isLoading: false, error: (err as Error).message }));
      return 'error';
    }
  }, [agentId, load, mtime, source]);

  return { ...state, load, save };
}
