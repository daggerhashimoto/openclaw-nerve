import { useCallback, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { WordButton } from '@/components/ui/WordButton';
import { ProposalInbox } from './ProposalInbox';
import type { KanbanProposal } from './hooks/useProposals';
import './board.css';

/** The lamp and the count on the button. */
function ProposalCount({ count, failed }: { count: number; failed: boolean }) {
  if (failed) return <Lamp state="error" />;
  if (count === 0) return null;
  return (
    <>
      <Lamp state="operator" />
      <span className="type-mono text-operator-text">{count}</span>
    </>
  );
}

interface ProposalsProps {
  proposals: KanbanProposal[];
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onApprove?: (id: string) => void | Promise<void>;
  onReject?: (id: string) => void | Promise<void>;
  /** Task titles by id, so a change can name the task it is for. */
  taskTitles?: Record<string, string>;
  /** Opens the list with this proposal marked. Each new id does it once. */
  highlightId?: string | null;
  size?: 'default' | 'row';
}

/** The button for what agents propose, with how many wait, and the list it opens. */
export function Proposals({ proposals, loading = false, error, onRetry, onApprove, onReject, taskTitles, highlightId, size = 'default' }: ProposalsProps) {
  const [open, setOpen] = useState(false);
  const [marked, setMarked] = useState<string | null>(null);
  /* The mark is kept here, so it stays while the caller clears its request. It goes when the list closes. */
  const [asked, setAsked] = useState<string | null>(null);
  if ((highlightId ?? null) !== asked) {
    setAsked(highlightId ?? null);
    if (highlightId) {
      setMarked(highlightId);
      setOpen(true);
    }
  }
  const change = useCallback((next: boolean) => {
    setOpen(next);
    setMarked(null);
  }, []);

  const count = proposals.length;
  const waiting = count > 0;
  const label = error ? 'Proposals from agents, could not be read'
    : waiting ? `Proposals from agents, ${count} waiting on you` : 'Proposals from agents';
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger>
        <Button size={size} aria-label={label}>
          <ProposalCount count={count} failed={Boolean(error)} />
          Proposals
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="Proposals from agents" align="end" className="proposal-box">
        {error && (
          <p role="alert" className="type-small px-[1.0667rem] pt-[0.8rem] text-red-text">
            Could not refresh proposals. {error}{' '}
            <WordButton disabled={loading} onClick={onRetry}>Retry</WordButton>
          </p>
        )}
        {loading && !waiting && !error && <p role="status" className="type-small px-[1.0667rem] py-[1.2rem]">Loading proposals</p>}
        {(waiting || (!loading && !error)) && (
          <ProposalInbox
            proposals={proposals}
            highlightId={marked}
            taskTitles={taskTitles}
            onApprove={(id) => onApprove?.(id)}
            onReject={(id) => onReject?.(id)}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
