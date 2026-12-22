import { useCallback, useEffect, useRef, useState } from 'react';

/** A pause in typing this long starts the search. */
const TYPING_PAUSE_MS = 120;
/** A search that takes longer than this shows that it is running. */
const SLOW_AFTER_MS = 400;

export interface FileSearchResult {
  /** Relative path from the workspace root. */
  path: string;
  type: 'file' | 'directory';
  /** True for files that do not open as text. */
  binary?: boolean;
  /** The parts of `path` that matched, as [start, end) offsets. */
  matches: Array<[number, number]>;
}

export interface FileSearchAnswer {
  /** The best matches, best first. */
  results: FileSearchResult[];
  /** Everything that matched, including what is not in `results`. */
  total: number;
  /** The workspace was too large to look at every file. */
  truncated: boolean;
  /** `top-level` when the workspace is on the gateway, which only lists the files at its top. */
  scope: 'workspace' | 'top-level';
}

/**
 * What was last searched for in each workspace. The bar opens with it, so the next result is one step
 * away: on a phone, opening a file closes the whole panel and the search with it.
 */
const lastQueries = new Map<string, string>();

async function fetchAnswer(url: string, signal: AbortSignal): Promise<FileSearchAnswer> {
  const response = await fetch(url, { signal, cache: 'no-store' });
  const payload = await response.json() as Partial<FileSearchAnswer> & { ok?: boolean };
  if (!response.ok || !payload.ok || !Array.isArray(payload.results)) throw new Error('File search failed');
  return payload as FileSearchAnswer;
}

export type FileSearchState = ReturnType<typeof useFileSearch>;

/**
 * The search of the file tree panel: its text, and the files and folders of the workspace whose names match it.
 * It closes when the panel does and when the workspace changes.
 */
export function useFileSearch(agentId: string, showHiddenEntries: boolean, panelOpen: boolean) {
  /** Null while the search bar is closed. */
  const [query, setQueryState] = useState<string | null>(null);
  /** How the last search ended. Without an answer, it failed. */
  const [outcome, setOutcome] = useState<{ url: string; answer: FileSearchAnswer | null } | null>(null);
  const [slow, setSlow] = useState(false);
  const [run, setRun] = useState(0);
  const freshRef = useRef(false);

  const scope = panelOpen ? agentId : null;
  const [owner, setOwner] = useState(scope);
  if (owner !== scope) {
    setOwner(scope);
    setQueryState(null);
    setOutcome(null);
  }

  const text = query?.trim() ?? '';
  const url = text
    ? `/api/files/search?${new URLSearchParams({ agentId, q: text, ...(showHiddenEntries ? { showHidden: 'true' } : {}) })}`
    : null;

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const slowTimer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    const finish = (answer: FileSearchAnswer | null) => {
      if (controller.signal.aborted) return;
      clearTimeout(slowTimer);
      setSlow(false);
      setOutcome({ url, answer });
    };
    const startTimer = setTimeout(() => {
      const fresh = freshRef.current;
      freshRef.current = false;
      fetchAnswer(fresh ? `${url}&fresh=true` : url, controller.signal).then(finish, () => finish(null));
    }, TYPING_PAUSE_MS);
    return () => {
      controller.abort();
      clearTimeout(startTimer);
      clearTimeout(slowTimer);
      setSlow(false);
    };
  }, [run, url]);

  const setQuery = useCallback((next: string) => {
    lastQueries.set(agentId, next);
    setQueryState(next);
    if (!next.trim()) setOutcome(null);
  }, [agentId]);

  const open = useCallback(() => setQueryState(lastQueries.get(agentId) ?? ''), [agentId]);

  const close = useCallback(() => {
    setQueryState(null);
    setOutcome(null);
  }, []);

  /** Runs the search again. `fresh` also reads the disk again, for files that changed outside this panel. */
  const searchAgain = useCallback((options?: { fresh?: boolean }) => {
    if (options?.fresh) freshRef.current = true;
    setRun((count) => count + 1);
  }, []);

  return {
    isOpen: query !== null,
    query: query ?? '',
    /** What is searched for: the query without the spaces around it. */
    text,
    /** The latest answer. While the next one is on its way, this is still the one before it. */
    answer: outcome?.answer ?? null,
    failed: outcome !== null && outcome.answer === null,
    /** Whether the results (or why there are none) cover the tree. Until there are any, the tree stays. */
    coversTree: text !== '' && outcome !== null,
    /** Whether `answer` or `failed` is still about an earlier text. */
    pending: url !== null && outcome?.url !== url,
    /** Whether the search is taking long enough to show that it runs. */
    slow,
    open,
    close,
    setQuery,
    searchAgain,
  };
}
