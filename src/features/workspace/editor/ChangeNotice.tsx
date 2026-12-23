/**
 * What stands above an editor when its text was changed somewhere else in the meantime: when that
 * was, which lines, and the ways to go on. Nothing is saved over the other version before somebody
 * chose one of them.
 *
 * The side panel's editor and the file tabs both show it. It draws and asks; what the answers do is in
 * `useTextEdit.ts` and `useOpenFiles.ts`.
 */

import './editor.css';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { useMinute } from '@/hooks/useMinute';
import { cn } from '@/lib/utils';
import type { ChangeNotice as Change } from '@/lib/text/lineChanges';
import { moreWords } from '@/lib/text/lists';
import { changedAt } from './changeWords';

export interface ChangeNoticeProps {
  /** The lines that changed there. Null while the new version was not read yet. */
  change: Change | null;
  /** When it changed. Null when that is not known, and then nothing is said about it. */
  at: number | null;
  /** The agent that changed it. Only when that is known. */
  by?: string | null;
  /** What it is, as in "This file changed". */
  what?: string;
  /** The text is not there any more. */
  gone?: boolean;
  /** Nobody knows what the unsaved text was made from, so it only may have changed. */
  unsure?: boolean;
  /** Left out when both changed the same lines. */
  onKeepBoth?: () => void;
  onKeepMine?: () => void;
  onTakeNew?: () => void;
  /** What else there is to say, under the first sentence. */
  children?: ReactNode;
  className?: string;
}

export function ChangeNotice({ change, at, by, what = 'file', gone = false, unsure = false, onKeepBoth, onKeepMine, onTakeNew, children, className }: ChangeNoticeProps) {
  const now = useMinute();
  const when = at === null ? '' : ` ${changedAt(at, now)}`;
  const lines = change?.lines ?? [];
  const theirs = gone ? 'Discard my text' : by ? `Take ${by}'s version` : 'Take the new version';
  const headline = unsure
    ? `This ${what} may have changed since you wrote this.`
    : `${by ? `${by} ${gone ? 'deleted' : 'changed'} this ${what}` : `This ${what} ${gone ? 'was deleted' : 'changed'}`}${when}, after you opened it.`;
  let rest = '';
  if (gone) rest = 'Your text is only here now.';
  else if (change) {
    if (lines.length === 0) rest = 'Only its line ends are different.';
    else if (unsure) rest = 'These lines read differently there:';
    else rest = change.clash ? 'It touched a line you changed as well:' : 'It touched other lines than you did:';
  }
  return (
    <div className={cn('change-notice', className)} role="alert">
      <Lamp state="operator" />
      <div>
        <p><strong>{headline}</strong>{rest && ` ${rest}`}</p>
        {children}
        {!gone && lines.length > 0 && (
          <div className="change-lines">
            {lines.map((line) => (
              <p key={`${line.removed ? 'gone' : 'new'}-${line.number}`}>
                <span>{line.number}</span>
                {line.removed
                  ? <del>{line.parts.map((part) => part.text).join('')}<span className="sr-only">, taken out</span></del>
                  : <span>{line.parts.map((part, i) => (part.isNew ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>))}</span>}
              </p>
            ))}
            {change !== null && change.more > 0 && <p><span /><span className="change-more">and {moreWords(change.more)}</span></p>}
          </div>
        )}
        {(onKeepBoth || onKeepMine || onTakeNew) && (
          <div className="change-ways">
            {onKeepBoth && change && !change.clash && !gone && <Button size="row" variant="main" onClick={onKeepBoth}>Keep both</Button>}
            {onKeepMine && <Button size="row" onClick={onKeepMine}>Keep mine</Button>}
            {onTakeNew && <ToolButton label={theirs} word onClick={onTakeNew} />}
          </div>
        )}
      </div>
    </div>
  );
}
