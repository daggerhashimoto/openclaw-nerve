import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { isGatewayRefusal } from '@/lib/gatewayRequestError';
import { parseProgressCard, progressTarget, type ProgressCard } from './cardModel';

interface Options {
  agentId?: string | null;
  refresh?: number;
  onClear?: () => void;
}

function transient(error: unknown) {
  if (isGatewayRefusal(error)) return error.code === 'UNAVAILABLE' || error.retryable === true;
  return error instanceof Error && /timeout|timed out|temporarily unavailable|network error/i.test(error.message);
}

function isExpiredCard(value: unknown, key: string): boolean {
  if (!value || typeof value !== 'object') return false;
  const { sessionKey, expiresAt } = value as { sessionKey?: unknown; expiresAt?: unknown };
  return sessionKey === key && typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt <= Date.now();
}

/** Mount per connection, session key and session incarnation. */
export function useProgressCard(sessionKey: string, { agentId, refresh, onClear }: Options = {}) {
  const { rpc, subscribe, nativeAttention, methods, connectionState } = useGateway();
  const target = useMemo(() => progressTarget(sessionKey, agentId), [sessionKey, agentId]);
  const enabled = connectionState === 'connected' && nativeAttention?.progress && methods?.has('progressCard.get')
    && (!target.params.agentId || nativeAttention.progressAgentScope);
  const [card, setCard] = useState<ProgressCard | null>(null);
  const [readState, setReadState] = useState<'current' | 'updating' | 'stale'>('current');
  // The gateway has answered, so that no card means that there is none
  const [known, setKnown] = useState(false);
  const [retry, bumpRetry] = useReducer((n: number) => n + 1, 0);
  const minimumRevision = useRef(0);
  // A gateway event can arrive before React disables the previous card's action.
  const confirmRevision = useCallback((revision: number) => revision === minimumRevision.current, []);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reload = useCallback(() => {
    minimumRevision.current = 0;
    bumpRetry();
  }, []);
  const recheck = useCallback(() => {
    if (retryTimer.current === undefined) bumpRetry();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let closed = false;
    let sequence = 0;

    function cancelRetry() {
      clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
    }

    function retryRead(allowRetry: boolean, delay = 2000) {
      setReadState('stale');
      if (allowRetry) retryTimer.current = setTimeout(() => void read(false), Math.max(2000, delay));
    }

    async function read(allowRetry = true) {
      cancelRetry();
      const request = ++sequence;
      if (document.visibilityState === 'hidden') return;

      try {
        const result = await rpc('progressCard.get', target.params, { timeoutMs: 10_000 }) as { card?: unknown } | null;
        if (closed || sequence !== request) return;
        const next = parseProgressCard(result?.card, target.key);
        if (next && next.revision < minimumRevision.current) return retryRead(allowRetry);
        minimumRevision.current = next?.revision ?? 0;
        setReadState('current');
        setKnown(true);
        setCard(next);
        if (!next && (result?.card === null || isExpiredCard(result?.card, target.key))) onClear?.();
      } catch (error) {
        if (closed || sequence !== request) return;
        if (!transient(error)) {
          minimumRevision.current = 0;
          setReadState('current');
          setKnown(true);
          setCard(null);
          return;
        }
        retryRead(allowRetry, isGatewayRefusal(error) ? error.retryAfterMs : undefined);
      }
    }

    const off = subscribe(msg => {
      if (msg.event !== 'progressCard.changed') return;
      const change = msg.payload as { sessionKey?: unknown; revision?: unknown } | null;
      if (change?.sessionKey !== target.key) return;
      const hint = change.revision;
      if (hint !== null && !(typeof hint === 'number' && Number.isSafeInteger(hint) && hint > minimumRevision.current)) return;
      minimumRevision.current = hint ?? 0;
      setReadState(hint === null ? 'current' : 'updating');
      // A replacement can overtake the read that would have returned an empty card.
      if (hint === null) {
        setCard(null);
        onClear?.();
      }
      void read();
    });
    const resume = () => {
      if (document.visibilityState === 'visible') void read();
    };
    document.addEventListener('visibilitychange', resume);
    void read();
    return () => {
      closed = true;
      cancelRetry();
      off();
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, target, rpc, subscribe, refresh, retry, onClear]);

  const expiresAt = card?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(() => {
        if (expiresAt > Date.now()) schedule();
        else {
          minimumRevision.current = 0;
          setReadState('current');
          setCard(null);
          onClear?.();
        }
      }, Math.min(Math.max(0, expiresAt - Date.now()), 2_147_000_000));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [expiresAt, onClear]);

  return {
    card: enabled ? card : null,
    known,
    stale: Boolean(enabled && readState === 'stale'),
    confirmRevision: enabled && readState === 'current' ? confirmRevision : undefined,
    reload, recheck, target,
  };
}
