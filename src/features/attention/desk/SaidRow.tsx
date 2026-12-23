import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { ACTION_COPY, canGoOut } from '../useAttentionActions';
import type { FailedAction, PendingAction } from '../deferredActions';
import { KeyHint } from '../KeyHint';
import { useItemCommands, useTriage } from '../triage';
import { useDeskEnv } from './deskEnv';
import { failedOf, goneWords, saidOf, unsentOf, type Said } from './deskWords';
import { idOf } from './ids';
import { LineRow, RowKey } from './RowFrame';

interface SaidRowProps {
  entry: PendingAction;
  /** Undo is where the focus lands when this line takes the place of what was acted on. */
  navHead?: boolean;
  className?: string;
}

/**
 * What an answered row says while it can be taken back, and until it leaves. A group opens to what it held.
 * One that could not go out says so, and goes out with a press.
 */
export function SaidRow({ entry, navHead = false, className }: SaidRowProps) {
  const { person, actions } = useDeskEnv();
  const triage = useTriage();
  const [listed, setListed] = useState(false);
  const sending = entry.status === 'sending';
  const agent = person(entry.item.ownerId);
  const members = entry.batch?.members ?? [];
  const listId = idOf('said', `${entry.id}`);
  const cut = !canGoOut(entry.action, { connected: actions.connected !== false, online: actions.online !== false });
  const unsent = entry.status === 'unsent';
  const said: Said = unsent || (cut && !sending) ? unsentOf(entry, cut)
    : sending && !entry.receipt && !entry.batch ? { strong: `${ACTION_COPY[entry.action].pending}.`, rest: entry.item.title }
    : saidOf(entry, agent?.name, entry.createdAt);
  const send = () => actions.deferred?.resend(entry.key);
  useItemCommands(entry.key, (command) => {
    if (command !== 'primary' || !unsent) return false;
    if (!cut) send();
    return true;
  });
  return (
    <LineRow
      data-testid="attention-receipt"
      data-receipt-key={entry.key}
      // "Send it" comes up where a second ago nothing but Undo was
      data-stands={`said ${entry.id} ${unsent ? 'unsent' : 'undo'}`}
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
          {unsent && <Button size="row" disabled={cut} onClick={send}>Send it<KeyHint show={Boolean(triage?.hints)} k="a" /></Button>}
          {!sending && (
            <WordButton data-nav-head={navHead || unsent ? '' : undefined} onClick={() => triage?.undo(entry.key)}>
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

/** An action that did not go through, when its row is gone. It stays until somebody has seen it. */
export function FailedRow({ failure, onSeen }: { failure: FailedAction; onSeen: () => void }) {
  const { person } = useDeskEnv();
  const hints = useTriage()?.hints;
  useItemCommands(failure.key, (command) => {
    if (command !== 'seen') return false;
    onSeen();
    return true;
  });
  return (
    <LineRow
      data-testid="attention-failed"
      data-stands={`failed ${failure.key} ${failure.error}`}
      mark={<RowKey person={person(failure.item.ownerId)} state="error" />}
      said={failedOf(failure)}
      action={(
        <span className="desk-row-controls">
          <WordButton data-nav-head="" onClick={onSeen}>Dismiss<KeyHint show={Boolean(hints)} k="e" /></WordButton>
        </span>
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
