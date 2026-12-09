import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { asMessagesPage } from '../../src/hermes/types.js';
import { decodeCursor, encodeCursor, PageBudget, utf8Bytes } from '../../src/mapping/paging.js';
import { SessionKeys, slugOf } from '../../src/mapping/sessionKeys.js';
import { CUT_MARKER, entryIdOf, mapRow, mapRows, rowIdOf, textOf } from '../../src/mapping/transcript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const readback = (JSON.parse(readFileSync(path.join(here, '../fixtures/hermes-v1-history-readback.json'), 'utf8')) as { capture: unknown }).capture;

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
  it('maps the captured Hermes read-back into the entries Nerve reads', () => {
    const page = asMessagesPage(readback, 'x');
    const entries = mapRows(page.rows, { maxChars: 8_000 });
    expect(entries.map((e) => e.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    const [user, call, result, reply] = entries;
    expect(user).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Use your terminal tool to run `ls -la` in the current working directory, then tell me in one sentence which files are there.' }],
      timestamp: 1796846544042,
      __openclaw: { id: 'h1' },
    });
    // The capture's reasoning_content is a single space: no thinking block
    expect(call.content).toEqual([{ type: 'toolCall', id: 'call_bb991e229cff4d65ad46be3f', name: 'terminal', arguments: { command: 'ls -la' } }]);
    expect(call.stopReason).toBe('toolUse');
    expect(result).toMatchObject({ toolCallId: 'call_bb991e229cff4d65ad46be3f', toolName: 'terminal', isError: false, __openclaw: { id: 'h3' } });
    expect(reply).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'The directory is empty except for one file, hello.txt (28 bytes).' }] });
  });

  it('puts the send\'s key on its prompt and the run on its rows', () => {
    const page = asMessagesPage(readback, 'x');
    const bindings = (id: number) => (id === 1 ? { promptOf: 'k', runId: 'k' } : id === 4 ? { runId: 'k', terminal: true } : { runId: 'k' });
    const entries = mapRows(page.rows, { maxChars: 8_000, bindings });
    expect(entries[0].idempotencyKey).toBe('k:user');
    expect(entries[1].__openclaw).toEqual({ id: 'h2', runId: 'k' });
    expect(entries[3].__openclaw).toEqual({ id: 'h4', runId: 'k', runTerminal: true });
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
    expect(budget.offer('b', 3)).toBe(false); // 2 + 15 + 1 + 3 = 21 > 20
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
