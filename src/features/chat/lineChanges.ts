/** The lines of an edit, one under the other: what stayed, what went, what came. */

import diff from 'diff-sequences';

export type ChangeKind = 'same' | 'added' | 'removed';

export interface ChangedLine {
  kind: ChangeKind;
  text: string;
}

export function changesBetween(before: string, after: string): ChangedLine[] {
  const old = before === '' ? [] : before.split('\n');
  const now = after === '' ? [] : after.split('\n');
  const lines: ChangedLine[] = [];
  let i = 0;
  let j = 0;
  const upTo = (a: number, b: number) => {
    while (i < a) lines.push({ kind: 'removed', text: old[i++] });
    while (j < b) lines.push({ kind: 'added', text: now[j++] });
  };
  diff(old.length, now.length, (a, b) => old[a] === now[b], (count, a, b) => {
    upTo(a, b);
    for (let n = 0; n < count; n += 1) lines.push({ kind: 'same', text: old[i + n] });
    i += count;
    j += count;
  });
  upTo(old.length, now.length);
  return lines;
}

export type DiffRow = ChangedLine | { kind: 'skipped'; lines: ChangedLine[] };

/** Leaves out what stayed the same, but for some lines around each change. */
export function foldUnchanged(lines: readonly ChangedLine[], around = 3): DiffRow[] {
  const near = new Array<boolean>(lines.length).fill(false);
  lines.forEach(({ kind }, at) => {
    if (kind === 'same') return;
    for (let i = Math.max(0, at - around); i <= Math.min(lines.length - 1, at + around); i += 1) near[i] = true;
  });
  const rows: DiffRow[] = [];
  for (let at = 0; at < lines.length;) {
    let end = at;
    while (end < lines.length && !near[end]) end += 1;
    // A gap of one or two lines says as much as the line that would stand for it.
    if (end - at > 2) rows.push({ kind: 'skipped', lines: lines.slice(at, end) });
    else rows.push(...lines.slice(at, end));
    at = end;
    while (at < lines.length && near[at]) rows.push(lines[at++]);
  }
  return rows;
}
