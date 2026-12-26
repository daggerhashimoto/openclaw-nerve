import type { ComponentProps, ReactNode } from 'react';
import { AgentKey } from '@/components/ui/AgentKey';
import type { PaneState } from '@/lib/paneState';
import { cn } from '@/lib/utils';
import type { DeskPerson } from './deskEnv';
import type { Said } from './deskWords';

interface RowKeyProps {
  person: DeskPerson | undefined;
  /** Who it is, when the agent is not known: "Plugin". */
  name?: string;
  state: PaneState;
}

export function RowKey({ person, name = 'Agent', state }: RowKeyProps) {
  return <AgentKey name={person?.name ?? name} letters={person?.letters} agentId={person?.id} state={state} />;
}

interface RowFrameProps extends Omit<ComponentProps<'div'>, 'title'> {
  mark: ReactNode;
  /** The head opens and closes the row. */
  open: boolean;
  onToggle: () => void;
  title: ReactNode;
  line?: ReactNode;
  mono?: boolean;
  /** The words and the button at the right end. */
  controls: ReactNode;
  /** What an open row shows. */
  detail?: ReactNode;
  /** What stands under the row whether it is open or not: an answer, an error. */
  under?: ReactNode;
  detailId: string;
  lineRef?: React.Ref<HTMLSpanElement>;
  /** Draws the head inside a part that can be swiped. */
  wrapHead?: (head: ReactNode) => ReactNode;
}

/** A row of 69: key, two lines, a word and one button. A press beside the buttons opens it in place. */
export function RowFrame({
  mark, open, onToggle, title, line, mono, controls, detail, under, detailId, lineRef, wrapHead = (head) => head, className, ...props
}: RowFrameProps) {
  return (
    <div className={cn('desk-item', className)} data-open={open || undefined} {...props}>
      {wrapHead(
        <div className="desk-row">
          <button type="button" data-testid="attention-row" data-nav-head="" aria-expanded={open} aria-controls={open ? detailId : undefined} className="desk-row-head" onClick={onToggle}>
            {mark}
            <span className="desk-row-words">
              <span className="desk-row-title" data-testid="attention-row-title">{title}</span>
              {line && <span ref={lineRef} data-testid="attention-row-text" className={mono ? 'desk-row-line type-mono' : 'desk-row-line type-small'}>{line}</span>}
            </span>
          </button>
          <span className="desk-row-controls">{controls}</span>
        </div>,
      )}
      {open && detail && <div id={detailId} data-testid="attention-row-detail" className="desk-row-detail">{detail}</div>}
      {under}
    </div>
  );
}

interface LineRowProps extends Omit<ComponentProps<'div'>, 'children'> {
  mark: ReactNode;
  said: Said;
  /** Undo, while there is something to take back. */
  action?: ReactNode;
  /** More of it, such as the items of a group. */
  below?: ReactNode;
}

/** The line that stands in the place of a row, as high as the row: what happened, and Undo. */
export function LineRow({ mark, said, action, below, className, ...props }: LineRowProps) {
  return (
    <div className={cn('desk-item desk-said', className)} {...props}>
      <div className="desk-row">
        {mark}
        <p className="desk-said-words"><span className="text-heading">{said.strong}</span>{said.rest && ` ${said.rest}`}</p>
        {action}
      </div>
      {below}
    </div>
  );
}
