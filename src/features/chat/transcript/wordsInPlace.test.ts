import { afterEach, expect, it } from 'vitest';
import { lightWords, rangeOfWords } from './wordsInPlace';

const page = (html: string) => {
  document.body.innerHTML = html;
  return document.body;
};
afterEach(() => { document.body.innerHTML = ''; });

it.each([
  ['in one piece', '<pre>const Q27 = 1;</pre>', 'q27', 'Q27'],
  ['across the pieces code is drawn in', '<pre><i>const</i> <b>Q27</b> <s>=</s> 1;</pre>', 'const q27 =', 'const Q27 ='],
  ['at the very end', '<p>one</p><p>two</p>', 'two', 'two'],
])('finds words %s', (_, html, words, found) => {
  expect(rangeOfWords(page(html), words)?.toString()).toBe(found);
});

it('finds nothing where they are not, and for no words', () => {
  expect(rangeOfWords(page('<p>one</p>'), 'two')).toBeNull();
  expect(rangeOfWords(page('<p>one</p>'), '  ')).toBeNull();
});

it('does no harm in a browser that cannot light a range', () => {
  const range = rangeOfWords(page('<p>one</p>'), 'one');
  expect(() => lightWords(range!)()).not.toThrow();
});
