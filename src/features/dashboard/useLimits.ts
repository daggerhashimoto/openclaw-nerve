/**
 * useLimits: Hook for polling the OpenAI (Codex) and Claude plan limits.
 *
 * Both routes answer from the Gateway's plan windows first and from a local CLI
 * only when the Gateway has none. Each answer arrives in one shape: a list of
 * windows, or the reason there are none. Polls every 60s.
 */

import { useState, useEffect } from 'react';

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

/** Fetch one limits route, keeping the last good answer when a later one fails. */
async function fetchLimits(url: string): Promise<ProviderLimits> {
  try {
    const res = await fetch(url);
    const json = (await res.json()) as ProviderLimits;
    return typeof json?.available === 'boolean' ? json : { available: false, reason: 'error', error: 'Unexpected answer from Nerve' };
  } catch {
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

    async function refresh(
      url: string,
      setLimits: (update: (prev: ProviderLimits | null) => ProviderLimits) => void,
      setChecked: (at: number) => void,
    ) {
      const limits = await fetchLimits(url);
      if (cancelled) return;
      if (limits.available) {
        setLimits(() => limits);
        setChecked(Date.now());
      } else {
        setLimits((prev) => (prev?.available ? prev : limits));
      }
    }

    function refreshAll() {
      void refresh('/api/codex-limits', setCodexLimits, setCodexLastChecked);
      void refresh('/api/claude-code-limits', setClaudeLimits, setClaudeLastChecked);
    }

    refreshAll();
    const id = setInterval(refreshAll, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return { codexLimits, claudeLimits, codexLastChecked, claudeLastChecked };
}
