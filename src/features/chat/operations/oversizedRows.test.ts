import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/types';
import { clearRecoveredRows, clearSessionRecoveredRows, isCutShort, readWholeMessage, withWholeRows } from './oversizedRows';

const CAP = 8000;
const LONG = 'word '.repeat(4000).trim();

/** A text field as chat.history cuts it: the first `maxChars` characters, then the marker. */
function cut(text: string): string {
  return `${text.slice(0, CAP)}\n...(truncated)...`;
}

function cutReply(id: string, text = LONG): ChatMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: cut(text) }],
    timestamp: 1,
    __openclaw: { id, seq: 7, truncated: true, reason: 'display-cap' },
  } as ChatMessage;
}

function wholeReply(id: string, text = LONG): ChatMessage {
  return { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1, __openclaw: { id } } as ChatMessage;
}

type Call = { method: string } & Record<string, unknown>;

function gateway(answer: (id: string) => unknown = (id) => ({ ok: true, message: wholeReply(id) })) {
  const calls: Call[] = [];
  const rpc = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, ...params });
    if (method === 'chat.message.get') return answer(String(params.messageId));
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls, asked: () => calls.filter((c) => c.method === 'chat.message.get').map((c) => c.messageId) };
}

describe('isCutShort', () => {
  it('knows a reply, prompt or subagent report whose words chat.history cut', () => {
    expect(isCutShort(cutReply('a-1'))).toBe(true);
    expect(isCutShort({ role: 'user', content: cut(LONG), timestamp: 1, __openclaw: { id: 'u-1', truncated: true } } as ChatMessage)).toBe(true);
    expect(isCutShort({ role: 'custom', content: cut(LONG), timestamp: 1, __openclaw: { id: 'c-1', truncated: true, reason: 'display-cap' } } as unknown as ChatMessage)).toBe(true);
  });

  it('is not fooled by cut tool output, an unflagged marker, a flag with nothing cut, or a row without an id', () => {
    const toolActivity = {
      role: 'assistant',
      content: [{ type: 'text', text: cut(LONG) }, { type: 'toolCall', name: 'exec', arguments: { command: 'x' } }],
      timestamp: 1,
      __openclaw: { id: 'a-1', truncated: true, reason: 'display-cap', truncatedField: 'activity' },
    } as ChatMessage;
    const toolResult = { role: 'toolResult', content: [{ type: 'text', text: cut(LONG) }], timestamp: 2, __openclaw: { id: 't-1', truncated: true } } as unknown as ChatMessage;
    const flaggedOnly = { role: 'assistant', content: [{ type: 'text', text: 'short' }], timestamp: 3, __openclaw: { id: 'a-2', truncated: true } } as ChatMessage;
    const quoted = wholeReply('a-3', 'it said ...(truncated)...');
    const noId = { ...cutReply('x'), __openclaw: { truncated: true } } as ChatMessage;
    const otherReason = { ...cutReply('a-4'), __openclaw: { id: 'a-4', truncated: true, reason: 'oversized' } } as ChatMessage;
    for (const message of [toolActivity, toolResult, flaggedOnly, quoted, noId, otherReason]) expect(isCutShort(message)).toBe(false);
  });
});

describe('readWholeMessage', () => {
  beforeEach(() => clearRecoveredRows());

  it('reads a cut message whole, in its own place', async () => {
    const { rpc, calls } = gateway();
    const whole = await readWholeMessage(rpc, 'agent:main:main', 'sid', cutReply('a-1'));

    expect(whole.content).toEqual([{ type: 'text', text: LONG }]);
    expect(whole.__openclaw).toMatchObject({ id: 'a-1', seq: 7 });
    expect(whole.__openclaw?.truncated).toBeUndefined();
    expect(whole.__openclaw?.reason).toBeUndefined();
    expect(calls).toEqual([{ method: 'chat.message.get', sessionKey: 'agent:main:main', messageId: 'a-1', sessionId: 'sid' }]);
  });

  it('throws with the reason when the gateway cannot give it whole, and asks again next time', async () => {
    const answers: unknown[] = [{ ok: false, unavailableReason: 'not_found' }, { ok: true, message: cutReply('a-1') }];
    const { rpc, asked } = gateway(() => answers.shift() ?? { ok: true, message: wholeReply('a-1') });

    await expect(readWholeMessage(rpc, 'k', 'sid', cutReply('a-1'))).rejects.toThrow('not found');
    await expect(readWholeMessage(rpc, 'k', 'sid', cutReply('a-1'))).rejects.toThrow('could not return it');
    await expect(readWholeMessage(rpc, 'k', 'sid', cutReply('a-1'))).resolves.toMatchObject({ content: [{ text: LONG }] });
    expect(asked()).toEqual(['a-1', 'a-1', 'a-1']);
  });

  it('passes on a failed request', async () => {
    const rpc = async () => { throw new Error('socket closed'); };
    await expect(readWholeMessage(rpc, 'k', undefined, cutReply('a-1'))).rejects.toThrow('socket closed');
  });
});

describe('withWholeRows: cut messages', () => {
  beforeEach(() => clearRecoveredRows());

  it('leaves cut messages as the gateway sent them until the reader asks for one', async () => {
    const messages = [cutReply('a-1'), cutReply('a-2')];
    const { rpc, calls } = gateway();

    expect(await withWholeRows(rpc, 'k', 'sid', messages)).toBe(messages);
    expect(calls).toEqual([]);
  });

  it('puts a message the reader read whole back whole on later reads of the session, without asking again', async () => {
    const { rpc, asked } = gateway();
    await readWholeMessage(rpc, 'k', 'sid', cutReply('a-1'));

    const out = await withWholeRows(rpc, 'k', 'sid', [cutReply('a-1'), cutReply('a-2')]);
    expect(out[0].content).toEqual([{ type: 'text', text: LONG }]);
    expect(isCutShort(out[0])).toBe(false);
    expect(isCutShort(out[1])).toBe(true);
    // Another session with an entry of the same id is another message
    expect(isCutShort((await withWholeRows(rpc, 'other', 'sid', [cutReply('a-1')]))[0])).toBe(true);
    expect(asked()).toEqual(['a-1']);
  });

  it('still reads placeholder rows whole by itself', async () => {
    const placeholder = { role: 'assistant', content: [{ type: 'text', text: '[chat.history omitted: message too large]' }], timestamp: 1, __openclaw: { id: 'p-1', truncated: true } } as ChatMessage;
    const { rpc, asked } = gateway();
    const out = await withWholeRows(rpc, 'k', 'sid', [placeholder, cutReply('a-1')]);

    expect(out[0].content).toEqual([{ type: 'text', text: LONG }]);
    expect(isCutShort(out[1])).toBe(true);
    expect(asked()).toEqual(['p-1']);
  });

  it('keys cached entries by sessionId and evicts only the target session on clearSessionRecoveredRows', async () => {
    const { rpc } = gateway();
    await readWholeMessage(rpc, 'k', 'sid-1', cutReply('a-1'));
    await readWholeMessage(rpc, 'other', 'sid-1', cutReply('a-1'));

    // Same sessionKey and messageId under a new sessionId must not reuse the old session's cached full entry
    const differentSid = await withWholeRows(rpc, 'k', 'sid-2', [cutReply('a-1')]);
    expect(isCutShort(differentSid[0])).toBe(true);

    // Same sessionKey and sessionId still hits cache before eviction
    const sameSid = await withWholeRows(rpc, 'k', 'sid-1', [cutReply('a-1')]);
    expect(isCutShort(sameSid[0])).toBe(false);

    // Evicting 'k' drops 'k' entries without touching 'other'
    clearSessionRecoveredRows('k');
    expect(isCutShort((await withWholeRows(rpc, 'k', 'sid-1', [cutReply('a-1')]))[0])).toBe(true);
    expect(isCutShort((await withWholeRows(rpc, 'other', 'sid-1', [cutReply('a-1')]))[0])).toBe(false);
  });
});
