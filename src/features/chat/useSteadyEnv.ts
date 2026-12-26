import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { stepsOf } from './transcript/steps';
import type { DescribeParty, TranscriptEnv } from './transcript/env';
import type { ChatMsg } from './types';

/** The same function for as long as there is one, which calls the latest one it was given. For events only. */
function useSteady<A extends unknown[], R>(fn: ((...args: A) => R) | undefined): ((...args: A) => R) | undefined {
  const latest = useRef(fn);
  useLayoutEffect(() => { latest.current = fn; });
  const steady = useCallback((...args: A) => latest.current?.(...args) as R, []);
  return fn ? steady : undefined;
}

/** Everybody this chat names besides its own agent, in one text: it changes when a name does. */
function namesIn(messages: readonly ChatMsg[], describeParty: DescribeParty | undefined): string {
  if (!describeParty) return '';
  const said = (who: Parameters<DescribeParty>[0]) => {
    const { name, chat, listed } = describeParty(who);
    return `${name}\t${chat ?? ''}\t${listed}`;
  };
  return messages.flatMap((row) => {
    if (row.agentMessage) return [said(row.agentMessage)];
    if (row.delivery?.sessionKey) return [said({ sessionKey: row.delivery.sessionKey, sessionLabel: row.delivery.name })];
    if (row.role !== 'tool') return [];
    return stepsOf([row]).flatMap(({ call }) => (typeof call?.input?.agentId === 'string' ? [said({ agentId: call.input.agentId })] : []));
  }).join('\n');
}

/**
 * What the turns need to know, as one object that changes only when something they show does. The list of
 * chats changes with every token an agent spends; a long chat must not be drawn again for that.
 */
export function useSteadyEnv(given: TranscriptEnv, messages: readonly ChatMsg[]): TranscriptEnv {
  const { agentName, agentLetters, agentId, sessionKey, pathLinkPrefixes, pathLinkAliases, cronWords, HandedWork, describeParty } = given;
  const names = useMemo(() => namesIn(messages, describeParty), [messages, describeParty]);
  const [described, setDescribed] = useState({ names, describeParty });
  if (described.names !== names || Boolean(described.describeParty) !== Boolean(describeParty)) setDescribed({ names, describeParty });
  const onOpenWorkspacePath = useSteady(given.onOpenWorkspacePath);
  const onOpenBeadId = useSteady(given.onOpenBeadId);
  const onOpenSession = useSteady(given.onOpenSession);
  const onCompose = useSteady(given.onCompose);
  const onShowMore = useSteady(given.onShowMore);
  const steadyDescribe = described.describeParty;
  return useMemo(() => ({
    agentName, agentLetters, agentId, sessionKey, pathLinkPrefixes, pathLinkAliases, cronWords, HandedWork,
    describeParty: steadyDescribe, onOpenWorkspacePath, onOpenBeadId, onOpenSession, onShowMore, onCompose,
  }), [agentName, agentLetters, agentId, sessionKey, pathLinkPrefixes, pathLinkAliases, cronWords, HandedWork,
    steadyDescribe, onOpenWorkspacePath, onOpenBeadId, onOpenSession, onShowMore, onCompose]);
}
