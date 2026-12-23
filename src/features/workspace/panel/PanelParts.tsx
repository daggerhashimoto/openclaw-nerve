import { useCallback, useContext, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { ChevronLeft, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';
import { ShownContext, usePanel } from './panelContext';
import type { PanelLoad } from './panelLoad';

/** The row of 56 under the tabs: agent keys, search, and one action at the right. */
export function PanelBar({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('panel-bar', className)} {...props} />;
}

interface PanelSearchProps extends Omit<ComponentProps<typeof Input>, 'onChange' | 'value' | 'icon' | 'type' | 'size'> {
  /** What it searches: its name and its hint, as in "Search crons". */
  label: string;
  value: string;
  onChange: (value: string) => void;
}

/** The search of a bar. It takes the room that is left, and Escape empties it. */
export function PanelSearch({ label, value, onChange, className, onKeyDown, ...props }: PanelSearchProps) {
  return (
    <Input
      type="search"
      icon={Search}
      aria-label={label}
      placeholder={label}
      value={value}
      className={cn('panel-search', className)}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key !== 'Escape' || !value || event.defaultPrevented) return;
        // Used up here, so it does not also stop a reply
        event.preventDefault();
        event.stopPropagation();
        onChange('');
      }}
      {...props}
    />
  );
}

/** Leads from a page back to its list: "All crons". Not shown where the list stands beside the page. */
export function PanelBack({ children, onClick }: { children: string; onClick: () => void }) {
  return <ToolButton icon={ChevronLeft} label={children} word className="panel-back" data-panel-back="" onClick={onClick} />;
}

/** What stands at the right end of a page's bar. */
export function PanelBarEnd({ children }: { children: ReactNode }) {
  return <div className="panel-bar-end">{children}</div>;
}

/**
 * The part of a list or a page that scrolls. It comes back to the same place after another tab or
 * a page was in front of it. Give a page's own its id as `key`, so another page starts at its top.
 */
export function PanelScroll({ className, onScroll, ref, ...props }: ComponentProps<'div'>) {
  const shown = useContext(ShownContext);
  const element = useRef<HTMLDivElement | null>(null);
  const place = useRef(0);
  useLayoutEffect(() => {
    if (shown && element.current && place.current > 0) element.current.scrollTop = place.current;
  }, [shown]);
  const attach = useCallback((next: HTMLDivElement | null) => {
    element.current = next;
    if (typeof ref === 'function') return ref(next);
    if (ref) ref.current = next;
  }, [ref]);
  return (
    <div
      ref={attach}
      className={cn('panel-scroll', className)}
      onScroll={(event) => {
        // Hidden, it has no height, and what it reports then is not a place
        if (event.target === event.currentTarget && event.currentTarget.clientHeight > 0) place.current = event.currentTarget.scrollTop;
        onScroll?.(event);
      }}
      {...props}
    />
  );
}

/** A light that runs along unlit cells, where the line under the headline will be. */
function LoadingCells() {
  return <div className="loading-cells" aria-hidden="true"><i className="loading-light" /></div>;
}

interface PanelLeadProps {
  /** From usePanelLoad. While the tab has a state to report, that takes the headline's place. */
  load?: PanelLoad;
  /** The one thing worth knowing, as a short sentence without a full stop. */
  title?: ReactNode;
  /** One line under it. */
  note?: ReactNode;
  /** A button at the right. */
  action?: ReactNode;
  className?: string;
}

/**
 * The headline of a tab. It is the one place that says what is going on: what the tab has to tell,
 * or that it loads, did not load, is not connected, or is not offered.
 */
export function PanelLead({ load, title, note, action, className }: PanelLeadProps) {
  const { lost } = usePanel();
  const state = load?.state ?? 'ready';
  if (state === 'ready') {
    const stale = load?.staleReason;
    if (!title && !stale) return null;
    return (
      <header className={cn('panel-lead', className)}>
        <div>
          {title && <h2 className="type-title leading-[1.5947rem] text-balance">{title}</h2>}
          {note && <p className="type-small leading-[1.3rem]">{note}</p>}
          {stale && (
            <p className="type-small leading-[1.3rem]" role="status">
              Could not refresh. {stale}{' '}
              {load?.retry && <WordButton onClick={load.retry}>Retry</WordButton>}
            </p>
          )}
        </div>
        {action}
      </header>
    );
  }
  const alarming = state === 'failed' || state === 'cut';
  return (
    <header className={cn('panel-lead', className)} role={alarming ? 'alert' : 'status'} data-state={state}>
      <div>
        <h2 className="type-title leading-[1.5947rem]">
          {alarming && <Lamp state="error" className="mr-[0.7333rem] align-[0.0667rem]" />}
          {load?.title}
        </h2>
        {load?.note && <p className="type-small leading-[1.3rem]">{load.note}</p>}
        {state === 'loading' && <LoadingCells />}
      </div>
      {state === 'failed' && load?.retry && <Button variant="main" size="row" onClick={load.retry}>Try again</Button>}
      {state === 'cut' && <Button size="row" onClick={lost.tryNow}>Try now</Button>}
    </header>
  );
}

interface PanelPartProps extends Omit<ComponentProps<'section'>, 'title'> {
  /** Its name, in the margin. Without one, give the section an `aria-label`. */
  name?: ReactNode;
  /** What stands under the name in the margin: a date, words that act. */
  margin?: ReactNode;
}

/** A part of a page: a rule, its name in a margin of 120, and the content beside it. */
export function PanelPart({ name, margin, className, children, ...props }: PanelPartProps) {
  return (
    <section className={cn('panel-part', className)} {...props}>
      <div className="panel-margin">
        {name && <h3 className="type-card panel-part-name leading-[var(--part-name-line,1.8667rem)]">{name}</h3>}
        {margin}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

interface PanelTitleProps {
  /** An AgentKey of 36, with `decorative` when the sentence names the agent. */
  agentKey?: ReactNode;
  title: ReactNode;
  /** One sentence on where it stands. */
  children?: ReactNode;
  /** Or one line on what it is, in small type. */
  note?: ReactNode;
  /** The one thing to do here, or a clock with Stop. */
  action?: ReactNode;
}

/** The head of an opened page. */
export function PanelTitle({ agentKey, title, children, note, action }: PanelTitleProps) {
  return (
    <header className="panel-title">
      {agentKey}
      <div className="min-w-0 flex-1">
        <h2 className="type-heading text-balance [overflow-wrap:anywhere]">{title}</h2>
        {children && <p className="type-text mt-[0.2667rem] text-pretty">{children}</p>}
        {note && <p className="type-small mt-[0.2rem] leading-[1.3rem] text-pretty">{note}</p>}
      </div>
      {action}
    </header>
  );
}
