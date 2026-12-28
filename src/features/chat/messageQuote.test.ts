import { describe, expect, it } from 'vitest';
import { buildQuotedTurn, canQuoteTurn, formatQuotedReply, isQuotedMessage, MAX_QUOTED_TEXT } from './messageQuote';
import type { ChatMsg } from './types';
import type { Turn } from './transcript/turns';

function row(role: ChatMsg['role'], rawText: string, more: Partial<ChatMsg> = {}): ChatMsg {
  return { msgId: `m-${rawText}`, role, html: '', rawText, timestamp: new Date('2026-12-28T09:00:00Z'), ...more };
}

function turnWith(parts: Turn['parts'], ask: ChatMsg | null = null): Turn {
  const rows = ask ? [ask, ...parts.flatMap((p) => (p.kind === 'answer' || p.kind === 'line' || p.kind === 'work' ? ('row' in p ? [p.row] : p.rows) : []))] : parts.flatMap((p) => ('row' in p ? [p.row] : p.rows));
  return { key: 'turn-1', head: ask ? 'prompt' : 'none', ask, at: new Date('2026-12-28T09:00:00Z'), day: '2026-12-28', parts, rows };
}

describe('message quotes', () => {
  it('quotes an answer with the agent name and a prompt with You, without transport tags', () => {
    const replyTurn = turnWith([{ kind: 'answer', key: 'a', row: row('assistant', '第一行结论\n\n第二行细节'), elapsed: null }], row('user', '问个问题'));
    expect(buildQuotedTurn(replyTurn, 'Ada')).toEqual({
      id: 'turn-1', author: 'Ada', text: '第一行结论\n\n第二行细节', preview: '第一行结论 第二行细节',
    });

    const askOnly = turnWith([], row('user', '[Mon 2026-12-28 09:00 GMT+8] [voice] 请核对 预算表'));
    expect(buildQuotedTurn(askOnly, 'Ada')).toMatchObject({ author: 'You', text: '请核对 预算表' });
  });

  it('refuses streaming, pending, failed and thinking messages', () => {
    expect(canQuoteTurn(turnWith([{ kind: 'answer', key: 'a', row: row('assistant', 'writing', { streaming: true }), elapsed: null }]))).toBe(false);
    expect(canQuoteTurn(turnWith([{ kind: 'answer', key: 'a', row: row('assistant', 'pending', { pending: true }), elapsed: null }]))).toBe(false);
    expect(canQuoteTurn(turnWith([{ kind: 'answer', key: 'a', row: row('assistant', 'failed', { failed: true }), elapsed: null }]))).toBe(false);
    expect(canQuoteTurn(turnWith([{ kind: 'answer', key: 'a', row: row('assistant', 'think', { isThinking: true }), elapsed: null }]))).toBe(false);
  });

  it('caps oversized quotes and formats multiline Markdown blockquotes', () => {
    const long = buildQuotedTurn(turnWith([{ kind: 'answer', key: 'a', row: row('assistant', 'x'.repeat(MAX_QUOTED_TEXT + 50)), elapsed: null }]), 'Ada');
    expect(long?.text).toHaveLength(MAX_QUOTED_TEXT + 1);
    expect(long?.text.endsWith('…')).toBe(true);
    expect(isQuotedMessage(long)).toBe(true);
    expect(isQuotedMessage({ id: 'broken' })).toBe(false);

    expect(formatQuotedReply({ id: 'q', author: 'Ada', text: '第一行\n\n第三行', preview: '第一行' }, '那就按这个改'))
      .toBe('> Ada: 第一行\n>\n> 第三行\n\n那就按这个改');
    expect(formatQuotedReply({ id: 'q2', author: 'You', text: '我的想法', preview: '我的想法' }, '补充'))
      .toBe('> Operator: 我的想法\n\n补充');
    expect(formatQuotedReply(undefined, '原样')).toBe('原样');
  });
});
