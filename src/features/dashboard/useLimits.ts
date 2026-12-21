/**
 * useLimits: Hook for polling the OpenAI (Codex) and Claude plan limits.
 *
 * Both routes answer from the Gateway's plan windows first and from a local CLI
 * only when the Gateway has none. Each answer arrives in one shape: a list of
 * windows, or the reason there are none. Polls every 60s.
 */

import { useState, useEffect, type Dispatch, type SetStateAction } from 'react';

// ── Limits types ─────────────────────────────────────────────────────

/** One quota window of a plan, such as the 5 hour window or the week. */
export interface LimitWindow {
  /** The source's own label (`5h`, `Week`, a model name). */
  label: string;
  used_percent: number;
  left_percent: number;
  /** Reset time in epoch milliseconds, or null when the source gave none. */
  resets_at_epoch: number | null;
}

export interface ProviderLimits {
  available: boolean;
  /** Where the windows came from: `gateway`, or a local CLI. */
  source?: string;
  plan?: string | null;
  windows?: LimitWindow[];
  /** Why there are none. */
  error?: string;
  /** `no-source`: nothing on this host could report them, so the section stays hidden. */
  reason?: 'no-source' | 'error';
}

export type CodexLimits = ProviderLimits;
export type ClaudeCodeLimits = ProviderLimits;

export interface UseLimitsReturn {
  codexLimits: CodexLimits | null;
  claudeLimits: ClaudeCodeLimits | null;
  codexLastChecked: number | null;
  claudeLastChecked: number | null;
}

const POLL_INTERVAL_MS = 60_000;

function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/** Fetch one limits route, returning null if aborted so cleanup never overwrites state. */
async function fetchLimits(url: string, signal: AbortSignal): Promise<ProviderLimits | null> {
  try {
    const res = await fetch(url, { signal });
    const json = (await res.json()) as ProviderLimits;
    return typeof json?.available === 'boolean'
      ? json
      : { available: false, reason: 'error', error: 'Unexpected answer from Nerve' };
  } catch {
    if (signal.aborted) return null;
    return { available: false, reason: 'error', error: 'Could not reach Nerve' };
  }
}

/** Hook to fetch and expose plan limits from the gateway. */
export function useLimits(): UseLimitsReturn {
  const [codexLimits, setCodexLimits] = useState<CodexLimits | null>(null);
  const [claudeLimits, setClaudeLimits] = useState<ClaudeCodeLimits | null>(null);
  const [codexLastChecked, setCodexLastChecked] = useState<number | null>(null);
  const [claudeLastChecked, setClaudeLastChecked] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    function stopPolling() {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      activeController?.abort();
      activeController = null;
    }

    async function refresh(
      url: string,
      signal: AbortSignal,
      setLimits: Dispatch<SetStateAction<ProviderLimits | null>>,
      setChecked: Dispatch<SetStateAction<number | null>>,
    ) {
      const limits = await fetchLimits(url, signal);
      if (cancelled || signal.aborted || !limits) return;
      if (limits.available) {
        setLimits(limits);
        setChecked(Date.now());
      } else if (limits.reason === 'no-source') {
        setLimits(limits);
        setChecked(null);
      } else {
        setLimits((prev) => (prev?.available ? prev : limits));
      }
    }

    function refreshAll() {
      if (cancelled || isPageHidden()) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      void refresh('/api/codex-limits', controller.signal, setCodexLimits, setCodexLastChecked);
      void refresh('/api/claude-code-limits', controller.signal, setClaudeLimits, setClaudeLastChecked);
    }

    function startPolling() {
      if (cancelled || isPageHidden()) return;
      stopPolling();
      refreshAll();
      intervalId = setInterval(refreshAll, POLL_INTERVAL_MS);
    }

    function handleVisibilityChange() {
      if (isPageHidden()) {
        stopPolling();
      } else {
        startPolling();
      }
    }

    startPolling();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      cancelled = true;
      stopPolling();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, []);

  return { codexLimits, claudeLimits, codexLastChecked, claudeLastChecked };
}
