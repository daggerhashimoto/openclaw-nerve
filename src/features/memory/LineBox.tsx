/**
 * A line as its own editor: a box around the words where they stand, with Save, Cancel and Forget. What is
 * typed lives in `memoryDrafts.ts`, so typing draws only this box and nothing is lost when it goes.
 */

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { useChanges } from '@/features/workspace/panel';
import { isComposing } from '@/lib/isComposing';
import { GrowingText } from './GrowingText';
import { openLines, useOpenText, type OpenPlace } from './memoryDrafts';
import { oneLine } from './notesEdit';

interface LineBoxProps {
  agentId: string;
  /** What it held when it was opened. Empty for a new line. */
  was: string;
  /** Its name for screen readers: "A line under Team". */
  label: string;
  /** What stands there while it is empty. */
  hint: string;
  /** What went wrong with the last save, in full sentences. */
  trouble: ReactNode;
  saving: boolean;
  /** Where it stands. Another place is a box that opens again. */
  place: OpenPlace | null;
  takesFocus: () => boolean;
  onSave: (event: { detail: number }) => void;
  onCancel: () => void;
  /** There is a line to forget. */
  onForget?: (event: { detail: number }) => void;
  /** What is indented under the line, and goes with it. */
  children?: ReactNode;
}

export function LineBox({ agentId, was, label, hint, trouble, saving, place, takesFocus, onSave, onCancel, onForget, children }: LineBoxProps) {
  const changes = useChanges();
  const text = useOpenText(agentId);
  const field = useRef<HTMLTextAreaElement>(null);
  const save = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = field.current;
    if (!element || !takesFocus()) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
    element.closest('li')?.scrollIntoView?.({ block: 'nearest' });
  }, [place, takesFocus]);

  const type = (typed: string) => {
    const open = openLines.of(agentId);
    if (open) openLines.set(agentId, { ...open, text: typed });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (isComposing(event)) return;
    if (event.key === 'Escape') {
      // Used up here, so it does not also stop a reply
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && !event.shiftKey && event.target === field.current) {
      event.preventDefault();
      // As a press on the button, so it also says what the button says when nothing can be saved
      if (!event.repeat) save.current?.click();
    }
  };

  return (
    <li className="memory-line" data-open="" data-owns-escape="" onKeyDown={onKeyDown}>
      <div className="memory-box" data-changed={oneLine(text) !== oneLine(was) ? '' : undefined}>
        <GrowingText ref={field} aria-label={label} placeholder={hint} value={text} onChange={(event) => type(event.target.value)} />
        {trouble && <p className="memory-trouble type-small text-red-text" role="alert">{trouble}</p>}
        <div className="memory-box-bar">
          <Button ref={save} variant="main" size="row" keycap="↵" busy={saving} {...changes} onClick={onSave}>Save</Button>
          <ToolButton label="Cancel" word onClick={onCancel} />
          {onForget && <ToolButton icon={Trash2} label="Forget" word className="memory-forget" {...changes} onClick={onForget} />}
        </div>
      </div>
      {children}
    </li>
  );
}
