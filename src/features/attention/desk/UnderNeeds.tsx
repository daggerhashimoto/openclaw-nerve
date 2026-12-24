import { WordButton } from '@/components/ui/WordButton';
import type { DeskBoardProps } from './boardProps';
import { useDeskEnv } from './deskEnv';
import { whoWorks } from './deskWords';
import { Fold } from './Fold';
import { ItemRow } from './ItemRow';
import { LaterFold } from './LaterFold';
import { loadingWords } from './sourceWords';

/** Said large when nothing waits and nothing failed, and every source has answered. */
export function NothingWaits({ working }: { working: readonly string[] }) {
  return (
    <div data-testid="attention-clear" className="desk-clear">
      <h2 className="type-display">Nothing is waiting on you.</h2>
      <p>{whoWorks(working)} What should happen next?</p>
    </div>
  );
}

/** What is known of an empty list that nobody may call clear: it is still being read, or could not be. */
export function NotKnownYet({ sources, offline, lostSince }: Pick<DeskBoardProps, 'sources' | 'offline' | 'lostSince'>) {
  const loading = offline || lostSince !== null ? undefined : loadingWords(sources);
  return <p className="desk-clear type-small" role="status">{loading ?? 'Nothing is known to wait on you.'}</p>;
}

/** While rows are there already: which sources may still add to them. */
export function StillReading({ sources, offline, lostSince }: Pick<DeskBoardProps, 'sources' | 'offline' | 'lostSince'>) {
  const loading = offline || lostSince !== null ? undefined : loadingWords(sources);
  return loading ? <p className="desk-still-reading type-small" role="status">{loading}</p> : null;
}

/** Under the rows: all failures at once, those that were seen, and what was set aside. */
export function UnderNeeds({ now, failingLive, markAllSeen, seenFailing, parked, bringBack, toggle, viewOf }: Pick<DeskBoardProps,
  'now' | 'failingLive' | 'markAllSeen' | 'seenFailing' | 'parked' | 'bringBack' | 'toggle' | 'viewOf'>) {
  if (failingLive.length < 2 && seenFailing.length === 0 && parked.length === 0) return null;
  return (
    <div className="desk-folds is-list">
      {failingLive.length > 1 && (
        <div className="desk-fold-head">
          <WordButton onClick={() => markAllSeen(failingLive)}>Mark {failingLive.length === 2 ? 'both' : `all ${failingLive.length}`} failures as seen</WordButton>
        </div>
      )}
      {seenFailing.length > 0 && (
        <Fold id="attention-seen" testId="attention-seen" label={`Failed and seen, ${seenFailing.length}`}>
          {seenFailing.map((item) => <ItemRow key={item.key} item={item} view={viewOf(item)} now={now} onToggle={toggle} />)}
        </Fold>
      )}
      <LaterFold items={parked} now={now} onBringBack={bringBack} />
    </div>
  );
}

/** What finished since the last look and has no row under Done today, with Mark seen for each and for all. */
export function SinceYouLooked({ now, finished, seenFinished, sinceOpen, setSinceOpen, markFinishedSeen, toggle, viewOf }: Pick<DeskBoardProps,
  'now' | 'finished' | 'seenFinished' | 'sinceOpen' | 'setSinceOpen' | 'markFinishedSeen' | 'toggle' | 'viewOf'>) {
  const { compact } = useDeskEnv();
  return (
    <>
      {finished.length > 0 && (
        <Fold
          id="attention-since"
          testId="attention-since"
          label={`Since you looked, ${finished.length}`}
          open={sinceOpen}
          onToggle={() => setSinceOpen((open) => !open)}
          end={<WordButton className="type-small" onClick={() => markFinishedSeen(finished)}>Mark all seen</WordButton>}
        >
          {finished.map((item) => (
            <ItemRow
              key={item.key}
              item={item}
              view={viewOf(item)}
              now={now}
              onToggle={toggle}
              later={{ itemKey: item.key, setOpen: () => {}, now, dismiss: () => markFinishedSeen([item]), dismissLabel: 'Mark seen', dismissAriaLabel: `Mark ${item.title} seen` }}
            />
          ))}
        </Fold>
      )}
      {seenFinished.length > 0 && (
        <Fold id="attention-since-seen" label={compact ? `Seen, ${seenFinished.length}` : `Finished and seen, ${seenFinished.length}`}>
          {seenFinished.map((item) => <ItemRow key={item.key} item={item} view={viewOf(item)} now={now} onToggle={toggle} />)}
        </Fold>
      )}
    </>
  );
}
