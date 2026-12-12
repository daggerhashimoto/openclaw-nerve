import { readFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SseParseError, SseParser, type SseMessage } from '../../src/hermes/sse.js';

const fixture = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/runs-events-tool-single.sse'), 'utf8');

function feed(chunks: string[]): SseMessage[] {
  const parser = new SseParser();
  const out: SseMessage[] = [];
  for (const chunk of chunks) out.push(...parser.push(chunk));
  parser.end();
  return out;
}

describe('SseParser', () => {
  it('reads the captured Hermes run stream: five events, comments skipped, ids kept', () => {
    const messages = feed([fixture]);
    expect(messages.map((m) => JSON.parse(m.data).event)).toEqual(['tool.started', 'tool.completed', 'message.delta', 'message.delta', 'run.completed']);
    expect(messages.map((m) => m.id)).toEqual(['0', '1', '2', '3', '4']);
    expect(messages.every((m) => m.event === 'message')).toBe(true);
  });

  it('gives the same events however the stream is cut, down to single characters', () => {
    const whole = feed([fixture]);
    for (const size of [1, 2, 3, 7, 64]) {
      const chunks: string[] = [];
      for (let i = 0; i < fixture.length; i += size) chunks.push(fixture.slice(i, i + size));
      expect(feed(chunks)).toEqual(whole);
    }
  });

  it('survives a UTF-8 character cut between reads when decoded with a StringDecoder', () => {
    const bytes = Buffer.from('data: {"delta":"漢字 🚀"}\n\n', 'utf8');
    const decoder = new StringDecoder('utf8');
    const parser = new SseParser();
    const out: SseMessage[] = [];
    for (let i = 0; i < bytes.length; i++) out.push(...parser.push(decoder.write(bytes.subarray(i, i + 1))));
    expect(out).toEqual([{ event: 'message', data: '{"delta":"漢字 🚀"}', id: null }]);
  });

  it('joins multi-line data, takes CR, LF and CRLF line ends, and a CRLF split across chunks', () => {
    expect(feed(['event: x\r\ndata: a\r\ndata: b\r\n\r\n'])).toEqual([{ event: 'x', data: 'a\nb', id: null }]);
    expect(feed(['data: one\rdata: two\r\r'])).toEqual([{ event: 'message', data: 'one\ntwo', id: null }]);
    expect(feed(['data: a\r', '\ndata: b\r', '\n\r', '\n'])).toEqual([{ event: 'message', data: 'a\nb', id: null }]);
  });

  it('follows the standard on fields: one space stripped, no colon, empty data, BOM, sticky id', () => {
    expect(feed(['﻿data:  two spaces\n\n'])).toEqual([{ event: 'message', data: ' two spaces', id: null }]);
    expect(feed(['data\n\n'])).toEqual([{ event: 'message', data: '', id: null }]);
    expect(feed(['id: 7\ndata: a\n\ndata: b\n\n']).map((m) => m.id)).toEqual(['7', '7']);
    expect(feed(['id: 1\u00002\ndata: a\n\n'])[0].id).toBeNull();
    expect(feed([': only a comment\n\n', 'retry: 10\n\n'])).toEqual([]);
  });

  it('drops an event the stream ended in the middle of (a disconnect)', () => {
    const parser = new SseParser();
    expect(parser.push('id: 1\ndata: {"event":"message.delta"}\n\nid: 2\ndata: {"event":"run.comp')).toHaveLength(1);
    parser.end();
    expect(parser.push('data: fresh\n\n')).toEqual([{ event: 'message', data: 'fresh', id: '1' }]);
    expect(parser.lastEventId).toBe('1');
  });

  it('counts keepalive comments and refuses an unbounded line', () => {
    const parser = new SseParser({ maxEventBytes: 64 });
    parser.push(': keepalive\n\n: keepalive\n\n');
    expect(parser.comments).toBe(2);
    expect(() => parser.push(`data: ${'x'.repeat(100)}`)).toThrow(SseParseError);
    expect(() => new SseParser({ maxEventBytes: 64 }).push(`data: ${'x'.repeat(40)}\ndata: ${'y'.repeat(40)}\n`)).toThrow(SseParseError);
  });
});
