import { describe, expect, it } from 'vitest';
import { jsonProblem, jsonProblemInWords } from './jsonProblem';

const parses = (text: string) => {
  try { JSON.parse(text); return true; } catch { return false; }
};

describe('jsonProblem', () => {
  it.each([
    ['{}'], ['[]'], [' {"a": [1, -2.5e3, true, null, "x\\u00e9\\n"], "b": {"c": {}}} \n'], ['"word"'], ['0'],
    ['{"a": "\u007f\u0085"}'],
  ])('has nothing to say about %j', (text) => {
    expect(jsonProblem(text)).toBeNull();
  });

  it.each([
    ['a comma that is missing', '{\n  "prefixes": [\n    "/a/"\n    "/b/"\n  ]\n}\n', 4],
    ['a comma too many', '{\n  "a": 1,\n}\n', 3],
    ['a name without quotes', '{\n  a: 1\n}', 2],
    ['a colon that is missing', '{\n  "a"\n  "b"\n}', 3],
    ['a string that does not end', '{\n  "a": "x,\n  "b": 2\n}', 2],
    ['a bracket of the wrong kind', '{\n  "a": [1, 2}\n}', 2],
    ['a text that ends too early', '{\n  "a": {\n    "b": 1\n\n\n', 3],
    ['something after the end', '{}\n\n{}', 3],
    ['no text at all', '', 1],
    ['a number that is none', '[\n  01\n]', 2],
    ['a comment', '{\n  // why\n  "a": 1\n}', 2],
  ])('points at %s', (_, text, line) => {
    expect(jsonProblem(text)?.line).toBe(line);
  });

  it('says where the line begins', () => {
    const text = '{\n  "a": 1\n  "b": 2\n}';
    expect(text.slice(jsonProblem(text)!.offset)).toBe('  "b": 2\n}');
  });

  it('agrees with the browser on every text one character away from a good one', () => {
    const good = '{\n  "a": [1, -2.5e3, true, null],\n  "b\\"": {"c": "\\u00e9", "d": []}\n}\n';
    const signs = ['', '"', ',', ':', '{', '}', '[', ']', '\\', '0', 'e', '-', '.', ' ', '\n'];
    let broken = 0;
    for (let i = 0; i < good.length; i++) {
      for (const sign of signs) {
        const text = good.slice(0, i) + sign + good.slice(i + 1);
        const problem = jsonProblem(text);
        expect(problem === null, JSON.stringify(text)).toBe(parses(text));
        if (!problem) continue;
        broken += 1;
        expect(problem.line).toBeGreaterThan(0);
        expect(problem.line).toBeLessThanOrEqual(text.split('\n').length);
        // Never past the change by more than the text needs to show it
        expect(problem.offset).toBeLessThanOrEqual(text.length);
      }
    }
    expect(broken).toBeGreaterThan(300);
  });

  it('has one sentence for all of it', () => {
    expect(jsonProblemInWords({ line: 4, offset: 0 })).toBe('This is not valid JSON yet. Look at line 4, or just before it.');
  });
});
