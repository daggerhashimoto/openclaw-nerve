import { memo, useState, useEffect, useRef } from 'react';
import { Check, X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import type { KanbanProposal } from './hooks/useProposals';

/* Relative timestamp (ticks every 30s for live updates) */
function RelativeTime({ ts }: { ts: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  const diff = Math.max(0, now - ts);
  const secs = Math.floor(diff / 1000);
  let label: string;
  if (secs < 60) label = 'just now';
  else if (secs < 3600) label = `${Math.floor(secs / 60)}m ago`;
  else if (secs < 86400) label = `${Math.floor(secs / 3600)}h ago`;
  else label = `${Math.floor(secs / 86400)}d ago`;

  return <span className="font-mono tabular">{label}</span>;
}

/* One changed field's new value as plain text */
function formatValue(value: unknown): string {
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return 'none';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/* Summary: the title in Reading White, then what the proposal is in one muted line. An update
   names its task (the id when the board does not hold it) and lists each field with its new value. */
function ProposalSummary({
  proposal,
  taskTitles,
}: {
  proposal: KanbanProposal;
  taskTitles: Record<string, string>;
}) {
  const { type, payload } = proposal;
  if (type === 'create') {
    const title = (payload.title as string) || 'Untitled';
    const priority = payload.priority as string | undefined;
    const labels = payload.labels as string[] | undefined;
    const parts = ['New task', priority, labels?.join(', ')].filter(Boolean);
    return (
      <div className="min-w-0">
        <p className="truncate text-[0.867rem] text-foreground">{title}</p>
        <p className="flex flex-wrap gap-x-2 text-[0.8rem] text-muted-foreground">
          {parts.map((part, i) => <span key={i} className="truncate">{part}</span>)}
          <RelativeTime ts={proposal.proposedAt} />
        </p>
      </div>
    );
  }

  // Update proposal
  const taskId = (payload.id as string) || '???';
  const taskTitle = taskTitles[taskId];
  const changes = Object.entries(payload).filter(([key]) => key !== 'id');
  return (
    <div className="min-w-0">
      <p className="truncate text-[0.867rem] text-foreground" title={taskTitle ?? taskId}>
        {taskTitle ?? <span className="font-mono text-[0.8rem]">{taskId}</span>}
      </p>
      <p className="flex flex-wrap gap-x-2 text-[0.8rem] text-muted-foreground">
        <span>Update</span>
        <RelativeTime ts={proposal.proposedAt} />
      </p>
      {changes.length === 0 ? (
        <p className="text-[0.8rem] text-muted-foreground">no fields</p>
      ) : (
        changes.map(([key, value]) => {
          const text = formatValue(value);
          return (
            <p key={key} title={text} className="line-clamp-3 break-words text-[0.8rem] text-muted-foreground">
              <span className="font-mono">{key}:</span> {text}
            </p>
          );
        })
      )}
    </div>
  );
}

/* Single proposal row: a cantaloupe pane (it waits on you), the summary, Approve and Reject */
function ProposalRow({
  proposal,
  highlighted,
  taskTitles,
  onApprove,
  onReject,
}: {
  proposal: KanbanProposal;
  highlighted: boolean;
  taskTitles: Record<string, string>;
  onApprove: (id: string) => void | Promise<void>;
  onReject: (id: string) => void | Promise<void>;
}) {
  const [acting, setActing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);

  /* A proposal opened from outside the inbox scrolls into view once, when its row appears */
  useEffect(() => {
    if (highlighted) rowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlighted]);

  /* The server's reason for a failed answer stays on the row, so the buttons never fail silently */
  const answer = async (action: (id: string) => void | Promise<void>) => {
    setActing(true);
    setError(null);
    try {
      await action(proposal.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The proposal could not be answered.');
    } finally {
      setActing(false);
    }
  };

  return (
    <div
      ref={rowRef}
      data-highlighted={highlighted ? 'true' : undefined}
      className={`flex items-start gap-2 border-b border-border py-2 pl-3 pr-1 last:border-b-0 ${
        highlighted ? 'ring-1 ring-inset ring-operator/60' : ''
      }`}
    >
      <Pane state="operator" size="sm" label="Waiting on you" className="mt-[5px]" />
      <div className="min-w-0 flex-1">
        <ProposalSummary proposal={proposal} taskTitles={taskTitles} />
        {error && (
          <p role="alert" className="m-0 break-words font-mono text-[0.8rem] text-destructive">
            {error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={() => answer(onApprove)}
          disabled={acting}
          title="Approve"
          aria-label="Approve proposal"
          className="shell-chip disabled:opacity-50"
        >
          <Check size={14} />
          <span className="hidden sm:inline">Approve</span>
        </button>
        <button
          type="button"
          onClick={() => answer(onReject)}
          disabled={acting}
          title="Reject"
          aria-label="Reject proposal"
          className="shell-chip hover:text-destructive disabled:opacity-50"
        >
          <X size={14} />
          <span className="hidden sm:inline">Reject</span>
        </button>
      </div>
    </div>
  );
}

const NO_TITLES: Record<string, string> = {};

/* Main inbox panel */
interface ProposalInboxProps {
  proposals: KanbanProposal[];
  onApprove: (id: string) => void | Promise<void>;
  onReject: (id: string) => void | Promise<void>;
  /** The proposal to mark and scroll to, when the inbox was opened for one. */
  highlightId?: string | null;
  /** Task titles by id, so an update proposal can name the task it changes. */
  taskTitles?: Record<string, string>;
}

export const ProposalInbox = memo(function ProposalInbox({
  proposals,
  onApprove,
  onReject,
  highlightId = null,
  taskTitles = NO_TITLES,
}: ProposalInboxProps) {
  if (proposals.length === 0) {
    return (
      <div className="px-3 py-6 text-center text-[0.8rem] text-muted-foreground">
        No proposals waiting.
      </div>
    );
  }

  return (
    <div className="max-h-[320px] overflow-y-auto">
      {proposals.map((p) => (
        <ProposalRow
          key={p.id}
          proposal={p}
          highlighted={p.id === highlightId}
          taskTitles={taskTitles}
          onApprove={onApprove}
          onReject={onReject}
        />
      ))}
    </div>
  );
});
