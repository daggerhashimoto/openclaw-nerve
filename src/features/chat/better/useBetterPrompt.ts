/**
 * One chat's view of the Better store, plus the actions the composer's button and
 * card call. The store itself lives at module level so a remount or a chat switch
 * cannot lose a run; this hook only wires the page's Gateway connection and the
 * mounted composer into it.
 */
import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { useGatewayMethod, useGatewayOptional } from '@/contexts/GatewayContext';
import { BETTER_METHOD } from './contract';
import {
  applyBetter,
  cancelBetter,
  dismissBetter,
  getBetterRun,
  getBetterVersion,
  recoverBetter,
  registerBetterDraft,
  setBetterOpenSession,
  setBetterTransport,
  startBetter,
  subscribeBetter,
  undoBetter,
} from './store';

export interface UseBetterPromptOptions {
  /** The open chat; a run belongs to the chat it was started in. */
  sessionKey: string;
  getDraft: () => string;
  setDraft: (text: string) => void;
  getComposer: () => HTMLTextAreaElement | null;
  /** The composer is read-only (voice recording): results wait for Use this. */
  isLocked: () => boolean;
}

export function useBetterPrompt({ sessionKey, getDraft, setDraft, getComposer, isLocked }: UseBetterPromptOptions) {
  const gateway = useGatewayOptional();
  const available = useGatewayMethod(BETTER_METHOD);
  // The store's version is the snapshot: its runs are mutated in place, so the
  // object identity cannot tell React that a tool row or a phase changed.
  useSyncExternalStore(subscribeBetter, getBetterVersion, getBetterVersion);
  const run = getBetterRun(sessionKey);

  // The mounted composer, read at action time rather than captured.
  // A layout effect publishes the current recording lock during commit, before a
  // pending take's promise can apply into a textarea that just went read-only.
  useLayoutEffect(
    () => registerBetterDraft({ getDraft, setDraft, getComposer, isLocked }),
    [getDraft, setDraft, getComposer, isLocked],
  );

  useEffect(() => setBetterOpenSession(sessionKey), [sessionKey]);

  const rpc = gateway?.rpc;
  const connected = gateway?.connectionState === 'connected';
  useEffect(() => {
    // Without the advertised method there is no Better traffic at all: a
    // reconnect that dropped it pauses polls and keeps the receipt for later.
    if (!rpc || !available) {
      setBetterTransport(null);
      return;
    }
    const sync = () => setBetterTransport({
      rpc,
      connected,
      visible: typeof document === 'undefined' || document.visibilityState !== 'hidden',
    });
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      setBetterTransport(null);
    };
  }, [rpc, connected, available]);

  // A stored receipt is read again when the chat opens and whenever the socket
  // comes back, so a run interrupted by a reload or a drop reattaches.
  useEffect(() => {
    if (!available || !sessionKey) return;
    recoverBetter(sessionKey);
  }, [available, sessionKey, connected]);

  const appliedAt = run?.appliedAt;
  useEffect(() => {
    if (appliedAt === undefined) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== 'z' && event.key !== 'Z') || event.shiftKey) return;
      if (!event.metaKey && !event.ctrlKey) return;
      const current = getBetterRun(sessionKey);
      if (!current?.appliedAt || Date.now() - current.appliedAt > 60_000) return;
      if (isLocked()) return;
      if (!current.improved || getDraft() !== current.improved) return;
      const composer = getComposer();
      if (!composer || document.activeElement !== composer) return;
      event.preventDefault();
      event.stopPropagation();
      undoBetter(sessionKey);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [appliedAt, sessionKey, getDraft, getComposer, isLocked]);

  const start = useCallback(() => startBetter(sessionKey, getDraft()), [sessionKey, getDraft]);
  const cancel = useCallback(() => cancelBetter(sessionKey), [sessionKey]);
  const dismiss = useCallback(() => dismissBetter(sessionKey), [sessionKey]);
  const apply = useCallback(() => applyBetter(sessionKey), [sessionKey]);
  const undo = useCallback(() => undoBetter(sessionKey), [sessionKey]);

  return {
    /** The Gateway listed the plugin's method on this connection. */
    available: available && Boolean(sessionKey),
    run,
    busy: run ? run.phase === 'starting' || run.phase === 'running' || run.phase === 'cancelling' : false,
    start,
    cancel,
    dismiss,
    apply,
    undo,
  };
}
