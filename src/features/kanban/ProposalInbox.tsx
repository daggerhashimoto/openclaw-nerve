import { memo, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { useMinute } from '@/hooks/useMinute';
import { formatDayClock } from '@/lib/timeWords';
import type { KanbanProposal } from './hooks/useProposals';
import { getTaskPriority, priorityWord } from './tone';

/* One changed field's new value as plain text */
function formatValue(value: unknown): string {
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return 'none';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '');
const listOf = (value: unknown) => (Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []);

/** What is proposed: a new task by its title, or a change by the task's title and each field with its new value. */
function ProposalWords({ proposal, taskTitles }: { proposal: KanbanProposal; taskTitles: Record<string, string> }) {
  const { type, payload } = proposal;
  const now = useMinute();
  const when = <span className="type-mono">{formatDayClock(proposal.proposedAt, now)}</span>;
  if (type === 'create') {
    const priority = priorityWord(textOf(payload.priority)) && `${getTaskPriority(textOf(payload.priority))} priority`;
    const words = ['New task', priority, listOf(payload.labels).join(', ')].filter(Boolean).join(', ');
    return (
      <>
        <p className="type-card [overflow-wrap:anywhere]">{textOf(payload.title) || 'Untitled'}</p>
        <p className="type-small">{words} {when}</p>
      </>
    );
  }
  const id = textOf(payload.id) || 'unknown';
  const title = taskTitles[id];
  const changes = Object.entries(payload).filter(([key]) => key !== 'id');
  return (
    <>
      <p className="type-card [overflow-wrap:anywhere]" title={title ?? id}>{title ?? <span className="type-mono">{id}</span>}</p>
      <p className="type-small">{changes.length === 0 ? 'A change without fields' : 'Change'} {when}</p>
      {changes.map(([key, value]) => {
        const text = formatValue(value);
        return (
          <p key={key} title={text} className="type-small line-clamp-3 [overflow-wrap:anywhere]">
            <span className="type-mono">{key}:</span> <span className="text-foreground">{text}</span>
          </p>
        );
      })}
    </>
  );
}

function ProposalRow({ proposal, highlighted, taskTitles, onApprove, onReject }: {
  proposal: KanbanProposal;
  highlighted: boolean;
  taskTitles: Record<string, string>;
  onApprove: (id: string) => void | Promise<void>;
  onReject: (id: string) => void | Promise<void>;
}) {
  const [acting, setActing] = useState<'approve' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const row = useRef<HTMLLIElement>(null);

  /* A proposal opened from outside the inbox comes into view once, when its row appears */
  useEffect(() => {
    if (highlighted) row.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlighted]);

  /* The server's reason for a failed answer stays on the row, so the buttons never fail silently */
  const answer = async (how: 'approve' | 'reject', action: (id: string) => void | Promise<void>) => {
    if (acting) return;
    setActing(how);
    setError(null);
    try {
      await action(proposal.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The proposal could not be answered.');
    } finally {
      setActing(null);
    }
  };

  return (
    <li ref={row} className="proposal" data-highlighted={highlighted ? 'true' : undefined}>
      <div className="min-w-0">
        <ProposalWords proposal={proposal} taskTitles={taskTitles} />
        {error && <p role="alert" className="type-small text-red-text [overflow-wrap:anywhere]">{error}</p>}
      </div>
      <div className="flex gap-[0.5333rem]">
        <Button size="row" aria-label="Approve proposal" title="Approve" busy={acting === 'approve'} onClick={() => void answer('approve', onApprove)}>Approve</Button>
        <Button size="row" variant="quiet" aria-label="Reject proposal" title="Reject" busy={acting === 'reject'} onClick={() => void answer('reject', onReject)}>Reject</Button>
      </div>
    </li>
  );
}

const NO_TITLES: Record<string, string> = {};

interface ProposalInboxProps {
  proposals: KanbanProposal[];
  onApprove: (id: string) => void | Promise<void>;
  onReject: (id: string) => void | Promise<void>;
  /** The proposal to mark and go to, when the inbox was opened for one. */
  highlightId?: string | null;
  /** Task titles by id, so a change can name the task it is for. */
  taskTitles?: Record<string, string>;
}

/** What agents would like to add or change, each with Approve and Reject. */
export const ProposalInbox = memo(function ProposalInbox({ proposals, onApprove, onReject, highlightId = null, taskTitles = NO_TITLES }: ProposalInboxProps) {
  if (proposals.length === 0) return <p className="type-small px-[1.0667rem] py-[1.2rem]">No proposals waiting.</p>;
  return (
    <ul className="proposals">
      {proposals.map((proposal) => (
        <ProposalRow
          key={proposal.id}
          proposal={proposal}
          highlighted={proposal.id === highlightId}
          taskTitles={taskTitles}
          onApprove={onApprove}
          onReject={onReject}
        />
      ))}
    </ul>
  );
});

/** The lamp and the count on the button that opens the inbox. */
export function ProposalCount({ count, failed }: { count: number; failed: boolean }) {
  if (failed) return <Lamp state="error" />;
  if (count === 0) return null;
  return (
    <>
      <Lamp state="operator" />
      <span className="type-mono text-operator-text">{count}</span>
    </>
  );
}
