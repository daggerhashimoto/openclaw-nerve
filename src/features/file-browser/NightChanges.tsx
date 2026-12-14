import { useMemo } from 'react';
import diff from 'diff-sequences';
import type { OpenFile } from './types';

interface Line {
  old?: number;
  next?: number;
  text: string;
  kind: 'remove' | 'add' | 'same';
}

// Keep the worst-case diff and the resulting DOM bounded, even for pasted/minified files.
const limit = 'This file is too large to compare here. Your edits are still in the editor.';
function compare(saved: string, draft: string): string | Line[] {
  if (saved.length + draft.length > 512 * 1024) return limit;
  if (saved.includes('\0') || draft.includes('\0')) return 'Binary files cannot be compared as text.';
  const before = saved ? saved.split('\n') : [];
  const after = draft ? draft.split('\n') : [];
  if (before.length + after.length > 3000) return limit;
  const rows: Line[] = [];
  let a = 0;
  let b = 0;
  function append(common: number, startA: number, startB: number) {
    while (a < startA) rows.push({ kind: 'remove', old: a + 1, text: before[a++] });
    while (b < startB) rows.push({ kind: 'add', next: b + 1, text: after[b++] });
    for (let i = 0; i < common; i++) {
      rows.push({ kind: 'same', old: a + 1, next: b + 1, text: before[a] });
      a++;
      b++;
    }
  }
  diff(before.length, after.length, (i, j) => before[i] === after[j], append);
  append(0, before.length, after.length);
  return rows;
}

export default function NightChanges({ file }: { file: Pick<OpenFile, 'content' | 'savedContent'> }) {
  const rows = useMemo(() => compare(file.savedContent, file.content), [file.savedContent, file.content]);
  if (typeof rows === 'string') return <p className="p-4 text-muted-foreground" role="status">{rows}</p>;
  const added = rows.filter(line => line.kind === 'add').length;
  const removed = rows.filter(line => line.kind === 'remove').length;
  const context = new Set<number>();
  rows.forEach((line, i) => {
    if (line.kind !== 'same') for (let j = i - 3; j <= i + 3; j++) context.add(j);
  });
  return (
    <section className="night-changes" aria-label="Changes since last save" tabIndex={0}>
      <header>Since last save <span>+{added} added</span><span>−{removed} removed</span></header>
      {rows.map((line, i) => context.has(i) ? (
        <div key={i} data-change={line.kind}>
          <span>{line.old}</span><span>{line.next}</span>
          <b>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</b>
          <code>{line.text || '\u00a0'}</code>
        </div>
      ) : !i || context.has(i - 1) ? <p key={i}>⋯ Unchanged lines</p> : null)}
    </section>
  );
}
