/**
 * The live `ask_user` question store: listens for question.requested and
 * question.resolved, recovers pending prompts with question.list on connect,
 * reconnect and session switch, expires prompts whose time ran out, and
 * answers or skips with question.resolve.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GatewayEvent } from '@/types';
import { gatewayLacksNow, useGatewayLacks } from '@/lib/gatewayMethods';
import {
  EMPTY_QUESTIONS_STATE,
  applyPendingList,
  applyRequested,
  applyResolved,
  buildAnswerMap,
  buildResolveParams,
  canSubmitPrompt,
  expiredPromptIds,
  nextExpiryMs,
  parseQuestionRecord,
  parseQuestionResolved,
  pendingForSession,
  routeTypedMessage,
  setFreeText as setFreeTextDraft,
  setNotice,
  setStep as setStepState,
  setSubmitting,
  toggleOption as toggleOptionDraft,
  updateDraft,
  type QuestionPrompt,
  type QuestionsState,
} from './questionModel';

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface UseQuestionsInput {
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  subscribe: (handler: (msg: GatewayEvent) => void) => () => void;
  connectionState: ConnectionState;
  /** The open session: switching sessions refreshes the pending list. */
  currentSessionKey: string;
  /** Clock, injectable for tests. */
  now?: () => number;
}

export interface QuestionsApi {
  state: QuestionsState;
  /** Choose or toggle an option on a pending question. */
  toggleOption: (promptId: string, questionId: string, value: string) => void;
  /** Type the free-text ("Other") answer. */
  setFreeText: (promptId: string, questionId: string, text: string) => void;
  setStep: (promptId: string, step: number) => void;
  /** Resolve with whether the gateway took the answer (false when refused or no longer pending). */
  submit: (promptId: string) => Promise<boolean>;
  skip: (promptId: string) => Promise<boolean>;
  /**
   * A message typed into the normal composer while a question waits: fill the
   * dock with it instead of sending it. Callers targeting a specific prompt retain the text
   * when false is returned, including while the prompt is busy or when it just ended.
   */
  routeComposerMessage: (sessionKey: string, text: string, promptId?: string) => boolean;
  dismissNotice: (promptId: string) => void;
  refresh: () => Promise<void>;
}

/** Errors that mean the prompt is gone from the gateway (answered elsewhere, expired, or unknown). */
const GONE_ERROR = /not found|no longer|unavailable|expired|already (?:answered|resolved)|not pending/iu;

export function useQuestions({ rpc, subscribe, connectionState, currentSessionKey, now = Date.now }: UseQuestionsInput): QuestionsApi {
  const [state, setState] = useState<QuestionsState>(EMPTY_QUESTIONS_STATE);
  const stateRef = useRef(state);
  const nowRef = useRef(now);
  const rpcRef = useRef(rpc);
  useEffect(() => { nowRef.current = now; rpcRef.current = rpc; }, [now, rpc]);

  const update = useCallback((fn: (s: QuestionsState) => QuestionsState) => {
    // Two actions in the same frame must see one another before React commits the rerender.
    const next = fn(stateRef.current);
    stateRef.current = next;
    setState(next);
  }, []);

  // Prompts that arrived while a list request was in flight are newer than its snapshot.
  const listInFlightRef = useRef(0);
  const listSeqRef = useRef(0);
  const appliedListSeqRef = useRef(0);
  const arrivedDuringListRef = useRef<Set<string>>(new Set());
  const resolvedDuringListRef = useRef<Set<string>>(new Set());

  // ── Gateway events ──
  useEffect(() => subscribe((msg) => {
    if (msg.type !== 'event') return;
    if (msg.event === 'question.requested') {
      const prompt = parseQuestionRecord(msg.payload);
      if (!prompt) return;
      if (listInFlightRef.current > 0) arrivedDuringListRef.current.add(prompt.id);
      update((s) => applyRequested(s, prompt));
    } else if (msg.event === 'question.resolved') {
      const event = parseQuestionResolved(msg.payload);
      if (!event) return;
      // A resolution can beat even the first snapshot, before we know the prompt.
      if (listInFlightRef.current > 0) resolvedDuringListRef.current.add(event.id);
      update((s) => applyResolved(s, event, nowRef.current()));
    }
  }), [subscribe, update]);

  // Recovery: question.list
  const refresh = useCallback(async () => {
    // A gateway that listed its methods without question.list has no list to recover from.
    if (gatewayLacksNow('question.list')) return;
    const seq = ++listSeqRef.current;
    listInFlightRef.current += 1;
    if (listInFlightRef.current === 1) {
      arrivedDuringListRef.current.clear();
      resolvedDuringListRef.current.clear();
    }
    try {
      const result = await rpcRef.current('question.list', {}) as { questions?: unknown } | null;
      if (seq < appliedListSeqRef.current) return;
      const raw = Array.isArray(result?.questions) ? result.questions : null;
      if (!raw) return;
      appliedListSeqRef.current = seq;
      const listed = raw.map(parseQuestionRecord)
        .filter((p): p is QuestionPrompt => p !== null && !resolvedDuringListRef.current.has(p.id));
      const arrived = new Set(arrivedDuringListRef.current);
      const nowMs = nowRef.current();
      update((s) => applyPendingList(s, listed, arrived, nowMs));
    } catch (err) {
      // An older gateway without question.* methods, or a lost connection: keep what we have.
      console.debug('[questions] question.list failed:', err);
    } finally {
      listInFlightRef.current -= 1;
    }
  }, [update]);

  const listAbsent = useGatewayLacks('question.list');
  useEffect(() => {
    if (connectionState !== 'connected' || listAbsent) return;
    void refresh();
  }, [connectionState, currentSessionKey, listAbsent, refresh]);

  // ── Expiry ──
  const nextExpiry = nextExpiryMs(state);
  useEffect(() => {
    if (nextExpiry === null) return;
    const delay = Math.max(0, nextExpiry + 2000 - nowRef.current());
    const timer = setTimeout(() => {
      const t = nowRef.current();
      update((s) => expiredPromptIds(s, t).reduce((acc, id) => applyResolved(acc, { id, status: 'local-expiry' }, t), s));
    }, Math.min(delay, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [nextExpiry, update]);

  // ── Drafts ──
  const toggleOption = useCallback((promptId: string, questionId: string, value: string) => {
    update((s) => {
      const question = s.prompts[promptId]?.questions.find((q) => q.questionId === questionId);
      if (!question) return s;
      return updateDraft(s, promptId, questionId, toggleOptionDraft(question, s.drafts[promptId]?.[questionId], value));
    });
  }, [update]);

  const setFreeText = useCallback((promptId: string, questionId: string, text: string) => {
    update((s) => {
      const question = s.prompts[promptId]?.questions.find((q) => q.questionId === questionId);
      if (!question) return s;
      return updateDraft(s, promptId, questionId, setFreeTextDraft(question, s.drafts[promptId]?.[questionId], text));
    });
  }, [update]);

  const setStep = useCallback((promptId: string, step: number) => {
    update((s) => setStepState(s, promptId, step));
  }, [update]);

  const dismissNotice = useCallback((promptId: string) => {
    update((s) => setNotice(s, promptId, null));
  }, [update]);

  // ── Resolve ──
  const resolve = useCallback(async (promptId: string, action: 'submit' | 'skip'): Promise<boolean> => {
    const s = stateRef.current;
    const prompt = s.prompts[promptId];
    if (!prompt || prompt.status !== 'pending' || s.submitting[promptId]) return false;
    const drafts = s.drafts[promptId];
    if (action === 'submit' && !canSubmitPrompt(prompt, drafts)) return false;
    const params = buildResolveParams(prompt, drafts, action);
    const answers = action === 'submit' ? buildAnswerMap(prompt, drafts) : undefined;
    update((st) => setSubmitting(st, promptId, true));
    try {
      const result = await rpcRef.current('question.resolve', params) as { status?: unknown; answers?: unknown } | null;
      const parsed = parseQuestionResolved({ id: promptId, ...(result ?? {}) });
      const t = nowRef.current();
      update((st) => applyResolved(st, parsed ?? (action === 'submit'
        ? { id: promptId, status: 'answered', ...(answers ? { answers } : {}) }
        : { id: promptId, status: 'cancelled' }), t));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      update((st) => setSubmitting(st, promptId, false, action === 'submit'
        ? `The answer was not accepted: ${message}`
        : `The question could not be skipped: ${message}`));
      // The prompt may have ended elsewhere; the gateway's list says whether it still waits.
      if (GONE_ERROR.test(message)) void refresh();
      return false;
    }
  }, [update, refresh]);

  const submit = useCallback((promptId: string) => resolve(promptId, 'submit'), [resolve]);
  const skip = useCallback((promptId: string) => resolve(promptId, 'skip'), [resolve]);

  const routeComposerMessage = useCallback((sessionKey: string, text: string, promptId?: string) => {
    const pending = pendingForSession(stateRef.current, sessionKey);
    const prompt = promptId === undefined ? pending[0] : pending.find((p) => p.id === promptId);
    if (!prompt || !text.trim() || stateRef.current.submitting[prompt.id]) return false;
    update((st) => {
      const routed = routeTypedMessage(prompt, st.drafts[prompt.id], st.steps[prompt.id] ?? 0, text);
      const nextErrors = { ...st.errors };
      delete nextErrors[prompt.id];
      let next: QuestionsState = { ...st, drafts: { ...st.drafts, [prompt.id]: routed.drafts }, errors: nextErrors };
      // A private answer belongs only in its masked form field, including keyed multi-line replies.
      const secret = prompt.questions.findIndex((q) => q.isSecret && routed.filled.includes(q.questionId));
      if (secret >= 0) {
        return setNotice(setStepState(next, prompt.id, secret), prompt.id, 'Private answer moved to the masked field. Check it, then submit.');
      }
      const firstFilled = prompt.questions.findIndex((q) => q.questionId === routed.filled[0]);
      if (firstFilled >= 0) next = setStepState(next, prompt.id, firstFilled);
      return setNotice(next, prompt.id, routed.filled.length > 1
        ? 'Your message filled in the answers below. Check them, then submit.'
        : 'Your message is in the answer below. Check it, then submit.');
    });
    return true;
  }, [update]);

  // A lost connection settles any answer still in flight; the reconnect's list says where it stands.
  useEffect(() => {
    if (connectionState === 'disconnected' || connectionState === 'reconnecting') {
      update((s) => {
        let next = s;
        for (const id of Object.keys(s.submitting)) next = setSubmitting(next, id, false);
        return next;
      });
    }
  }, [connectionState, update]);

  return useMemo(() => ({
    state,
    toggleOption,
    setFreeText,
    setStep,
    submit,
    skip,
    routeComposerMessage,
    dismissNotice,
    refresh,
  }), [state, toggleOption, setFreeText, setStep, submit, skip, routeComposerMessage, dismissNotice, refresh]);
}
