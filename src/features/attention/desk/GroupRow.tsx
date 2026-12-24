import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { foldActionLabel, foldTitles, type Fold } from '../folds';
import { KeyHint } from '../KeyHint';
import { useExpandedKey, useHints, useItemCommands } from '../triage';
import { useDeskEnv } from './deskEnv';
import { foldTitle } from './deskWords';
import { idOf } from './ids';
import type { Sight } from './ItemRow';
import { RowFrame, RowKey } from './RowFrame';

const LOCKED = 'Scroll through all of the commands first';

interface GroupRowProps {
  fold: Fold;
  /** How many of it still wait: one that was answered on its own stands among them until it leaves. */
  open: number;
  /** How much of its commands somebody can have read, the least of all. 'read' for what holds no commands. */
  sight: Sight;
  onToggle: () => void;
  /** Opens the rows whose commands a closed row cannot show whole. */
  onReveal: () => void;
  /** Takes all of them at once. Absent when they cannot be taken. */
  onAll?: () => void;
  children: ReactNode;
}

/**
 * Three or more things of one kind from one agent, as one row: "Forge has 6 tasks to review", with
 * Approve 6. It opens to a row for each. Commands can be allowed together only while each of them is in view.
 */
export function GroupRow({ fold, open: count, sight, onToggle, onReveal, onAll, children }: GroupRowProps) {
  const { person } = useDeskEnv();
  const open = useExpandedKey(fold.key, false);
  const hints = useHints(fold.key);
  const agent = person(fold.agentId);
  const commands = fold.kind === 'approval';
  const showsAll = onAll && (!commands || (open && sight !== 'cut'));
  // All of them stand there, but the last ones may be further down than anybody has scrolled
  const locked = commands && sight !== 'read' ? LOCKED : undefined;
  useItemCommands(fold.key, (command) => {
    if (command === 'toggle') {
      onToggle();
      return true;
    }
    if (command !== 'primary') return false;
    // The first press opens it, so that everything is in view; the second takes them all
    if (!open) onToggle();
    else if (showsAll) {
      if (!locked) onAll();
    } else if (onAll && sight === 'cut') onReveal();
    else onToggle();
    return true;
  });
  // The same as the key: open it, bring every command into view, and only then allow them all
  const button = showsAll ? { label: foldActionLabel(fold, count), press: onAll, locked }
    : !open ? { label: 'Open', press: onToggle }
      : onAll && sight === 'cut' ? { label: 'Show in full', press: onReveal } : null;
  return (
    <RowFrame
      data-testid="attention-fold"
      data-nav-key={fold.key}
      data-agent={fold.agentId}
      data-at={Math.max(...fold.items.map((item) => item.updatedAt))}
      data-jump={fold.items.map((item) => `${item.source}:${item.sourceId}`).join(' ')}
      data-stands={`${fold.key} ${open ? 'open' : 'row'} ${button?.label ?? ''}`}
      data-nav-current={hints || undefined}
      mark={<RowKey person={agent} state="operator" />}
      open={open}
      onToggle={onToggle}
      title={foldTitle(fold, agent?.name ?? fold.agentId, count)}
      line={foldTitles(fold)}
      detailId={idOf('group', fold.key)}
      controls={(
        <>
          {(open || showsAll) && <WordButton onClick={onToggle}>{open ? 'Close' : 'Open'}</WordButton>}
          <span className="desk-row-main" data-testid="attention-row-main">{button && <Button size="row" aria-disabled={button.locked ? true : undefined} title={button.locked} onClick={button.press}>{button.label}<KeyHint show={hints} k="a" /></Button>}</span>
        </>
      )}
      under={open && <div id={idOf('group', fold.key)} data-testid="attention-fold-items" className="desk-group-items">{children}</div>}
    />
  );
}
