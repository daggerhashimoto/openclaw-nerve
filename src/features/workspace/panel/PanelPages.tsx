import { useContext, useEffect, useRef, type ReactNode } from 'react';
import { useBackHandler } from '@/hooks/useBackHandler';
import { ShownContext, usePanel, type PanelPage } from './panelContext';

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])';

/** The way back, or where that is not shown the first thing that takes the focus. */
function focusFirst(view: HTMLElement): void {
  view.querySelector<HTMLElement>('[data-panel-back]')?.focus();
  if (!view.contains(document.activeElement)) view.querySelector<HTMLElement>(`:is(${FOCUSABLE}):not([data-panel-back])`)?.focus();
}

interface PanelPagesProps {
  page: PanelPage;
  /** The bar and the PanelScroll of the list. It stays mounted behind a page. */
  list: ReactNode;
  /** Draws a page: its bar and its PanelScroll. */
  children: (id: string) => ReactNode;
}

/**
 * A list and the page opened from it. Narrow, the page takes the list's place and slides in; from
 * 940 up they stand side by side. Mark each row of the list with `data-row={id}`: going back puts
 * the focus on the row that was opened.
 */
export function PanelPages({ page, list, children }: PanelPagesProps) {
  const { wide, active, compact } = usePanel();
  const shown = useContext(ShownContext);
  const root = useRef<HTMLDivElement>(null);
  const over = page.id !== null && !wide;
  const wasOver = useRef(over);

  // One page gave way to another, such as a form to the page it belongs to, and took the focus along
  const wasShown = useRef(page.id);
  useEffect(() => {
    const before = wasShown.current;
    wasShown.current = page.id;
    if (before === null || page.id === null || before === page.id || !active || document.activeElement !== document.body) return;
    const view = root.current?.querySelector<HTMLElement>('.panel-view');
    if (view) focusFirst(view);
  }, [page.id, active]);

  useEffect(() => {
    if (wasOver.current === over) return;
    wasOver.current = over;
    // Another tab in front, or a change of width: nobody pressed anything here
    if (!active || !root.current || wide) return;
    if (over) {
      if (!page.last.current.byKeyboard) return;
      const view = root.current.querySelector<HTMLElement>('.panel-view');
      if (view) focusFirst(view);
      return;
    }
    const id = page.last.current.id;
    const rows = Array.from(root.current.querySelectorAll<HTMLElement>('[data-row]'));
    // What was opened may be gone, deleted on its page
    const row = rows.find((el) => el.dataset.row === id) ?? rows[0];
    const target = row?.matches(FOCUSABLE) ? row : row?.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus({ preventScroll: true });
  }, [over, active, wide, page.last]);

  useBackHandler(compact && active && over, page.close);

  return (
    <div className="panel-pages" ref={root} data-wide={wide && page.shown !== null ? '' : undefined}>
      <div className="panel-list" hidden={over}>
        <ShownContext.Provider value={shown && !over}>{list}</ShownContext.Provider>
      </div>
      {page.shown !== null && (
        <div className="panel-view" key={page.shown}>
          {children(page.shown)}
        </div>
      )}
    </div>
  );
}
