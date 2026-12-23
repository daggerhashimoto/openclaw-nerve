/**
 * useWorkspaceFiles: which of an agent's files exist, for the index. It reads names and no text.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useGatewayRouteEpoch } from '@/lib/gatewayMethods';

/** Whether each file exists, by its key. */
export type FilesThatExist = Readonly<Record<string, boolean>>;

interface Listing {
  files: FilesThatExist;
  /** The workspace is on the gateway's machine. */
  remote: boolean;
}

/** The last answer for each agent, so going back to one shows its index at once. */
const listings = new Map<string, Listing>();

/** Forget every answer (tests). */
export function resetWorkspaceFiles(): void {
  listings.clear();
}

interface Answer {
  agentId: string;
  listing: Listing | null;
  error: string | null;
}

/** `changes` is any value that is new when one of the agent's files was made, changed or deleted. */
export function useWorkspaceFiles(agentId: string, { active = true, changes }: { active?: boolean; changes?: unknown } = {}) {
  const [answer, setAnswer] = useState<Answer>(() => ({ agentId, listing: listings.get(agentId) ?? null, error: null }));
  if (answer.agentId !== agentId) setAnswer({ agentId, listing: listings.get(agentId) ?? null, error: null });
  const connection = useGatewayRouteEpoch();
  /** Reads are numbered. `noted` is the last one that was asked for before somebody made or found a file. */
  const request = useRef(0);
  const noted = useRef(0);

  const read = useCallback(async () => {
    if (!agentId) return;
    for (;;) {
      const mine = ++request.current;
      let next: Omit<Answer, 'agentId'>;
      try {
        const res = await fetch(`/api/workspace?${new URLSearchParams({ agentId })}`);
        const data = await res.json().catch(() => null) as { ok?: boolean; files?: { key: string; exists: boolean }[]; remoteWorkspace?: boolean; error?: string } | null;
        if (!res.ok || !data?.ok || !Array.isArray(data.files)) throw new Error(data?.error || `HTTP ${res.status}`);
        const files = Object.fromEntries(data.files.map((file) => [file.key, file.exists]));
        next = { listing: { files, remote: data.remoteWorkspace === true }, error: null };
      } catch (err) {
        next = { listing: listings.get(agentId) ?? null, error: (err as Error).message };
      }
      if (mine !== request.current) return;
      // It may not know the file that was made meanwhile
      if (mine <= noted.current) continue;
      if (next.listing) listings.set(agentId, next.listing);
      setAnswer({ agentId, ...next });
      return;
    }
  }, [agentId]);

  useEffect(() => {
    if (active) void read();
  }, [active, connection, changes, read]);
  useEffect(() => () => { request.current += 1; }, []);

  /** Somebody just made or found this file, or found it gone. */
  const note = useCallback((key: string, exists: boolean) => {
    const listing = listings.get(agentId);
    if (!listing || listing.files[key] === exists) return;
    noted.current = request.current;
    const next = { ...listing, files: { ...listing.files, [key]: exists } };
    listings.set(agentId, next);
    setAnswer((now) => (now.agentId === agentId ? { ...now, listing: next } : now));
  }, [agentId]);

  const { listing, error } = answer.agentId === agentId ? answer : { listing: null, error: null };
  // A gateway that did not answer is reported as a workspace without a single file. That says nothing.
  const files = listing && !(listing.remote && Object.values(listing.files).every((exists) => !exists)) ? listing.files : null;
  return { known: listing !== null, files, remote: listing?.remote ?? false, error, read, note };
}
