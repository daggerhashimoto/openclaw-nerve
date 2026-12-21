import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { asMessagesPage } from '../../src/hermes/types.js';
import { decodeCursor, encodeCursor, PageBudget, utf8Bytes } from '../../src/mapping/paging.js';
import { SessionKeys, slugOf } from '../../src/mapping/sessionKeys.js';
import { CUT_MARKER, entryIdOf, mapRow, mapRows, rowIdOf, textOf } from '../../src/mapping/transcript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** A capture of `GET /api/sessions/{id}/messages` from Hermes v1.0.0: three tool turns. */
const readback = (JSON.parse(readFileSync(path.join(here, '../fixtures/messages-default.json'), 'utf8')) as { response: { body: unknown } }).response.body;

describe('SessionKeys', () => {
  const keys = new SessionKeys('hermes');

  it('names the main key and direct keys', () => {
    expect(keys.mainKey).toBe('agent:hermes:main');
    expect(keys.directKeyFor('api_1796846543_dcf7a0eb')).toBe('agent:hermes:direct:api_1796846543_dcf7a0eb');
    expect(keys.directKeyFor('has space')).toMatch(/^agent:hermes:direct:h~[0-9a-f]{24}$/);
    expect(slugOf('has space')).toBe(slugOf('has space'));
    expect(slugOf('a')).not.toBe(slugOf('b c'));
  });

  it('gives back a plain id from a direct key, never a hashed one', () => {
    expect(keys.plainIdOf('agent:hermes:direct:abc_1.2-3')).toBe('abc_1.2-3');
    expect(keys.plainIdOf(keys.directKeyFor('has space'))).toBeNull();
    expect(keys.plainIdOf('agent:hermes:direct:a/b')).toBeNull();
    expect(keys.plainIdOf('agent:other:direct:abc')).toBeNull();
    expect(keys.plainIdOf('agent:hermes:main')).toBeNull();
  });

  it('never takes `.` or `..` for a plain id, which a URL path would read as a step', () => {
    expect(keys.plainIdOf('agent:hermes:direct:..')).toBeNull();
    expect(keys.plainIdOf('agent:hermes:direct:.')).toBeNull();
    expect(keys.plainIdOf('agent:hermes:direct:project.one')).toBe('project.one');
    expect(slugOf('..')).toMatch(/^h~[0-9a-f]{24}$/);
    expect(keys.directKeyFor('.')).toMatch(/^agent:hermes:direct:h~/);
  });

  it('checks a client\'s key before anything uses it', () => {
    expect(keys.check('agent:hermes:main')).toBe('agent:hermes:main');
    for (const bad of ['', 'main', 'agent:hermes:has space', `agent:${'x'.repeat(300)}`, 'agent:hermes:é', 42, null]) {
      expect(() => keys.check(bad)).toThrow(/sessionKey/);
    }
    expect(keys.owns('agent:hermes:anything')).toBe(true);
    expect(keys.owns('agent:hermes:')).toBe(false);
    expect(keys.owns('agent:main:main')).toBe(false);
  });
});

describe('transcript rows', () => {
  it('scrubs decoded clarify answer strings before truncation, preserving JSON and ordinary choices', () => {
    const token = 'fake"key\\example';
    const answers = [token, 'plain "quoted" choice', 'multi\nline'];
    const content = JSON.stringify({ responses: [{ user_response: answers }, { user_response: null }], outcome: 'submitted' });
    const row = { id: 1, role: 'tool', tool_name: 'clarify', content };
    const options = { maxChars: 1000, scrub: (text: string) => text.replaceAll(token, '[redacted]') };
    const text = mapRow(row, options)!.content[0].text as string;
    expect(JSON.parse(text)).toEqual({
      responses: [{ user_response: ['[redacted]', ...answers.slice(1)] }, { user_response: null }], outcome: 'submitted',
    });
    expect(mapRow(row, { ...options, maxChars: 45 })!.content[0].text).toContain('[redacted]');
    expect(mapRow({ ...row, tool_name: null }, options)!.content[0].text).toBe(text);
    expect(mapRow({ ...row, tool_name: 'read' }, options)!.content[0].text).toBe(content);
  });

  it('maps the captured Hermes transcript into the entries Nerve reads', () => {
    const page = asMessagesPage(readback, 'x');
    expect(page).toMatchObject({ sessionId: 'hsr0-seed-paging', hasMore: false, nextCursor: null });
    const entries = mapRows(page.rows, { maxChars: 8_000 });
    // session_meta (113) is not an entry; prompts come back as internal_notification and stay prompts
    expect(entries.map((e) => `${e.__openclaw.id}:${e.role}`)).toEqual([
      'h108:user', 'h109:assistant', 'h111:toolResult', 'h112:assistant',
      'h114:user', 'h115:assistant', 'h116:toolResult', 'h117:assistant',
      'h118:user', 'h120:assistant', 'h121:toolResult', 'h126:assistant',
    ]);
    const [user, call, result, reply] = entries;
    expect(user).toEqual({
      role: 'user',
      content: [{ type: 'text', text: "Use the terminal tool to run `echo page-1`, then reply 'done 1'." }],
      timestamp: expect.any(Number),
      __openclaw: { id: 'h108' },
    });
    // reasoning_content is a single space here: no thinking block
    expect(call.content).toEqual([{ type: 'toolCall', id: 'call_feeda80b1533425c8b68b273', name: 'terminal', arguments: { command: 'echo page-1' } }]);
    expect(call.stopReason).toBe('toolUse');
    expect(result).toMatchObject({ toolCallId: 'call_feeda80b1533425c8b68b273', toolName: 'terminal', isError: false, content: [{ type: 'text', text: '{"output": "page-1", "exit_code": 0, "error": null}' }] });
    expect(reply).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'done 1' }] });
  });

  it('puts the send\'s key on its prompt and the run on its rows', () => {
    const page = asMessagesPage(readback, 'x');
    const bindings = (id: number) => (id === 108 ? { promptOf: 'k', runId: 'k' } : id === 112 ? { runId: 'k', terminal: true } : id < 113 ? { runId: 'k' } : null);
    const entries = mapRows(page.rows, { maxChars: 8_000, bindings });
    expect(entries[0].idempotencyKey).toBe('k:user');
    expect(entries[1].__openclaw).toEqual({ id: 'h109', runId: 'k' });
    expect(entries[3].__openclaw).toEqual({ id: 'h112', runId: 'k', runTerminal: true });
    expect(entries[4].__openclaw).toEqual({ id: 'h114' });
  });

  it('keeps what a stop leaves visible and hides what Hermes hid (a captured stopped run)', () => {
    const rows = [
      { id: 84, role: 'assistant', content: '', tool_calls: [{ id: 'c', function: { name: 'terminal', arguments: '{"command":"sleep 60"}' } }], finish_reason: 'tool_calls' },
      { id: 85, role: 'tool', content: '{"output": "[Command interrupted]", "exit_code": 130, "error": null}', tool_call_id: 'c', tool_name: 'terminal' },
      { id: 86, role: 'assistant', content: '', display_kind: 'hidden', finish_reason: 'interrupted' },
      { id: 88, role: 'assistant', content: 'Your request was not processed. Send it again if you still want me to carry it out.', display_kind: 'failed_turn' },
      { id: 96, role: 'user', content: '[OUT-OF-BAND USER MESSAGE] go on', display_kind: 'steer' },
    ];
    const entries = mapRows(rows, { maxChars: 8_000 });
    expect(entries.map((e) => `${e.__openclaw.id}:${e.role}`)).toEqual(['h84:assistant', 'h85:toolResult', 'h88:assistant', 'h96:user']);
    expect(entries[1].isError).toBe(true);
  });

  it('cuts long text fields as OpenClaw does, flagging the entry', () => {
    const long = 'x'.repeat(50);
    const reply = mapRow({ id: 9, role: 'assistant', content: long, reasoning_content: long, finish_reason: 'stop' }, { maxChars: 10 })!;
    expect(reply.content).toEqual([{ type: 'thinking', thinking: `${'x'.repeat(10)}${CUT_MARKER}` }, { type: 'text', text: `${'x'.repeat(10)}${CUT_MARKER}` }]);
    expect(reply.__openclaw).toMatchObject({ truncated: true, reason: 'display-cap' });
    const tool = mapRow({ id: 10, role: 'tool', content: long, tool_call_id: 'c', tool_name: 't' }, { maxChars: 10 })!;
    expect(tool.__openclaw).toMatchObject({ truncated: true, reason: 'display-cap', truncatedField: 'content' });
    const args = mapRow({ id: 11, role: 'assistant', content: '', tool_calls: [{ id: 'c', function: { name: 't', arguments: `{"a":"${long}"}` } }] }, { maxChars: 10 })!;
    expect(args.content[0]).toMatchObject({ type: 'toolCall', arguments: { preview: expect.stringContaining(CUT_MARKER) } });
  });

  it('never cuts between the halves of a surrogate pair', () => {
    const entry = mapRow({ id: 1, role: 'assistant', content: 'a😀b', finish_reason: 'stop' }, { maxChars: 2 })!;
    expect(entry.content[0]).toEqual({ type: 'text', text: `a${CUT_MARKER}` });
    const whole = mapRow({ id: 2, role: 'assistant', content: 'a😀b', finish_reason: 'stop' }, { maxChars: 3 })!;
    expect(whole.content[0]).toEqual({ type: 'text', text: `a😀${CUT_MARKER}` });
  });

  it('leaves out rows that are not transcript entries', () => {
    expect(mapRow({ id: 1, role: 'session_meta' }, { maxChars: 10 })).toBeNull();
    expect(mapRow({ id: 2, role: 'system', content: 'x' }, { maxChars: 10 })).toBeNull();
    expect(mapRow({ id: 3, role: 'user', content: 'x', display_kind: 'hidden' }, { maxChars: 10 })).toBeNull();
    expect(mapRow({ id: 4, role: 'assistant', content: '', reasoning_content: '  ' }, { maxChars: 10 })).toBeNull();
  });

  it('reads a tool error, multi-part content and odd arguments', () => {
    expect(mapRow({ id: 1, role: 'tool', content: '{"output":"","error":"boom"}' }, { maxChars: 100 })?.isError).toBe(true);
    expect(textOf([{ type: 'text', text: 'a' }, { type: 'image_url' }, 'b'])).toBe('a[image_url]b');
    expect(textOf(null)).toBe('');
    const odd = mapRow({ id: 2, role: 'assistant', content: '', tool_calls: [{ function: { name: 'x', arguments: 'not json' } }, { function: { arguments: '[1]' } }] }, { maxChars: 100 })!;
    expect(odd.content).toEqual([
      { type: 'toolCall', id: 'h2-call', name: 'x', arguments: { raw: 'not json' } },
      { type: 'toolCall', id: 'h2-call', name: 'tool', arguments: { value: [1] } },
    ]);
  });

  it('turns row ids into entry ids and back, refusing anything else', () => {
    expect(entryIdOf(42)).toBe('h42');
    expect(rowIdOf('h42')).toBe(42);
    for (const bad of ['42', 'h0', 'h-1', 'h1.5', 'h99999999999999999', 'x', 7, null]) expect(rowIdOf(bad)).toBeNull();
  });

  it('does not resolve Object.prototype keys in finish_reason', () => {
    const mapped = mapRow(
      { id: 7, role: 'assistant', content: 'hi', finish_reason: 'toString', timestamp: 1_700_000_000 },
      { maxChars: 1000 },
    );
    expect(mapped?.stopReason).toBe('toString');
  });
});

describe('paging', () => {
  it('round-trips a cursor and refuses tampered ones', () => {
    const cursor = { sid: 'api_1', hc: 'WzEsInIiLDVd', before: 12, skip: 3 };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    expect(decodeCursor(encodeCursor({ sid: 's', hc: null, before: null, skip: 0 }))).toEqual({ sid: 's', hc: null, before: null, skip: 0 });
    for (const bad of ['', 'hs1.', 'hs1.!!!', `hs1.${Buffer.from('[1,2]').toString('base64url')}`, `hs1.${Buffer.from('["s",null,-1,0]').toString('base64url')}`, 'x'.repeat(5000)]) {
      expect(decodeCursor(bad)).toBeNull();
    }
  });

  it('fills a page within the limit and the bytes, always taking the first entry', () => {
    const budget = new PageBudget<string>(10, 20);
    expect(budget.offer('a', 15)).toBe(true);
    expect(budget.offer('b', 3)).toBe(false);
    const exact = new PageBudget<string>(10, 2 + 5 + 1 + 5);
    expect(exact.offer('x', 5) && exact.offer('y', 5)).toBe(true);
    expect(exact.oldestFirst()).toEqual(['y', 'x']);
    const huge = new PageBudget<string>(10, 1);
    expect(huge.offer('big', 1_000)).toBe(true);
    const limited = new PageBudget<string>(1, 1e9);
    limited.offer('a', 1);
    expect(limited.full).toBe(true);
    expect(utf8Bytes(['é'])).toBe(6);
  });
});
