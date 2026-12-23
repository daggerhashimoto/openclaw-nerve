import { describe, expect, it } from 'vitest';
import { parsePatch } from './patch';

const told = (text: string) => parsePatch(text)?.map(({ path, rows }) => [path, rows.map(({ kind, text: words }) => `${{ same: ' ', added: '+', removed: '-', place: '@' }[kind]}${words}`)]);

describe('parsePatch', () => {
  it('reads the few lines an agent writes, without places in the file', () => {
    expect(told('--- a/src/api/retry.test.ts\n+++ b/src/api/retry.test.ts\n-  old();\n+  now();\n+\n+  more();\n')).toEqual([
      ['src/api/retry.test.ts', ['-  old();', '+  now();', '+', '+  more();']],
    ]);
    expect(told('-one\n+two')).toEqual([['', ['-one', '+two']]]);
  });

  it('reads what git writes, with several files', () => {
    expect(told([
      'diff --git a/a.ts b/a.ts', 'index 12ab..34cd 100644', '--- a/a.ts', '+++ b/a.ts',
      '@@ -1,2 +1,2 @@', ' same', '-old', '+new', '@@ -10,3 +10,3 @@ function here() {', ' x', '-y', '+z', '\\ No newline at end of file',
      'diff --git a/b.ts b/b.ts', 'new file mode 100644', '--- /dev/null', '+++ b/b.ts', '@@ -0,0 +1 @@', '+all new',
      'diff --git a/c.ts b/c.ts', 'deleted file mode 100644', '--- a/c.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone',
    ].join('\n'))).toEqual([
      ['a.ts', [' same', '-old', '+new', '@Line 10, function here() {', ' x', '-y', '+z']],
      ['b.ts', ['+all new']],
      ['c.ts', ['-gone']],
    ]);
  });

  it('is not misled by wrong counts, by comments that look like a heading, or by dashes', () => {
    expect(told('--- a/a.sql\n+++ b/a.sql\n@@ -1,40 +1,40 @@\n--- the old comment\n+-- the new comment\n--- a/b.sql\n+++ b/b.sql\n-x')).toEqual([
      ['a.sql', ['--- the old comment', '+-- the new comment']],
      ['b.sql', ['-x']],
    ]);
  });

  it('gives each file its own part of the text, to copy', () => {
    const text = '--- a/a\n+++ b/a\n+1\n--- a/b\n+++ b/b\n-2';
    expect(parsePatch(text)?.map(({ source }) => source)).toEqual(['--- a/a\n+++ b/a\n+1', '--- a/b\n+++ b/b\n-2']);
  });

  it('is no diff when nothing was added or removed', () => {
    expect(parsePatch('just words')).toBeNull();
    expect(parsePatch('')).toBeNull();
    expect(parsePatch('diff --git a/a b/b\nrename from a\nrename to b')).toBeNull();
  });
});
