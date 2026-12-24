import { useCallback, useRef, useState } from 'react';
import { commandInSight } from '../approvalCommand';
import type { NeedsProps } from './boardProps';
import { LeadQuestion, QuestionRow } from './DeskQuestion';
import { FlagRow } from './FlagRow';
import { GroupRow } from './GroupRow';
import { useHeldHeights, type HeldRow } from './heldRows';
import { ItemRow, type Sight } from './ItemRow';
import { LeadItem } from './LeadItem';
import { PluginRow } from './PluginRow';
import { lastWords, type DeskRow } from './rows';
import { FailedRow, GoneRow, SaidRow } from './SaidRow';
import { saidOf, type Said } from './deskWords';
import { useDeskEnv } from './deskEnv';
import type { PendingAction } from '../deferredActions';
import type { AttentionItem } from '../types';

interface NeedsListProps extends NeedsProps {
  shown: readonly HeldRow<DeskRow>[];
  /** The pointer is over the column. */
  held: boolean;
  /** The pointer or the focus is in the column: what stands there keeps its height. */
  still: boolean;
}

/** What needs the operator: the first thing large, the others as rows. */
export function NeedsList(props: NeedsListProps) {
  const {
    now, shown, held, still, lead, viewOf, laterFor, swipeFor, summaryFor, toggle, toggleKey, revealKeys, isOpen, pendingOf, answered,
    approveAll, answerQuestion, skipQuestion, questionsHeld, errorOf, clearError, handled, jumpOf,
  } = props;
  const { person, compact } = useDeskEnv();
  // How much of each command in a group can have been read, as their rows measured it
  const [sight, setSight] = useState<ReadonlyMap<string, Sight>>(() => new Map());
  const onSight = useCallback((key: string, now: Sight) => {
    setSight((before) => (before.get(key) === now ? before : new Map(before).set(key, now)));
  }, []);
  const sightOf = (item: AttentionItem): Sight => (item.kind !== 'approval' ? 'read' : sight.get(item.key) ?? (commandInSight(item) ? 'whole' : 'cut'));

  const itemRow = (item: AttentionItem, inGroup = false) => {
    const { summary, summaryAwaited } = summaryFor(item);
    const isAnswered = answered.has(item.key);
    const open = isOpen(item.key);
    return (
      <ItemRow
        key={item.key}
        item={item}
        view={viewOf(item)}
        now={now}
        onToggle={toggle}
        later={isAnswered ? undefined : laterFor(item)}
        swipe={isAnswered ? undefined : swipeFor(item)}
        summary={open ? summary : undefined}
        summaryAwaited={open && summaryAwaited}
        answered={isAnswered}
        onSight={inGroup ? onSight : undefined}
      />
    );
  };

  /** What came of an action whose line is still there: the words of the press, unless something else happened. */
  const outcomeOf = (entry: PendingAction): Said | undefined => {
    const receipt = handled.find(({ id, outcome }) => id === entry.id && outcome === 'done');
    if (!receipt) return entry.batch ? { strong: 'None of these went through.' } : undefined;
    return receipt.text && receipt.text !== entry.receipt ? { strong: `${receipt.text}.` } : saidOf(entry, person(entry.item.ownerId)?.name, entry.createdAt);
  };

  const draw = ({ key, row, gone }: HeldRow<DeskRow>) => {
    if (gone) {
      const { title, agentId } = lastWords(row);
      return (
        <GoneRow
          key={key}
          title={title}
          agentId={agentId}
          leaving={!held}
          said={row.type === 'said' ? outcomeOf(row.entry) : undefined}
        />
      );
    }
    switch (row.type) {
      case 'said': return <div key={key} data-nav-key={key}><SaidRow entry={row.entry} /></div>;
      case 'failed': return <div key={key} data-nav-key={key}><FailedRow failure={row.failure} onSeen={() => clearError(key)} /></div>;
      case 'plugin': return <PluginRow key={key} row={row.plugin} reload={row.reload} />;
      case 'flag': return <FlagRow key={key} flag={row.flag} />;
      case 'question': {
        const question = {
          prompt: row.prompt, agentId: row.item.ownerId, held: questionsHeld, onAnswer: answerQuestion, onSkip: skipQuestion,
          error: errorOf(key), jump: jumpOf(row.prompt),
        };
        return key === lead ? <LeadQuestion key={key} {...question} /> : <QuestionRow key={key} {...question} onToggle={toggleKey} />;
      }
      case 'item':
        return key === lead
          ? <LeadItem key={key} item={row.item} view={viewOf(row.item)} now={now} later={laterFor(row.item)} folded={compact && shown.length > 1} {...summaryFor(row.item)} />
          : itemRow(row.item);
      case 'group': {
        const { fold } = row;
        const sights = fold.items.filter((item) => !pendingOf(item.key)).map(sightOf);
        return (
          <GroupRow
            key={key}
            fold={fold}
            open={fold.items.filter(({ key: one }) => !pendingOf(one)).length}
            sight={sights.includes('cut') ? 'cut' : sights.includes('whole') ? 'whole' : 'read'}
            onToggle={() => toggleKey(key)}
            onReveal={() => revealKeys(fold.items.filter((item) => sightOf(item) === 'cut').map((item) => item.key))}
            onAll={approveAll(fold)}
          >
            {fold.items.map((item) => {
              const entry = pendingOf(item.key);
              return entry ? <div key={item.key} data-nav-key={item.key}><SaidRow entry={entry} /></div> : itemRow(item, true);
            })}
          </GroupRow>
        );
      }
    }
  };

  const [first, ...rest] = shown;
  const isLarge = first && !first.gone && first.key === lead;
  // The line in the place of what was open or large is as high as that was, until the pointer and the focus have left
  const list = useRef<HTMLDivElement>(null);
  const heightOf = useHeldHeights(list, still);
  const slot = (entry: HeldRow<DeskRow>) => {
    const line = entry.gone || entry.row.type === 'said' || entry.row.type === 'failed';
    // A line that waits for the operator can stand for long: only the pointer keeps room under it
    const stays = entry.row.type === 'failed' || (entry.row.type === 'said' && entry.row.entry.status === 'unsent');
    const height = (entry.gone || stays) && !held ? undefined : heightOf(entry.key);
    return (
      <div key={entry.key} data-held-key={entry.key} data-line={line || undefined} className="desk-slot" style={line ? { minHeight: height ?? 0 } : undefined}>
        {draw(entry)}
      </div>
    );
  };
  return (
    <div ref={list} data-nav-group="work">
      {isLarge && <div data-held-key={first.key} className="desk-first">{draw(first)}</div>}
      <div className="desk-list">{(isLarge ? rest : shown).map(slot)}</div>
    </div>
  );
}
