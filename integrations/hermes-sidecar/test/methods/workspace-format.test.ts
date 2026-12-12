/**
 * Hermes' memory entries shown to Nerve as markdown, and read back (src/workspace/memoryFormat.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  charCount, ENTRY_DELIMITER, mergeEntries, parseEntries, parseMemoryMarkdown, pyStrip, renderEntry, renderMemoryFile,
  serializeEntries,
} from '../../src/workspace/memoryFormat.js';

describe('Hermes\' entry list', () => {
  it('splits on the whole delimiter, strips, drops empty entries and duplicates (first wins)', () => {
    // tools/memory_tool_store.py:375, :704-706
    const raw = '  first entry \n§\n\n§\nsecond\nwith two lines\n§\nfirst entry\n§\na lone § stays';
    expect(parseEntries(raw)).toEqual(['first entry', 'second\nwith two lines', 'a lone § stays']);
    expect(serializeEntries(['a', 'b'])).toBe(`a${ENTRY_DELIMITER}b`);
  });

  it('strips what Python strips', () => {
    expect(pyStrip('\u0085\u001c x 　\t')).toBe('x');
    // A zero-width no-break space is not whitespace to Python (a BOM is removed on read instead)
    expect(pyStrip('﻿x')).toBe('﻿x');
  });

  it('counts the limit in code points of the joined file, as Python\'s len does', () => {
    expect(charCount(['ab', 'c'])).toBe(2 + 3 + 1);
    expect(charCount(['😀'])).toBe(1);
  });
});

describe('the markdown Nerve is shown', () => {
  it('puts MEMORY.md under one General section, one line per entry', () => {
    expect(renderMemoryFile('MEMORY.md', ['User likes tea', 'Two\nlines'])).toBe('## General\n- User likes tea\n- Two ↵ lines\n');
    expect(renderMemoryFile('USER.md', ['Name: Ada'])).toBe('- Name: Ada\n');
    expect(renderMemoryFile('MEMORY.md', [])).toBe('');
  });

  it('maps every line Nerve did not change back to its entry, character for character', () => {
    const entries = [
      'plain',
      'Two\nlines\n\nand a gap',
      'windows\r\nline end',
      '- starts like a bullet',
      '## starts like a heading',
      '**bold** and `code`',
      'trailing spaces inside   \nnext',
      'contains ↵ already',
      '1. numbered',
    ];
    const shown = renderMemoryFile('MEMORY.md', entries);
    expect(parseMemoryMarkdown(shown, entries)).toEqual(entries);
  });

  it('reads lines Nerve added: list lines, plain lines, continuations; headings dropped', () => {
    const text = [
      '# MEMORY.md',
      '',
      '## General',
      '- kept',
      '',
      '## Preferences',
      '- likes green tea',
      '  and oolong',
      '* star bullet',
      '2) numbered',
      'a plain line',
      '- new ↵ two lines',
      '-',
      '',
    ].join('\n');
    expect(parseMemoryMarkdown(text, ['kept'])).toEqual([
      'kept',
      'likes green tea\nand oolong',
      'star bullet',
      'numbered',
      'a plain line',
      'new\ntwo lines',
      '-',
    ]);
  });

  it('takes Nerve\'s line operations as entry operations', () => {
    const entries = ['one', 'two\nlines', 'three'];
    const shown = renderMemoryFile('MEMORY.md', entries);
    // Delete a memory: Nerve drops its line (server/routes/memories.ts deleteItemFromLines)
    const deleted = shown.split('\n').filter((line) => line !== '- two ↵ lines').join('\n');
    expect(parseMemoryMarkdown(deleted, entries)).toEqual(['one', 'three']);
    // Add a memory under General: a line after the section's last one
    const added = shown.replace('- three\n', '- three\n- four\n');
    expect(parseMemoryMarkdown(added, entries)).toEqual(['one', 'two\nlines', 'three', 'four']);
    // Add under a new section: appended with its heading
    expect(parseMemoryMarkdown(`${shown.trimEnd()}\n\n## Later\n- five\n`, entries)).toEqual([...entries, 'five']);
    // Delete the section: nothing left
    expect(parseMemoryMarkdown('', entries)).toEqual([]);
  });
});

describe('mergeEntries', () => {
  it('without a base, takes what was sent', () => {
    expect(mergeEntries(null, ['a', 'b'], ['b', 'c', 'c'])).toEqual(['b', 'c']);
  });

  it('keeps an entry Hermes added after the writer read', () => {
    expect(mergeEntries(['a'], ['a', 'hermes'], ['a', 'nerve'])).toEqual(['a', 'nerve', 'hermes']);
  });

  it('does not bring back an entry Hermes removed after the writer read', () => {
    expect(mergeEntries(['a', 'b'], ['a'], ['a', 'b', 'nerve'])).toEqual(['a', 'nerve']);
  });

  it('applies the writer\'s own removals and edits', () => {
    expect(mergeEntries(['a', 'b', 'c'], ['a', 'b', 'c'], ['a', 'c2'])).toEqual(['a', 'c2']);
  });

  it('keeps both texts when the writer and Hermes changed the same entry', () => {
    expect(mergeEntries(['a'], ['a (hermes)'], ['a (nerve)'])).toEqual(['a (nerve)', 'a (hermes)']);
  });

  it('shows an entry exactly as rendered', () => {
    expect(renderEntry('x\ny')).toBe('x ↵ y');
  });
});
