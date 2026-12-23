import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ListFilter, Plus, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Menu, MenuCheck, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';
import type { TaskPriority } from './types';
import { NO_FILTERS, type KanbanFilters } from './hooks/useKanban';
import { ProposalCount, ProposalInbox } from './ProposalInbox';
import type { KanbanProposal } from './hooks/useProposals';
import { getTaskPriorityLabel } from './tone';

const PRIORITIES: readonly TaskPriority[] = ['critical', 'high', 'normal', 'low'];

/** The search waits until typing pauses, so it does not ask the server for every letter. */
const SEARCH_PAUSE_MS = 300;

interface KanbanHeaderProps {
  filters: KanbanFilters;
  onFiltersChange: (filters: KanbanFilters) => void;
  onCreateTask: () => void;
  /** A task's page lies over the tools, so nothing there can be reached. */
  covered?: boolean;
  /** A new task is being written on its card, which has the blue button then. */
  creating?: boolean;
  proposals?: KanbanProposal[];
  pendingProposalCount?: number;
  proposalError?: string | null;
  proposalsLoading?: boolean;
  onRetryProposals?: () => void;
  onApproveProposal?: (id: string) => void | Promise<void>;
  onRejectProposal?: (id: string) => void | Promise<void>;
  /** Task titles by id, so a change can name the task it is for. */
  taskTitles?: Record<string, string>;
  /** Opens the inbox with this proposal marked (set from outside the Tasks view). */
  highlightProposalId?: string | null;
}

/** The strip above the lanes: search, the priority filter, what agents propose, and New task. */
export const KanbanHeader = memo(function KanbanHeader({
  filters, onFiltersChange, onCreateTask, covered = false, creating = false,
  proposals = [], pendingProposalCount = 0, proposalError, proposalsLoading, onRetryProposals, onApproveProposal, onRejectProposal,
  taskTitles, highlightProposalId,
}: KanbanHeaderProps) {
  const [showInbox, setShowInbox] = useState(false);
  const [markedProposalId, setMarkedProposalId] = useState<string | null>(null);
  const [searchValue, setSearchValue] = useState(filters.q);
  // Clear filters on the board empties filters.q from outside, and the field follows it
  const [shownQ, setShownQ] = useState(filters.q);
  if (filters.q !== shownQ) {
    setShownQ(filters.q);
    setSearchValue(filters.q);
  }
  const pause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(filters);
  useEffect(() => { latest.current = filters; });
  useEffect(() => () => clearTimeout(pause.current), []);

  /* The mark is kept here, so it stays while the caller clears its request. It goes when the inbox closes. */
  const [asked, setAsked] = useState<string | null>(null);
  if ((highlightProposalId ?? null) !== asked) {
    setAsked(highlightProposalId ?? null);
    if (highlightProposalId) {
      setMarkedProposalId(highlightProposalId);
      setShowInbox(true);
    }
  }
  const changeInbox = useCallback((open: boolean) => {
    setShowInbox(open);
    setMarkedProposalId(null);
  }, []);

  const search = useCallback((value: string) => {
    setSearchValue(value);
    clearTimeout(pause.current);
    pause.current = setTimeout(() => onFiltersChange({ ...latest.current, q: value }), SEARCH_PAUSE_MS);
  }, [onFiltersChange]);

  const togglePriority = (priority: TaskPriority) => {
    const on = filters.priority.includes(priority);
    onFiltersChange({ ...filters, priority: on ? filters.priority.filter((one) => one !== priority) : [...filters.priority, priority] });
  };

  const picked = PRIORITIES.filter((priority) => filters.priority.includes(priority)).map((priority) => getTaskPriorityLabel(priority));
  const waiting = pendingProposalCount > 0;
  const inboxLabel = proposalError ? 'Proposals from agents, could not be read'
    : waiting ? `Proposals from agents, ${pendingProposalCount} waiting on you` : 'Proposals from agents';

  return (
    <header className="board-strip paper-wash" data-column-head>
      <h1 className="type-heading flex-1">Tasks</h1>
      <div className="board-tools" inert={covered || undefined}>
        <Input
          type="search"
          size={36}
          icon={Search}
          className="board-search"
          aria-label="Search tasks"
          placeholder="Search tasks"
          value={searchValue}
          onChange={(event) => search(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !searchValue) return;
            // Used up here, so it does not also close the page or stop a reply
            event.preventDefault();
            event.stopPropagation();
            search('');
          }}
          end={searchValue && <ToolButton icon={X} label="Clear the search" className="-me-[0.4667rem] size-[1.8667rem]" onClick={() => search('')} />}
        />
        <Menu>
          <MenuTrigger>
            <ToolButton
              icon={ListFilter}
              className={cn('size-[2.4rem]', picked.length > 0 && 'text-info')}
              label={picked.length > 0 ? `Filter by priority: ${picked.join(', ')}` : 'Filter by priority'}
              pressed={picked.length > 0}
            />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuLabel>Priority</MenuLabel>
            {PRIORITIES.map((priority) => (
              <MenuCheck key={priority} checked={filters.priority.includes(priority)} onCheckedChange={() => togglePriority(priority)}>
                {getTaskPriorityLabel(priority)}
              </MenuCheck>
            ))}
            {picked.length > 0 && (
              <>
                <MenuRule />
                <MenuItem onSelect={() => onFiltersChange({ ...filters, priority: NO_FILTERS.priority })}>Show every priority</MenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
        <Popover open={showInbox} onOpenChange={changeInbox}>
          <PopoverTrigger>
            <Button aria-label={inboxLabel}>
              <ProposalCount count={pendingProposalCount} failed={Boolean(proposalError)} />
              Proposals
            </Button>
          </PopoverTrigger>
          <PopoverContent aria-label="Proposals from agents" align="end" className="proposal-box">
            {proposalError && (
              <p role="alert" className="type-small px-[1.0667rem] pt-[0.8rem] text-red-text">
                Could not refresh proposals. {proposalError}{' '}
                <WordButton disabled={proposalsLoading} onClick={onRetryProposals}>Retry</WordButton>
              </p>
            )}
            {proposalsLoading && !waiting && !proposalError && <p role="status" className="type-small px-[1.0667rem] py-[1.2rem]">Loading proposals</p>}
            {(waiting || (!proposalsLoading && !proposalError)) && (
              <ProposalInbox
                proposals={proposals}
                highlightId={markedProposalId}
                taskTitles={taskTitles}
                onApprove={(id) => onApproveProposal?.(id)}
                onReject={(id) => onRejectProposal?.(id)}
              />
            )}
          </PopoverContent>
        </Popover>
        {/* One blue button at a time: the page of a task and the card of a new one have their own */}
        <Button variant={covered || creating ? 'outline' : 'main'} onClick={onCreateTask}><Plus aria-hidden="true" />New task</Button>
      </div>
    </header>
  );
});
