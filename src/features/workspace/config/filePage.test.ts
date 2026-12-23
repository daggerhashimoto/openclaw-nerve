import { describe, expect, it } from 'vitest';
import { readFilePage, readPathLinks } from './filePage';

const RULES = `# Working rules

Read the notes of **today** before you start.
Then the board.

- One more thing.

## Before a pull request

- The tests pass.

### Exceptions

None.

## \`npm\` and [the docs](https://example.com)

\`\`\`sh
## not a heading
\`\`\`
`;

describe('readFilePage', () => {
  it('takes the title, the first paragraph and the parts apart, and knows where each begins', () => {
    const { title, frontMatter, parts } = readFilePage(RULES);
    expect(title).toBe('Working rules');
    expect(frontMatter).toBe('');
    expect(parts.map((part) => part.title)).toEqual([null, 'Before a pull request', 'npm and the docs']);
    expect(parts[0]).toMatchObject({ lead: 'Read the notes of **today** before you start.\nThen the board.', body: '- One more thing.' });
    expect(parts[1].body).toBe('- The tests pass.\n\n### Exceptions\n\nNone.');
    expect(parts[2].body).toBe('```sh\n## not a heading\n```');
    expect(parts.map((part) => RULES.slice(part.start).split('\n')[0])).toEqual([
      'Read the notes of **today** before you start.', '## Before a pull request', '## `npm` and [the docs](https://example.com)',
    ]);
  });

  it('has no lead when the file starts with a list', () => {
    expect(readFilePage('# Identity\n\n- **Name:** Mira\n').parts).toEqual([
      { title: null, start: 12, lead: '', body: '- **Name:** Mira' },
    ]);
  });

  it('keeps the settings at the top apart, and leaves out nothing', () => {
    const page = readFilePage('---\nsummary: Rules\n---\n\nFirst.\n');
    expect(page).toMatchObject({ title: null, frontMatter: '---\nsummary: Rules\n---', parts: [{ lead: 'First.' }] });
  });

  it('has no title when several headings could be it, and shows them where they stand', () => {
    const { title, parts } = readFilePage('# One\n\nFirst.\n\n# Two\n\nSecond.\n');
    expect(title).toBeNull();
    expect(parts[0].body).toBe('# One\n\nFirst.\n\n# Two\n\nSecond.');
  });

  it('is empty for an empty file, and reads Windows line ends', () => {
    expect(readFilePage('').parts).toEqual([]);
    const windows = RULES.replace(/\n/g, '\r\n');
    const { parts } = readFilePage(windows);
    expect(parts.map((part) => part.title)).toEqual([null, 'Before a pull request', 'npm and the docs']);
    expect(windows.slice(parts[1].start)).toMatch(/^## Before/);
  });
});

describe('readPathLinks', () => {
  const LINKS = '{\n  "prefixes": [\n    "/workspace/"\n  ],\n  "aliases": {\n    "notes/": "/workspace/notes/"\n  }\n}\n';

  it('finds the two parts and where they stand', () => {
    const page = readPathLinks(LINKS)!;
    expect(page.prefixes.paths).toEqual(['/workspace/']);
    expect(page.aliases.pairs).toEqual([['notes/', '/workspace/notes/']]);
    expect(LINKS.slice(page.prefixes.start)).toMatch(/^ {2}"prefixes"/);
    expect(LINKS.slice(page.aliases.start)).toMatch(/^ {2}"aliases"/);
  });

  it('has empty parts for what the file does not say', () => {
    expect(readPathLinks('{}')).toEqual({ prefixes: { paths: [], start: 0 }, aliases: { pairs: [], start: 0 } });
  });

  it.each([['{ "prefixes": ['], ['[]'], ['"text"'], ['{"prefixes": "/a/"}'], ['{"aliases": []}']])('cannot read %s', (text) => {
    expect(readPathLinks(text)).toBeNull();
  });
});
