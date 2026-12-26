import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Sparkles } from 'lucide-react';
import { Keycap } from '@/components/ui/Keycap';
import { WordButton } from '@/components/ui/WordButton';
import { useGatewayOptional } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { getSessionKey, type GatewayEvent } from '@/types';
import { validId, writable } from '../intervention';
import { HeartbeatRuns } from '../operations/heartbeatRuns';
import { classifyCommittedRow, classifyStreamEvent } from '../operations/streamEventHandler';
import { BoxRow } from './BoxRow';

const METHOD = 'chat.predict';

interface PredictionProps {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  draft: {
    disposed: boolean;
    read(): { text: string; sending: boolean; staging: number; stagedAttachments: readonly unknown[]; reply?: unknown };
  };
  idle: boolean;
  onAccept: (text: string) => void;
}

/** Only this connection's advertised method can offer a suggestion. The Gateway checks
 * its experimental setting and the terminal run against the saved conversation. */
export function ComposerPrediction(props: PredictionProps) {
  const gateway = useGatewayOptional();
  const { currentSession, sessions, sessionsStale, resetRunsRef } = useSessionContext();
  const supported = gateway?.methods?.has(METHOD);
  const session = useMemo(() => supported ? sessions.find(row => getSessionKey(row) === currentSession) : undefined,
    [supported, sessions, currentSession]);
  if (gateway?.connectionState !== 'connected' || !supported || !currentSession || sessionsStale || (session && !writable(session))) return null;
  return (
    <LivePrediction
      key={JSON.stringify([gateway.connectionEpoch, currentSession, session?.sessionId])}
      {...props} sessionKey={currentSession} resetRunsRef={resetRunsRef} subscribe={gateway.subscribe} rpc={gateway.rpc}
    />
  );
}

interface LiveProps extends PredictionProps {
  sessionKey: string;
  resetRunsRef?: RefObject<ReadonlyMap<string, string>>;
  subscribe: (handler: (event: GatewayEvent) => void) => () => void;
  rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

function LivePrediction({ inputRef, draft, idle, onAccept, sessionKey, resetRunsRef, subscribe, rpc }: LiveProps) {
  const [heartbeats] = useState(() => new HeartbeatRuns());
  const [suggestion, setSuggestion] = useState<{ request: { runId: string }; text: string } | null>(null);
  const lastFinal = useRef<string | null>(null);
  const waiting = useRef<string | null>(null);
  const active = useRef<{ runId: string } | null>(null);
  const composing = useRef(false);

  // A new turn retires the displayed reply, not a final waiting for the box to settle.
  if (!idle && suggestion) setSuggestion(null);

  const dismiss = useCallback(() => {
    waiting.current = null;
    active.current = null;
    setSuggestion(null);
  }, []);

  // The textarea is uncontrolled. Check both it and the live draft, including changes
  // that have not reached the screen yet, before requesting, showing or accepting.
  const available = useCallback((runId: string) => {
    const input = inputRef.current;
    const now = draft.read();
    return document.visibilityState !== 'hidden' && !composing.current && !resetRunsRef?.current.has(runId) &&
      input && !input.readOnly && !input.disabled && !input.value && !draft.disposed && !now.text && !now.reply &&
      !now.staging && !now.stagedAttachments.length;
  }, [draft, inputRef, resetRunsRef]);

  useLayoutEffect(() => () => { active.current = null; }, []);

  useLayoutEffect(() => {
    // A final often arrives while the box still reads Working. Keep only its id until
    // the box settles. Entering idle by itself (mount, reconnect, history) does nothing.
    function predict(runId: string) {
      waiting.current = null;
      if (!available(runId) || draft.read().sending) return;
      const request = { runId };
      active.current = request;
      void rpc(METHOD, { sessionKey, runId }).then(result => {
        if (active.current !== request || !available(runId)) return;
        const value = (result as { text?: unknown } | null)?.text;
        const text = typeof value === 'string' ? value.trim() : '';
        if (text && !text.startsWith('/')) setSuggestion({ request, text });
      }, () => { /* Optional: a refusal or unavailable prediction leaves the field alone. */ });
    }

    if (!idle) active.current = null;
    else if (waiting.current) predict(waiting.current);
    return subscribe(event => {
      if (heartbeats.observe(event)) return;
      if (event.event === 'session.message') {
        const row = classifyCommittedRow(event);
        if (row?.sessionKey === sessionKey && row.role === 'user') dismiss();
        return;
      }
      if (event.event !== 'chat') return;
      const frame = classifyStreamEvent(event);
      if (frame?.sessionKey !== sessionKey) return;
      if (frame.type !== 'chat_final') return dismiss();
      const runId = frame.runId;
      if (!validId(runId) || runId.startsWith('inject-') || runId === lastFinal.current) return;
      lastFinal.current = runId;
      dismiss();
      if (!available(runId)) return;
      if (idle) predict(runId);
      else waiting.current = runId;
    });
  }, [available, dismiss, draft, heartbeats, idle, rpc, sessionKey, subscribe]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const start = () => { composing.current = true; dismiss(); };
    const end = () => { composing.current = false; };
    const visibility = () => { if (document.visibilityState === 'hidden') dismiss(); };
    input.addEventListener('compositionstart', start);
    input.addEventListener('compositionend', end);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      input.removeEventListener('compositionstart', start);
      input.removeEventListener('compositionend', end);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [dismiss, inputRef]);

  const accept = useCallback(() => {
    if (!idle || !suggestion || active.current !== suggestion.request || !available(suggestion.request.runId) || draft.read().sending) return false;
    dismiss();
    onAccept(suggestion.text);
    return true;
  }, [available, dismiss, draft, idle, onAccept, suggestion]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input || !idle || !suggestion) return;
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat ||
          event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') dismiss();
      else if (event.key !== 'Tab' || !accept()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    input.addEventListener('keydown', keyDown);
    return () => input.removeEventListener('keydown', keyDown);
  }, [accept, dismiss, idle, inputRef, suggestion]);

  if (!idle || !suggestion) return null;
  return (
    <BoxRow role="status" label="Suggested reply" stands={`prediction ${suggestion.request.runId}`} mark={<Sparkles aria-hidden="true" />}
      actions={<WordButton aria-label="Dismiss suggestion" onClick={dismiss}>Dismiss</WordButton>}
    >
      <button type="button" className="flex w-full min-w-0 items-center gap-2 text-left hover:text-heading"
        title={suggestion.text} aria-keyshortcuts="Tab" onClick={accept}
      >
        <span className="truncate">{suggestion.text}</span><Keycap>Tab</Keycap>
      </button>
    </BoxRow>
  );
}
