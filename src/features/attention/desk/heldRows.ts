/**
 * Rows that stay where they are while somebody points at them.
 *
 * What was answered, what ended and what came in changes a list by itself. Under the pointer that would
 * put another row, with another button, where the hand already is. So while the pointer is over a column
 * its rows keep their places: a row that is gone stays as a line that says so, and a new one stands at the
 * end. Once the pointer has left, the rows that are gone leave and the list takes its own order.
 */

import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { motionMs } from '@/lib/motion';
import { createCommittedCell } from '../useStableOrder';

export interface HeldRow<T> {
  key: string;
  /** The row as it is, or as it was when it was last there. */
  row: T;
  gone: boolean;
}

/**
 * The list to draw, from what was drawn before. Held, everything keeps its place. Otherwise the list has
 * its own order and the rows that are gone stand after the row they stood after.
 */
export function holdRows<T extends { key: string }>(before: readonly HeldRow<T>[], rows: readonly T[], held: boolean): HeldRow<T>[] {
  const now = new Map(rows.map((row) => [row.key, row] as const));
  const gone = before.filter(({ key }) => !now.has(key));
  if (held) {
    const shown = new Set(before.map(({ key }) => key));
    return [
      ...before.map((entry): HeldRow<T> => {
        const row = now.get(entry.key);
        return row ? { key: entry.key, row, gone: false } : { ...entry, gone: true };
      }),
      ...rows.filter(({ key }) => !shown.has(key)).map((row) => ({ key: row.key, row, gone: false })),
    ];
  }
  const next: HeldRow<T>[] = rows.map((row) => ({ key: row.key, row, gone: false }));
  for (const entry of gone) {
    const at = before.indexOf(entry);
    const previous = before.slice(0, at).reverse().find(({ key }) => next.some((one) => one.key === key));
    const place = previous ? next.findIndex(({ key }) => key === previous.key) + 1 : 0;
    next.splice(place, 0, { ...entry, gone: true });
  }
  return next;
}

function sameRows<T>(a: readonly HeldRow<T>[], b: readonly HeldRow<T>[]): boolean {
  return a.length === b.length && a.every((entry, i) => entry.key === b[i].key && entry.row === b[i].row && entry.gone === b[i].gone);
}

/**
 * {@link holdRows} over the life of a list. `fresh` starts it over: another order was asked for (Refresh,
 * the view opened again), and nothing of the old list is carried along.
 */
export function useHeldRows<T extends { key: string }>(rows: readonly T[], held: boolean, fresh: unknown): readonly HeldRow<T>[] {
  const [cell] = useState(() => createCommittedCell<{ fresh: unknown; rows: readonly HeldRow<T>[] }>({ fresh, rows: [] }));
  const [, redraw] = useState(0);
  const last = cell.read();
  const before = last.fresh === fresh ? last.rows : last.rows.filter(({ gone }) => !gone);
  const next = last.fresh === fresh ? holdRows(before, rows, held) : holdRows([], rows, false);
  const shown = sameRows(last.rows, next) ? last.rows : next;
  useLayoutEffect(() => { cell.commit({ fresh, rows: shown }); });

  // The rows that are gone leave in the time their folding takes
  const leaving = !held && shown.some(({ gone }) => gone);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => {
      cell.commit({ fresh, rows: cell.read().rows.filter(({ gone }) => !gone) });
      redraw((n) => n + 1);
    }, motionMs('fold'));
    return () => clearTimeout(timer);
  }, [leaving, cell, fresh]);
  return shown;
}

/**
 * How high each row stands, for as long as the pointer or the focus is in the column: what stands in the
 * place of a row has to be as high, or everything below it would move. The rows say their key with
 * `data-held-key`, and a line that stands for one with `data-line`.
 */
export function useHeldHeights(list: RefObject<HTMLElement | null>, held: boolean): (key: string) => number | undefined {
  const [cell] = useState(() => createCommittedCell<ReadonlyMap<string, number>>(new Map()));
  useLayoutEffect(() => {
    if (!held) {
      cell.commit(new Map());
      return;
    }
    const before = cell.read();
    const heights = new Map<string, number>();
    for (const row of list.current?.querySelectorAll<HTMLElement>('[data-held-key]') ?? []) {
      const key = row.dataset.heldKey!;
      const height = row.hasAttribute('data-line') ? before.get(key) : undefined;
      heights.set(key, height ?? row.getBoundingClientRect().height);
    }
    cell.commit(heights);
  });
  return (key) => (held ? cell.read().get(key) : undefined);
}

export type DeskColumn = 'left' | 'right';

function columnOf(target: EventTarget | null): DeskColumn | null {
  const column = target instanceof Element ? target.closest<HTMLElement>('[data-column]')?.dataset.column : undefined;
  return column === 'left' || column === 'right' ? column : null;
}

/**
 * The column a mouse or a pen is over, and the one the focus is in. A finger is gone when it lifts, so it
 * holds nothing. The columns name themselves with `data-column`, so that going from one part of a column to
 * the next is no leaving.
 */
export function useDeskColumns() {
  const [column, setColumn] = useState<DeskColumn | null>(null);
  const [focused, setFocused] = useState<DeskColumn | null>(null);
  const onPointerOver = useCallback((event: React.PointerEvent) => {
    if (event.pointerType !== 'touch' && event.target instanceof Element) setColumn(columnOf(event.target));
  }, []);
  const onPointerLeave = useCallback(() => setColumn(null), []);
  const onFocus = useCallback((event: React.FocusEvent) => setFocused(columnOf(event.target)), []);
  const onBlur = useCallback((event: React.FocusEvent) => setFocused(columnOf(event.relatedTarget)), []);
  return { column, focused, area: { onPointerOver, onPointerLeave, onFocus, onBlur } };
}
