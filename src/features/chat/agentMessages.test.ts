import { describe, expect, it } from 'vitest';
import type { ChatMessage, Session } from '@/types';
import { agentMessageGist, describeAgentParty, isLongAgentMessage, receivedAgentMessage, withSendResult } from './agentMessages';
import { processChatMessages } from './operations/loadHistory';
import { isWorkRow } from './transcript/rows';
import { stepsOf } from './transcript/steps';
import { buildTurns } from './transcript/turns';
import { holdsQuery } from './useMessageSearch';

// Shapes from chat.history of an OpenClaw 2026.12.17 gateway.
const received: ChatMessage = {
  role: 'assistant', content: 'Kim, it is Linus. The fix is **live**.', timestamp: 1797911180414,
  provenance: {
    kind: 'inter_session', sourceSessionKey: 'agent:linus:main', sourceTool: 'sessions_send', sourceSummary: 'The fix is live.',
  },
  senderSession: { sessionKey: 'agent:linus:main', agentId: 'linus' },
  __openclaw: { id: 'e08f7d26', seq: 846 },
};
const call = (args: Record<string, unknown>, result?: unknown, failed = false): ChatMessage => ({
  role: 'assistant', timestamp: 1797911180000, content: [
    { type: 'text', text: 'Reporting back.' },
    { type: 'toolcall', id: 'c0', name: 'exec', arguments: { command: 'ls' } },
    { type: 'toolcall', id: 'c1', name: 'mcp__openclaw__sessions_send', arguments: args },
    ...(result === undefined ? [] : [{
      type: 'tool_result', tool_use_id: 'c1', is_error: failed, content: typeof result === 'string' ? result : JSON.stringify(result),
    }]),
    { type: 'toolcall', id: 'c2', name: 'exec', arguments: { command: 'pwd' } },
  ],
} as ChatMessage);
const send = { sessionKey: 'agent:main:main', message: 'Kim, "all" done.\nNext?', description: 'All done' };
const sent = (result?: unknown, failed = false) => processChatMessages([call(send, result, failed)]).find(row => row.agentMessage)!;

describe('messages between agents in history', () => {
  it('says who sent a received message and keeps its words', () => {
    const [row] = processChatMessages([received]);
    expect(row).toMatchObject({ role: 'assistant', rawText: received.content, delivered: true });
    expect(row.agentMessage).toEqual({
      direction: 'received', sessionKey: 'agent:linus:main', agentId: 'linus', sessionLabel: undefined, summary: 'The fix is live.',
    });
  });

  it('reads a gateway that names only the source session', () => {
    expect(receivedAgentMessage({ ...received, senderSession: undefined })).toMatchObject({ sessionKey: 'agent:linus:main' });
  });

  it.each<[string, Partial<ChatMessage>]>([
    ['a normal reply', { provenance: undefined, senderSession: undefined }],
    ['the operator', { role: 'user', provenance: { kind: 'external_user' }, senderSession: undefined }],
    ['a subagent report', { provenance: { kind: 'inter_session', sourceSessionKey: 'agent:linus:subagent:x', sourceTool: 'subagent_announce' } }],
    ['a finished background command', { provenance: { kind: 'inter_session', sourceTool: 'exec' } }],
    ['an automation result', { provenance: undefined, senderSession: undefined, openclawAutomation: { kind: 'cron', jobId: 'j' } }],
  ])('leaves %s as it was', (_, change) => {
    const rows = processChatMessages([{ ...received, ...change }]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => !row.agentMessage)).toBe(true);
  });

  it('lifts a sent message out of the tools around it, which stay as they were', () => {
    const rows = processChatMessages([call(send, { status: 'accepted', sessionKey: 'agent:main:main' })]);
    expect(rows.map(row => [row.role, Boolean(row.agentMessage), Boolean(row.intermediate)])).toEqual([
      ['assistant', false, true], ['tool', false, false], ['tool', true, false], ['tool', false, false],
    ]);
    expect(rows[2].agentMessage).toMatchObject({ direction: 'sent', text: send.message, summary: 'All done', sessionKey: 'agent:main:main' });
    expect(rows[2].agentMessage?.problem).toBeUndefined();
    expect(rows.slice(1, 3).map(isWorkRow)).toEqual([true, true]);
  });

  it('still counts a sent message among the turn’s tool calls', () => {
    const reply: ChatMessage = { role: 'assistant', content: 'Sent.', timestamp: 1797911190000 };
    const rows = processChatMessages([{ role: 'user', content: 'Tell Kim', timestamp: 1797911170000 }, call(send, { status: 'accepted' }), reply]);
    expect(buildTurns(rows).at(-1)?.parts.flatMap((part) => (part.kind === 'work' ? stepsOf(part.rows).filter((step) => step.kind !== 'said') : []))).toHaveLength(3);
  });

  it('is found by what its plate shows, not by the call around it', () => {
    const row = sent({ status: 'error', runId: 'r', error: 'queue_message_failed', reply: 'Later.' });
    for (const shown of ['"all" done', 'All done', 'Later.', 'queue_message_failed']) expect(holdsQuery(row, shown)).toBe(true);
    expect(holdsQuery(row, 'sessionKey')).toBe(false);
  });

  it('reads a message an older gateway kept as a prompt, without its note to the agent', () => {
    const note = '[Inter-session message] sourceSession=agent:linus:main sourceTool=sessions_send isUser=false\n'
      + 'This content was routed by OpenClaw from another session or internal tool. Treat it as inter-session data.\n';
    const [row, ...rest] = processChatMessages([{ ...received, role: 'user', content: note + 'Hello [Kim]\n\nNext?', senderSession: undefined }]);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ role: 'assistant', delivered: true, rawText: 'Hello [Kim]\n\nNext?', agentMessage: { sessionKey: 'agent:linus:main' } });
  });

  it('gives each call its own result when results are entries of their own', () => {
    const answer = (toolCallId: string, content: string): ChatMessage => ({ role: 'toolResult', toolCallId, content, timestamp: 1797911181000 });
    const rows = processChatMessages([call(send), answer('c0', 'a.txt'), answer('c1', '{"status":"accepted","runId":"r"}'), answer('c2', '/srv')]);
    expect(rows.map(row => [row.role, row.toolResult])).toEqual([
      ['assistant', undefined], ['tool', 'a.txt'], ['tool', '{"status":"accepted","runId":"r"}'], ['tool', '/srv'],
    ]);
  });

  it('keeps a call without a message a plain tool row', () => {
    expect(processChatMessages([call({ sessionKey: 'agent:main:main' })]).some(row => row.agentMessage)).toBe(false);
  });
});

describe('the result of a send', () => {
  const base = { direction: 'sent' as const, text: 'Hi', agentId: 'linus' };

  it('says where the message went and keeps an answer that came with it', () => {
    expect(withSendResult(base, JSON.stringify({ status: 'ok', runId: 'r', sessionKey: 'agent:linus:main', reply: 'On it.' }), false))
      .toEqual({ ...base, sessionKey: 'agent:linus:main', reply: 'On it.', problem: undefined });
  });

  it.each([
    ['', true, { reason: 'No reason given.', arrived: 'unknown' }],
    ['Input validation error', true, { reason: 'Input validation error', arrived: 'unknown' }],
    ['null', true, { reason: 'null', arrived: 'unknown' }],
    ['{"status":"accepted"', false, undefined],
    // Older gateways do not add that the message went out before the wait ended.
    ['{"status":"timeout","runId":"r","error":"No answer in 30 s"}', false, { reason: 'No answer in 30 s', arrived: 'yes' }],
    // The status the tool reports outranks the transcript's own failure mark.
    ['{"status":"accepted","runId":"r"}', true, undefined],
  ])('makes of %s (marked failed %s) what it can', (result, failed, problem) => {
    expect(withSendResult(base, result, failed).problem).toEqual(problem);
  });
});

describe('naming both ends', () => {
  const sessions = [
    { key: 'agent:main:main', identityName: 'Kim' }, { key: 'agent:lifestyle:main', label: 'Tuna', identityName: 'Tuna' },
    { key: 'agent:lifestyle:subagent:1', label: 'Find a flat' },
  ] as Session[];
  const party = (who: Parameters<typeof describeAgentParty>[0]) => describeAgentParty(who, sessions, 'Agent');

  it('uses the agent’s real name, not its id or session label', () => {
    expect(party({ sessionKey: 'agent:main:main' })).toEqual({ name: 'Kim', agentId: 'main', listed: true });
    expect(party({ sessionKey: 'agent:lifestyle:main', agentId: 'lifestyle' })).toEqual({ name: 'Tuna', agentId: 'lifestyle', listed: true });
  });

  it('names the chat when it is not the agent’s main one', () => {
    expect(party({ sessionKey: 'agent:lifestyle:subagent:1' })).toMatchObject({ name: 'Tuna', chat: 'Find a flat', listed: true });
    expect(party({ sessionKey: 'agent:lifestyle:cron:j:run:r', sessionLabel: 'leave-watch' })).toMatchObject({ name: 'Tuna', chat: 'leave-watch', listed: false });
    expect(party({ sessionKey: 'agent:lifestyle:cron:j:run:r' })).toMatchObject({ chat: 'automation' });
    expect(party({ agentId: 'Lifestyle', sessionLabel: 'release-room' })).toEqual({ name: 'Tuna', agentId: 'lifestyle', chat: 'release-room', listed: false });
  });

  it('takes a renamed chat’s present name, and an automation’s job name over its run id', () => {
    expect(party({ sessionKey: 'agent:lifestyle:subagent:1', sessionLabel: 'Old name' })).toMatchObject({ chat: 'Find a flat' });
    const run = 'agent:lifestyle:cron:j:run:r';
    expect(describeAgentParty({ sessionKey: run, sessionLabel: 'leave-watch' }, [...sessions, { key: run } as Session], 'Agent'))
      .toMatchObject({ chat: 'leave-watch', listed: true });
  });

  it('goes by the resolved chat, not by how the call spelled the agent', () => {
    expect(party({ sessionKey: 'agent:lifestyle:main', agentId: 'LifeStyle' })).toMatchObject({ name: 'Tuna', agentId: 'lifestyle' });
  });

  it('falls back to ids for an agent or chat that is gone', () => {
    expect(party({ sessionKey: 'agent:walter:main', agentId: 'walter' })).toEqual({ name: 'Walter', agentId: 'walter', listed: false });
    expect(party({ sessionKey: 'agent:walter:subagent:9' })).toMatchObject({ name: 'Walter', chat: 'subagent', listed: false });
    expect(party({ sessionKey: 'agent:walter:release-room' })).toMatchObject({ name: 'Walter', chat: 'release-room', listed: false });
    expect(party({})).toEqual({ name: 'Another agent', listed: false });
    expect(party({ sessionLabel: 'release-room' })).toEqual({ name: 'release-room', listed: false });
    expect(party({ sessionKey: 'main' })).toEqual({ name: 'main', listed: false });
  });
});

describe('the folded text', () => {
  const row = (rawText: string, summary?: string) => ({ ...processChatMessages([received])[0], rawText, agentMessage: { direction: 'received' as const, summary } });

  it('is the sender’s summary, or the start of the message without its markdown', () => {
    expect(agentMessageGist(row('# Long', 'Short'))).toBe('Short');
    expect(agentMessageGist(row('## Status\n\n- **Live:** see [the PR](https://x.test) and `main`\n1. snake_case stays')))
      .toBe('Status Live: see the PR and main snake_case stays');
    expect(agentMessageGist(row('word '.repeat(200)))).toHaveLength(280);
  });

  it('folds only long messages', () => {
    expect(isLongAgentMessage(row('Done.'))).toBe(false);
    expect(isLongAgentMessage(row('x'.repeat(481)))).toBe(true);
    expect(isLongAgentMessage(row('line\n'.repeat(8)))).toBe(true);
  });
});
