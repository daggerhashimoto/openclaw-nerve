/**
 * The live `ask_user` question store: listens for question.requested and
 * question.resolved, recovers pending prompts with question.list on connect,
 * reconnect and session switch, expires prompts whose time ran out, and
 * answers or skips with question.resolve.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  pickByKey,
  readTypedAnswer,
  routeTypedMessage,
  setFreeText as setFreeTextDraft,
  setNotice,
  setStep as setStepState,
  setSubmitting,
  suspendPending,
  takeLeft as takeLeftWords,
  toggleOption as toggleOptionDraft,
  updateDraft,
  writeKept,
  type PromptDrafts,
  type QuestionPrompt,
  type QuestionsState,
} from './questionModel';

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface UseQuestionsInput {
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  subscribe: (handler: (msg: GatewayEvent) => void) => () => void;
  connectionState: ConnectionState;
  connectionEpoch?: number;
  /** Moves when the gateway or the viewer may be another one (see useWebSocket). */
  viewerEpoch?: number;
  requesterEnabled?: boolean;
  canResolve?: boolean;
  /** The open session: switching sessions refreshes the pending list. */
  currentSessionKey: string;
  /** Clock, injectable for tests. */
  now?: () => number;
}

export interface QuestionsApi {
  /**
   * The questions as they were when the line dropped, until it is back, for what only shows or counts
   * them. The store itself lets go of the open ones, because only the next list says who may answer.
   */
  known?: QuestionsState['prompts'];
  /** The list has been read over this connection, or cannot be. Before that no question is no news. */
  listed?: boolean;
  state: QuestionsState;
  /** Choose or toggle an option on a pending question. */
  toggleOption: (promptId: string, questionId: string, value: string, byKey?: boolean) => void;
  /** Type the free-text ("Other") answer. */
  setFreeText: (promptId: string, questionId: string, text: string) => void;
  setStep: (promptId: string, step: number) => void;
  /**
   * Resolve with whether the gateway took the answer (false when refused or no longer pending). `answer` is
   * what was decided when it is sent later: what is typed meanwhile does not change it.
   */
  submit: (promptId: string, answer?: PromptDrafts) => Promise<boolean>;
  skip: (promptId: string) => Promise<boolean>;
  /**
   * A message typed into the normal composer while a question waits: fill the
   * dock with it instead of sending it. Callers targeting a specific prompt retain the text
   * when false is returned, including while the prompt is busy or when it just ended.
   */
  routeComposerMessage: (sessionKey: string, text: string, promptId?: string) => boolean;
  /** False when this connection may see questions but not answer them: typed text then stays a chat message. */
  canResolve?: boolean;
  dismissNotice: (promptId: string) => void;
  /**
   * Reads the own answer of the question on show as a typed message is read: an option's number or
   * label picks it. True when it said something else than its words, which now stands to be checked.
   */
  readTyped: (promptId: string) => boolean;
  /**
   * Speech for the question on show: it joins the own answer, is read as a typed message is, and
   * stands to be checked. False when the question is gone or being sent.
   */
  hear: (promptId: string, text: string) => boolean;
  /** The message box has put the words left over from an ended question into its field. */
  takeLeft: (promptId: string) => void;
  refresh: () => Promise<void>;
}

/** Errors that mean the prompt is gone from the gateway (answered elsewhere, expired, or unknown). */
const GONE_ERROR = /not found|no longer|unavailable|expired|already (?:answered|resolved)|not pending/iu;

/** A message filled in answers: go to the first of them, and say so, so that nothing is sent unseen. */
function showRead(state: QuestionsState, prompt: QuestionPrompt, { drafts, filled }: { drafts: PromptDrafts; filled: string[] }, words: string): QuestionsState {
  const errors = { ...state.errors };
  delete errors[prompt.id];
  const next: QuestionsState = { ...state, drafts: { ...state.drafts, [prompt.id]: drafts }, errors };
  // A private answer belongs only in its masked form field, including keyed multi-line replies.
  const secret = prompt.questions.findIndex((q) => q.isSecret && filled.includes(q.questionId));
  const step = secret >= 0 ? secret : prompt.questions.findIndex((q) => q.questionId === filled[0]);
  return setNotice(step >= 0 ? setStepState(next, prompt.id, step) : next, prompt.id,
    secret >= 0 ? 'Private answer moved to the masked field. Check it, then submit.' : words);
}

export function useQuestions({ rpc, subscribe, connectionState, currentSessionKey, connectionEpoch, viewerEpoch = 0, requesterEnabled = true, canResolve = true, now = Date.now }: UseQuestionsInput): QuestionsApi {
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

  // A list snapshot and a resolution may both be in flight when the socket changes.
  // Keep privacy masks, ended questions and half-written answers across a boundary; never carry a
  // private answer or authorization. The answers wait for the list, and only for the same viewer.
  const generation = useRef(0);
  const snapshots = useRef(new Set<Set<string>>());
  const recordChange = useCallback((id: string) => {
    for (const changed of snapshots.current) changed.add(id);
  }, []);
  const viewer = connectionState === 'connected' || connectionState === 'reconnecting' ? viewerEpoch : null;
  const draftsOf = useRef(viewer);
  useLayoutEffect(() => {
    const sameViewer = viewer !== null && draftsOf.current === viewer;
    draftsOf.current = viewer;
    const epoch = ++generation.current;
    const invalidate = () => { generation.current = epoch + 1; };
    snapshots.current.clear();
    if (connectionEpoch === undefined) {
      update(s => Object.keys(s.submitting).reduce((next, id) => setSubmitting(next, id, false), s));
      return invalidate;
    }
    update(s => suspendPending(s, sameViewer));
    return invalidate;
  }, [connectionEpoch, connectionState, viewer, requesterEnabled, canResolve, update]);

  const parse = useCallback((value: unknown) => {
    const prompt = parseQuestionRecord(value);
    if (prompt && !requesterEnabled) delete prompt.requesterSessionKey;
    return prompt;
  }, [requesterEnabled]);

  useEffect(() => {
    if (connectionState !== 'connected') return;
    return subscribe((msg) => {
      if (msg.type !== 'event') return;
      if (msg.event === 'question.requested') {
        const prompt = parse(msg.payload);
        if (!prompt || prompt.expiresAtMs <= nowRef.current()) return;
        const before = stateRef.current;
        update(s => applyRequested(s, prompt));
        // A request that changed nothing, such as the renewal of an ended question, is for the list to settle.
        if (stateRef.current !== before) recordChange(prompt.id);
      } else if (msg.event === 'question.resolved') {
        const event = parseQuestionResolved(msg.payload);
        if (!event) return;
        recordChange(event.id);
        update(s => applyResolved(s, event, nowRef.current()));
      }
    });
  }, [connectionState, connectionEpoch, parse, subscribe, update, recordChange]);

  const refresh = useCallback(async () => {
    if (connectionState !== 'connected' || gatewayLacksNow('question.list')) return;
    // A successful snapshot supersedes earlier reads; a transient failure does not.
    const older = [...snapshots.current];
    const changed = new Set<string>();
    snapshots.current.add(changed);
    try {
      const result = await rpcRef.current('question.list', {}) as { questions?: unknown } | null;
      if (!snapshots.current.has(changed) || !Array.isArray(result?.questions)) return;
      for (const read of older) snapshots.current.delete(read);
      const nowMs = nowRef.current();
      const listed = result.questions.map(parse)
        .filter((p): p is QuestionPrompt => !!p && p.expiresAtMs > nowMs && !changed.has(p.id));
      update(s => applyPendingList(s, listed, changed, nowMs));
    } catch (err) {
      if (snapshots.current.has(changed) && /scope|permission|denied|forbidden|unauthorized|not authorized/i.test(String(err))) {
        snapshots.current.clear();
        generation.current++;
        update(s => ({ ...applyPendingList(s, []), left: undefined }));
      }
    } finally {
      snapshots.current.delete(changed);
    }
  }, [connectionState, parse, update]);

  const listAbsent = useGatewayLacks('question.list');
  const [listedOver, setListedOver] = useState<number | undefined>(undefined);
  // A line that hung comes back on the same connection, and what the store let go of is not known until the next answer
  if (connectionState !== 'connected' && listedOver !== undefined) setListedOver(undefined);
  const listed = listAbsent || (connectionState === 'connected' && listedOver === connectionEpoch);
  useEffect(() => {
    if (connectionState !== 'connected' || listAbsent) return;
    let current = true;
    void refresh().finally(() => { if (current) setListedOver(connectionEpoch); });
    const resume = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', resume);
    return () => {
      current = false;
      document.removeEventListener('visibilitychange', resume);
    };
  }, [connectionState, connectionEpoch, currentSessionKey, listAbsent, refresh]);

  // ── Expiry ──
  const nextExpiry = nextExpiryMs(state);
  useEffect(() => {
    if (nextExpiry === null) return;
    const deadline = nextExpiry + 2000;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const delay = Math.max(0, Math.ceil(deadline - nowRef.current()));
      timer = setTimeout(() => {
        const t = nowRef.current();
        if (t < deadline) {
          schedule();
          return;
        }
        update((s) => expiredPromptIds(s, t).reduce((acc, id) => applyResolved(acc, { id, status: 'local-expiry' }, t), s));
      }, Math.min(delay, 2_147_000_000));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [nextExpiry, update]);

  // ── Drafts ──
  const toggleOption = useCallback((promptId: string, questionId: string, value: string, byKey = false) => {
    update((s) => {
      const question = s.prompts[promptId]?.questions.find((q) => q.questionId === questionId);
      if (!question) return s;
      return updateDraft(s, promptId, questionId, (byKey ? pickByKey : toggleOptionDraft)(question, s.drafts[promptId]?.[questionId], value));
    });
  }, [update]);

  const setFreeText = useCallback((promptId: string, questionId: string, text: string) => {
    update((s) => {
      const question = s.prompts[promptId]?.questions.find((q) => q.questionId === questionId);
      if (!question) return writeKept(s, promptId, questionId, text);
      return updateDraft(s, promptId, questionId, setFreeTextDraft(question, s.drafts[promptId]?.[questionId], text));
    });
  }, [update]);

  const setStep = useCallback((promptId: string, step: number) => {
    update((s) => setStepState(s, promptId, step));
  }, [update]);

  const dismissNotice = useCallback((promptId: string) => {
    update((s) => setNotice(s, promptId, null));
  }, [update]);

  const takeLeft = useCallback((promptId: string) => {
    update((s) => takeLeftWords(s, promptId));
  }, [update]);

  const readTyped = useCallback((promptId: string): boolean => {
    const s = stateRef.current;
    const prompt = s.prompts[promptId];
    const read = prompt?.status === 'pending' && !s.submitting[promptId]
      ? readTypedAnswer(prompt, s.drafts[promptId], s.steps[promptId] ?? 0) : null;
    if (!prompt || !read) return false;
    update((st) => showRead(st, prompt, read, read.filled.length > 1
      ? 'Your message filled in several answers. Check them, then submit.'
      : 'Your message picked an answer. Check it, then submit.'));
    return true;
  }, [update]);

  const hear = useCallback((promptId: string, text: string): boolean => {
    const s = stateRef.current;
    const prompt = s.prompts[promptId];
    if (!canResolve || prompt?.status !== 'pending' || s.submitting[promptId] || !text.trim()) return false;
    const at = s.steps[promptId] ?? 0;
    const question = prompt.questions[at];
    const draft = s.drafts[promptId]?.[question.questionId];
    const joined = [draft?.freeText.trim() ? draft.freeText : '', text].filter(Boolean).join(question.isSecret ? '' : ' ');
    const drafts = { ...s.drafts[promptId], [question.questionId]: setFreeTextDraft(question, draft, joined) };
    const read = readTypedAnswer(prompt, drafts, at);
    update((st) => showRead(st, prompt, read ?? { drafts, filled: [question.questionId] }, read
      ? 'Your words picked an answer. Check it, then submit.'
      : 'Your words are in the answer below. Check them, then submit.'));
    return true;
  }, [canResolve, update]);

  // ── Resolve ──
  const resolve = useCallback(async (promptId: string, action: 'submit' | 'skip', answer?: PromptDrafts): Promise<boolean> => {
    if (connectionState !== 'connected') return false;
    if (!canResolve) {
      update((st) => setSubmitting(st, promptId, false, 'This connection cannot answer questions. Answer in OpenClaw.'));
      return false;
    }
    const epoch = generation.current;
    const s = stateRef.current;
    const prompt = s.prompts[promptId];
    if (!prompt || prompt.status !== 'pending' || s.submitting[promptId]) return false;
    const drafts = answer ?? s.drafts[promptId];
    if (action === 'submit' && !canSubmitPrompt(prompt, drafts)) return false;
    const params = buildResolveParams(prompt, drafts, action);
    const answers = action === 'submit' ? buildAnswerMap(prompt, drafts) : undefined;
    update((st) => setSubmitting(st, promptId, true));
    try {
      const result = await rpcRef.current('question.resolve', params) as { status?: unknown; answers?: unknown } | null;
      if (generation.current !== epoch) return false;
      recordChange(promptId);
      const parsed = parseQuestionResolved({ ...(result ?? {}), id: promptId });
      const t = nowRef.current();
      update((st) => applyResolved(st, parsed ?? (action === 'submit'
        ? { id: promptId, status: 'answered', ...(answers ? { answers } : {}) }
        : { id: promptId, status: 'cancelled' }), t));
      return true;
    } catch (err) {
      if (generation.current !== epoch) return false;
      const reason = err instanceof Error ? err.message : String(err);
      const message = prompt.questions.some(q => q.isSecret) ? 'Check the private field and refresh before retrying.' : reason;
      update((st) => setSubmitting(st, promptId, false, action === 'submit'
        ? `The answer was not accepted: ${message}`
        : `The question could not be skipped: ${message}`));
      // The prompt may have ended elsewhere; the gateway's list says whether it still waits.
      if (GONE_ERROR.test(reason)) void refresh();
      return false;
    }
  }, [canResolve, connectionState, recordChange, update, refresh]);

  const submit = useCallback((promptId: string, answer?: PromptDrafts) => resolve(promptId, 'submit', answer), [resolve]);
  const skip = useCallback((promptId: string) => resolve(promptId, 'skip'), [resolve]);

  const routeComposerMessage = useCallback((sessionKey: string, text: string, promptId?: string) => {
    if (!canResolve) return false;
    const pending = pendingForSession(stateRef.current, sessionKey);
    const prompt = promptId === undefined ? pending[0] : pending.find((p) => p.id === promptId);
    if (!prompt || !text.trim() || stateRef.current.submitting[prompt.id]) return false;
    update((st) => {
      const routed = routeTypedMessage(prompt, st.drafts[prompt.id], st.steps[prompt.id] ?? 0, text);
      return showRead(st, prompt, routed, routed.filled.length > 1
        ? 'Your message filled in the answers below. Check them, then submit.'
        : 'Your message is in the answer below. Check it, then submit.');
    });
    return true;
  }, [canResolve, update]);

  return useMemo(() => ({
    state,
    listed,
    canResolve,
    toggleOption,
    setFreeText,
    setStep,
    submit,
    skip,
    routeComposerMessage,
    dismissNotice,
    readTyped,
    hear,
    takeLeft,
    refresh,
  }), [state, listed, canResolve, toggleOption, setFreeText, setStep, submit, skip, routeComposerMessage, dismissNotice, readTyped, hear, takeLeft, refresh]);
}
