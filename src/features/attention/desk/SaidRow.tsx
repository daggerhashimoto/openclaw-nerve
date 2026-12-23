import { useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { ACTION_COPY } from '../useAttentionActions';
import type { PendingAction } from '../deferredActions';
import { KeyHint } from '../KeyHint';
import { useTriage } from '../triage';
import { useDeskEnv } from './deskEnv';
import { goneWords, saidOf, type Said } from './deskWords';
import { idOf } from './ids';
import { LineRow, RowKey } from './RowFrame';

interface SaidRowProps {
  entry: PendingAction;
  /** Undo is where the focus lands when this line takes the place of what was acted on. */
  navHead?: boolean;
  className?: string;
}

/** What an answered row says while it can be taken back, and until it leaves. A group opens to what it held. */
export function SaidRow({ entry, navHead = false, className }: SaidRowProps) {
  const { person } = useDeskEnv();
  const triage = useTriage();
  const [listed, setListed] = useState(false);
  const sending = entry.status === 'sending';
  const agent = person(entry.item.ownerId);
  const members = entry.batch?.members ?? [];
  const listId = idOf('said', `${entry.id}`);
  const said: Said = sending && !entry.receipt && !entry.batch
    ? { strong: `${ACTION_COPY[entry.action].pending}.`, rest: entry.item.title }
    : saidOf(entry, agent?.name, entry.createdAt);
  return (
    <LineRow
      data-testid="attention-receipt"
      data-receipt-key={entry.key}
      className={className}
      mark={<RowKey person={agent} state="off" />}
      said={said}
      action={(
        <span className="desk-row-controls">
          {members.length > 0 && (
            <WordButton data-testid="receipt-items-toggle" aria-expanded={listed} aria-controls={listId} onClick={() => setListed((value) => !value)}>
              {listed ? 'Hide them' : 'Show them'}
            </WordButton>
          )}
          {!sending && (
            <WordButton data-nav-head={navHead ? '' : undefined} onClick={() => triage?.undo(entry.key)}>
              Undo
              <KeyHint show={Boolean(triage?.hints)} k="u" />
            </WordButton>
          )}
        </span>
      )}
      below={members.length > 0 && listed && (
        <ul id={listId} aria-label={`${members.length} items`} data-testid="receipt-items" className="desk-said-list type-small">
          {members.map((member) => <li key={member.key}>{member.title}</li>)}
        </ul>
      )}
    />
  );
}

/** The line in the place of a row that is gone, until it leaves. */
export function GoneRow({ said, title, agentId, leaving }: { said?: Said; title: string; agentId?: string; leaving: boolean }) {
  const { person } = useDeskEnv();
  return (
    <LineRow
      data-testid="attention-gone"
      data-leaving={leaving || undefined}
      aria-hidden={leaving || undefined}
      mark={<RowKey person={person(agentId)} state="off" />}
      said={said ?? goneWords(title)}
    />
  );
}
