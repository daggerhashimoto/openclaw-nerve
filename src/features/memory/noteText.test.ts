import { describe, expect, it } from 'vitest';
import { asOneLine, isPlain, piecesOf } from './noteText';

describe('the text of a note', () => {
  it.each(['Planning is Monday at 09:00', '1,284 signups, 2.6x the week before', 'projects/launch', '1984. A year'])('needs no renderer for %j', (text) => {
    expect(isPlain(text)).toBe(true);
  });

  it.each(['**bold**', '`code`', '[a](b)', 'https://example.com', 'www.example.com', 'me@example.com', 'a < b', 'AT&amp;T'])('has %j rendered', (text) => {
    expect(isPlain(text)).toBe(false);
  });

  it('stays one line, whatever it starts with', () => {
    expect(asOneLine('1984. A **year**')).toBe('1984\\. A **year**');
    expect(asOneLine('- `x`')).toBe('\\- `x`');
    expect(asOneLine('# `x`')).toBe('\\# `x`');
    expect(asOneLine('> `x`')).toBe('\\> `x`');
    expect(asOneLine('**bold** first')).toBe('**bold** first');
    expect(asOneLine('*lean* first')).toBe('*lean* first');
    expect(asOneLine('`code` first')).toBe('`code` first');
  });

  it('cuts where the searched words begin and end', () => {
    const marked = (text: string, ...words: string[]) => piecesOf(text, words).map((piece) => (piece.marked ? `[${piece.text}]` : piece.text)).join('');
    expect(marked('Launch data is in projects/launch', 'launch')).toBe('[Launch] data is in projects/[launch]');
    expect(marked('sign signals', 'sign', 'signal')).toBe('[sign] [signal]s');
    expect(marked('Şölen in İstanbul', 'solen', 'ist')).toBe('[Şölen] in [İst]anbul');
    expect(marked('nothing', 'x')).toBe('nothing');
    expect(marked('')).toBe('');
  });
});
