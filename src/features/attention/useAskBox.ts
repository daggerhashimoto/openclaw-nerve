/**
 * Who the box at the foot of the Desk writes to, and the draft in it.
 *
 * A draft holds on to the agent it was written for: a question that arrives or ends must never hand half a
 * message to somebody else. What was typed for a private question goes there or nowhere. Where an agent
 * waits for an answer, the text is that answer, and the box says so.
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { getSessionAgentId, getTopLevelAgentSessions, isPlaceholderIdentityName } from '@/features/sessions/sessionKeys';
import { promptSessions, type QuestionPrompt } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import { getSessionKey, type Session } from '@/types';

/** The default agent's own chat, which the gateway makes with its first message. */
const DEFAULT_AGENT_MAIN_KEY = 'agent:main:main';

export interface AskTarget {
  sessionKey: string;
  /** Stands in until a healthy gateway lists its first chat. */
  initial?: boolean;
  agentId?: string;
  /** What the agent is called, when it has a name. */
  name?: string;
}

/** Whether an answer to this prompt may hold something private. */
function asksPrivately(questions: QuestionsApi | null, promptId: string | undefined): boolean {
  return Boolean(promptId && questions?.state.prompts[promptId]?.questions.some((question) => question.isSecret));
}

const agentOf = ({ agentId, sessionKey }: QuestionPrompt): string | undefined =>
  agentId ?? (sessionKey ? getSessionAgentId(sessionKey) ?? undefined : undefined);

interface Owner {
  target: AskTarget;
  promptId?: string;
  /** The private question the text was typed for. The text may go there or be cleared, nothing else. */
  privateFor?: string;
}

interface AskBoxInput {
  sessions: Session[];
  agentNames: ReadonlyMap<string, string>;
  /** The agents are being read, or could not be: no agent is made up meanwhile. */
  unknown: boolean;
  /** Questions that wait here: not set aside, and not on their way out. */
  waiting: readonly QuestionPrompt[];
  questions: QuestionsApi | null;
  questionsRef: RefObject<QuestionsApi | null>;
  /** The phone's box answers the first question by itself. */
  followsLead: boolean;
}

export function useAskBox({ sessions, agentNames, unknown, waiting, questions, questionsRef, followsLead }: AskBoxInput) {
  const roots = useMemo(() => getTopLevelAgentSessions(sessions), [sessions]);
  const targets = useMemo<AskTarget[]>(() => {
    // A new gateway lists no chat until the first message, yet its default agent is there to ask
    if (roots.length === 0) return unknown ? [] : [{ sessionKey: DEFAULT_AGENT_MAIN_KEY, agentId: 'main', initial: true }];
    return roots.flatMap((session) => {
      const sessionKey = getSessionKey(session);
      if (!sessionKey) return [];
      const agentId = getSessionAgentId(sessionKey) ?? undefined;
      const known = (agentId ? agentNames.get(agentId) : undefined) ?? session.identityName?.trim();
      const name = known && !isPlaceholderIdentityName(known) ? known : agentId === 'main' ? undefined : agentId;
      return [{ sessionKey, agentId, name }];
    });
  }, [roots, agentNames, unknown]);

  // The first question of a chat that waits here is the one the box speaks for, and the text goes to it
  const canResolve = questions?.canResolve !== false;
  const replyTo = useMemo(() => {
    const map = new Map<string, string>();
    if (!canResolve) return map;
    for (const prompt of waiting) for (const key of promptSessions(prompt)) if (!map.has(key)) map.set(key, prompt.id);
    // An agent waits just the same when it asked in a chat below its own, and the box writes to the agent
    for (const prompt of waiting) {
      const agentId = agentOf(prompt);
      const own = agentId && targets.find((one) => one.agentId === agentId)?.sessionKey;
      if (own && !map.has(own)) map.set(own, prompt.id);
    }
    return map;
  }, [canResolve, waiting, targets]);

  const [picked, setPicked] = useState('');
  const [owner, setOwner] = useState<Owner | null>(null);
  const listed = owner && targets.find((one) => one.sessionKey === owner.target.sessionKey && (!one.initial || owner.target.initial));
  const lead = followsLead ? waiting[0] : undefined;
  const leadAgent = lead && agentOf(lead);
  const target = useMemo<AskTarget | null>(() => {
    if (owner) return listed ?? owner.target;
    return targets.find((one) => one.sessionKey === picked)
      ?? targets.find((one) => one.sessionKey === lead?.sessionKey)
      ?? (leadAgent ? targets.find((one) => one.agentId === leadAgent) : undefined)
      ?? targets[0] ?? null;
  }, [targets, picked, lead?.sessionKey, leadAgent, owner, listed]);

  const [draft, setText] = useState('');
  const latest = useRef({ draft, picked, target, replyTo });
  useLayoutEffect(() => { latest.current = { draft, picked, target, replyTo }; });
  const readDraft = useCallback(() => latest.current.draft, []);
  // The agent was picked by typing alone, so an empty box lets go of it
  const pickedByDraft = useRef(false);

  const pick = useCallback((sessionKey: string) => {
    const next = targets.find((one) => one.sessionKey === sessionKey);
    if (!next) return;
    if (latest.current.draft.trim()) {
      const promptId = latest.current.replyTo.get(sessionKey);
      const asked = asksPrivately(questionsRef.current, promptId) ? promptId : undefined;
      setOwner((before) => ({ target: next, promptId, privateFor: before?.privateFor ?? asked }));
    }
    pickedByDraft.current = false;
    setPicked(sessionKey);
  }, [targets, questionsRef]);

  const setDraft = useCallback((text: string) => {
    setText(text);
    const { picked: chosen, target: at, replyTo: asks } = latest.current;
    if (!text.trim()) {
      setOwner(null);
      if (pickedByDraft.current) {
        pickedByDraft.current = false;
        setPicked('');
      }
      return;
    }
    if (!at) return;
    const promptId = asks.get(at.sessionKey);
    const asked = asksPrivately(questionsRef.current, promptId) ? promptId : undefined;
    // A draft can be older than the question: what is typed while a private one waits belongs to it
    setOwner((before) => (before && (before.privateFor || !asked) ? before : { ...(before ?? { target: at, promptId }), privateFor: asked }));
    if (!chosen) {
      pickedByDraft.current = true;
      setPicked(at.sessionKey);
    }
  }, [questionsRef]);

  const route = useCallback((key: string, text: string) => {
    const promptId = latest.current.replyTo.get(key);
    const prompt = promptId ? questionsRef.current?.state.prompts[promptId] : undefined;
    // A question is known by the chats it belongs to, and the agent's own may be none of them
    const asked = prompt && !promptSessions(prompt).includes(key) ? prompt.sessionKey ?? key : key;
    return Boolean(promptId && questionsRef.current?.routeComposerMessage(asked, text, promptId));
  }, [questionsRef]);
  const promptId = target ? replyTo.get(target.sessionKey) : undefined;

  return {
    targets, target, pick, draft, setDraft, readDraft, replyTo,
    ownerMissing: Boolean(owner && !listed),
    replying: Boolean(promptId),
    /** What stands in the box answers a private question, or was typed for one: it is masked. */
    secret: asksPrivately(questions, promptId) || Boolean(owner?.privateFor),
    questionChanged: Boolean(owner?.promptId && owner.promptId !== promptId),
    privateDraft: Boolean(owner?.privateFor && owner.privateFor !== promptId),
    questionBusy: Boolean(promptId && questions?.state.submitting[promptId]),
    route: questions ? route : undefined,
  };
}
