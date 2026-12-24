import { describe, expect, it } from 'vitest';
import { dateOfNotes, groupDays, type DayFile } from './dailyNotes';
import { linesMention, notedToday } from './memoryWords';
import { parseNotes } from './notesFile';
import { findWords, lineOfMemory, searchNotes, searchWords } from './notesSearch';

const rows = (...lines: string[]) => lines.join('\n');

/** The lines a search finds, with the words it marks in brackets. */
function found(text: string, query: string): string[] {
  const file = parseNotes(text);
  return searchNotes(file, searchWords(query)).map(({ line, places }) => {
    const start = line.own?.start ?? line.start;
    let out = '';
    let at = start;
    for (const place of places) {
      out += `${text.slice(at, place.start)}[${text.slice(place.start, place.end)}]`;
      at = place.end;
    }
    return out + text.slice(at, line.end);
  });
}

describe('searchNotes', () => {
  it('finds lines by their words and marks them, in any case', () => {
    const text = rows('## Launch', '- Launch day went well', '- The relaunch is in May', '- Garden');
    expect(found(text, 'launch')).toEqual(['[Launch] day went well', 'The re[launch] is in May']);
  });

  it('wants every word, in any order, and takes a part of a word', () => {
    const text = rows('- Speed limit signs are up', '- Signs are new', '- limit it');
    expect(found(text, ' limit  SIGN ')).toEqual(['Speed [limit] [sign]s are up']);
  });

  it('looks past the marks of Markdown', () => {
    expect(found('- **Launch** week is `on` ~~time~~', 'launch week on time')).toEqual(['**[Launch]** [week] is `[on]` ~~[time]~~']);
    expect(found('- re**lau**nch', 'relaunch')).toEqual(['[re**lau**nch]']);
    expect(found('- snake_case stays, 2 * 3 too', 'snake_case')).toEqual(['[snake_case] stays, 2 * 3 too']);
    expect(found('- 2 \\* 3', '*')).toEqual(['2 \\[*] 3']);
  });

  it('finds a link by its words and not by its address', () => {
    const text = '- See [the **plan**](https://launch.example/a_(b) "Launch") now';
    expect(found(text, 'plan now')).toEqual(['See [the **[plan]**](https://launch.example/a_(b) "Launch") [now]']);
    expect(found(text, 'launch')).toEqual([]);
    expect(found('- Open <https://launch.example>', 'launch')).toEqual(['Open <https://[launch].example>']);
    expect(found('- a [note] (aside)', 'note')).toEqual(['a [[note]] (aside)']);
  });

  it('does not mind accents or how they are written', () => {
    expect(found('- Şölen İstanbul’da, ılık', 'solen istanbul ilik')).toEqual(['[Şölen] [İstanbul]’da, [ılık]']);
    expect(found('- cafe\u0301 🎈 open', 'café open')).toEqual(['[cafe\u0301] 🎈 [open]']);
  });

  it('looks into what stands under a line, and into tables and code', () => {
    const text = rows('- Main', '  - under it', '', '| a | launch |', '|---|---|', '', '```', '**launch**', '```');
    expect(found(text, 'under')).toEqual([rows('Main', '  - [under] it')]);
    expect(found(text, 'launch')).toEqual([rows('| a | [launch] |', '|---|---|'), rows('```', '**[launch]**', '```')]);
    expect(found(text, '**launch**')).toEqual([rows('```', '[**launch**]', '```')]);
  });

  it('counts no headings, comments or empty searches', () => {
    expect(found(rows('## Launch', '### Launch', '<!-- launch -->'), 'launch')).toEqual([]);
    expect(found('- launch', '  ')).toEqual([]);
  });

  it('marks two words that overlap once', () => {
    expect(found('- signals', 'sign signals')).toEqual(['[signals]']);
  });

  it('marks a piece of a rendered line the same way', () => {
    expect(findWords('Launch day, launch pad', searchWords('launch'))).toEqual([{ start: 0, end: 6 }, { start: 12, end: 18 }]);
    expect(findWords('Garden', searchWords('launch'))).toBeNull();
  });

  it('stays quick over two million characters', () => {
    const file = parseNotes(Array.from({ length: 25_000 }, (_, i) => `- Note ${i} about **the launch** and [a link](https://example.com/${i})`).join('\n'));
    searchNotes(file, ['x']);
    const started = performance.now();
    expect(searchNotes(file, searchWords('launch 24999'))).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('lineOfMemory', () => {
  it('finds the line of an entry without its marks, also one under another', () => {
    const file = parseNotes(rows('## A', '- **Bold** `code`', '  - under', '1. third'));
    expect(['Bold code', 'under', 'third', 'gone'].map((text) => lineOfMemory(file, text)?.line.text)).toEqual(['**Bold** `code`', '**Bold** `code`', 'third', undefined]);
  });
});

describe('groupDays', () => {
  const day = (file: string, content = '- one', date: string | null = dateOfNotes(file)): DayFile => ({ file, content, date });

  it('puts every file of a day together, newest day first', () => {
    const { days, other } = groupDays([day('2026-11-23-standup', '- a\n- b'), day('2026-11-23'), day('2026-11-20', '## Morning\n- a\n\nwords\n'), day('2026-11-24')]);
    expect(days.map(({ date, files, lines }) => [date, files.map(({ file }) => file), lines])).toEqual([
      ['2026-11-24', ['2026-11-24'], 1], ['2026-11-23', ['2026-11-23', '2026-11-23-standup'], 3], ['2026-11-20', ['2026-11-20'], 2],
    ]);
    expect(other).toEqual([]);
  });

  it('keeps files without a date apart', () => {
    const { days, other } = groupDays([day('retro'), day('2026-13-45'), day('2026-11-231'), day('ideas')]);
    expect(days).toEqual([]);
    expect(other.map(({ file }) => file)).toEqual(['2026-11-231', '2026-13-45', 'ideas', 'retro']);
  });

  it('passes on that a file was cut, and takes an empty one', () => {
    const { days } = groupDays([{ ...day('2026-11-23', ''), cut: true }]);
    expect(days[0]).toMatchObject({ lines: 0, files: [{ cut: true }] });
  });

  it('reads the date in front of a name', () => {
    expect(['2026-11-23', '2026-11-23-standup', '2026-02-30', 'notes-2026-11-23', ''].map(dateOfNotes)).toEqual(['2026-11-23', '2026-11-23', null, null, null]);
  });
});

describe('the headlines', () => {
  it('says what an agent noted today', () => {
    expect([2, 1, 0, 13].map((lines) => notedToday('Ada', lines))).toEqual([
      'Ada noted two things today', 'Ada noted one thing today', 'Ada noted nothing today', 'Ada noted 13 things today',
    ]);
  });

  it('counts the lines that mention a search', () => {
    expect([9, 1, 0].map((lines) => linesMention(lines, ' launch '))).toEqual(['9 lines mention launch', '1 line mentions launch', 'No line matches']);
  });
});
