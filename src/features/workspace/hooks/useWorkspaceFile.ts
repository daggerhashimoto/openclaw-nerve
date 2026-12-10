/**
 * useWorkspaceFile: read/write a single workspace file by key.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { fetchGatewayRoute, useGatewayRouteEpoch, workspaceFilesRouteKey } from '@/lib/gatewayMethods';

interface WorkspaceFileState {
  content: string | null;
  isLoading: boolean;
  error: string | null;
  exists: boolean;
  /** The workspace is on the gateway, and the gateway does not offer its files. */
  unavailable?: boolean;
  /** The server says a save of this file cannot happen: it lives on a gateway that takes no writes. */
  readOnly?: boolean;
  /** A save answered "not available on this gateway": the file can be read but not written. */
  writeUnavailable?: boolean;
}

/** `unavailable`: the gateway takes no write of this file; the draft is kept and nothing changed. */
export type WorkspaceFileSaveResult = 'saved' | 'stale' | 'error' | 'unavailable';

const INITIAL_STATE: WorkspaceFileState = {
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

  // A refused save holds for the connection it was refused on; the next one may take it. The file
  // and any draft stay. Nothing changes on a gateway that never refuses one.
  const connection = useGatewayRouteEpoch();
  const [savedOn, setSavedOn] = useState(connection);
  if (savedOn !== connection) {
    setSavedOn(connection);
    if (state.writeUnavailable) setState(s => ({ ...s, writeUnavailable: false }));
  }

  const load = useCallback(async (key: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const requestAgentId = agentId;
    const requestVersion = ++requestVersionRef.current;
    const params = new URLSearchParams({ agentId: requestAgentId });

    setState(s => ({ ...s, isLoading: true, error: null }));
    try {
      const res = await fetchGatewayRoute(`/api/workspace/${key}?${params.toString()}`, { signal: controller.signal }, workspaceFilesRouteKey(requestAgentId));
      if (controller.signal.aborted || requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }

      if (res.status === 404) {
        setState({ content: null, isLoading: false, error: null, exists: false });
        return;
      }

      const data = await res.json().catch(() => null) as { ok?: boolean; content?: string; error?: string; readOnly?: boolean } | null;
      if (isGatewayUnsupported(data)) {
        setState({ content: null, isLoading: false, error: null, exists: false, unavailable: true });
        return;
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to load');

      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }

      setState(s => ({
        content: data.content ?? '', isLoading: false, error: null, exists: true,
        ...(data.readOnly === true ? { readOnly: true } : {}),
        ...(s.writeUnavailable ? { writeUnavailable: true } : {}),
      }));
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }
      setState(s => ({ ...s, isLoading: false, error: (err as Error).message }));
    }
  }, [agentId]);

  const save = useCallback(async (key: string, content: string): Promise<WorkspaceFileSaveResult> => {
    const requestAgentId = agentId;
    const requestVersion = ++requestVersionRef.current;

    setState(s => ({ ...s, isLoading: true, error: null }));
    try {
      const res = await fetch(`/api/workspace/${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, agentId: requestAgentId }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (isGatewayUnsupported(data)) {
        if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) return 'stale';
        setState(s => ({ ...s, isLoading: false, writeUnavailable: true }));
        return 'unavailable';
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to save');

      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return 'stale';
      }

      setState({ content, isLoading: false, error: null, exists: true });
      return 'saved';
    } catch (err) {
      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return 'stale';
      }
      setState(s => ({ ...s, isLoading: false, error: (err as Error).message }));
      return 'error';
    }
  }, [agentId]);

  return { ...state, load, save };
}
