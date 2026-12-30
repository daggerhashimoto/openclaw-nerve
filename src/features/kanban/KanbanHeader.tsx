import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ListFilter, Plus, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Menu, MenuCheck, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { ToolButton } from '@/components/ui/ToolButton';
import { cn } from '@/lib/utils';
import type { TaskPriority } from './types';
import { NO_FILTERS, type KanbanFilters } from './hooks/useKanban';
import { Proposals } from './Proposals';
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
  proposalError?: string | null;
  proposalsLoading?: boolean;
  onRetryProposals?: () => void;
  onApproveProposal?: (id: string) => void | Promise<void>;
  onRejectProposal?: (id: string) => void | Promise<void>;
  /** Task titles by id, so a change can name the task it is for. */
  taskTitles?: Record<string, string>;
  /** Opens the inbox with this proposal marked (set from outside the Tasks view). */
  highlightProposalId?: string | null;
  /** Lanes or the dependency graph; the toggle shows only when this is given. */
  graph?: boolean;
  onGraphChange?: (graph: boolean) => void;
  /** Auto-link toggle for inferred prerequisites; shows only when given. */
  autoLink?: boolean;
  onAutoLinkChange?: (on: boolean) => void;
}

/** The strip above the lanes: search, the priority filter, what agents propose, and New task. */
export const KanbanHeader = memo(function KanbanHeader({
  filters, onFiltersChange, onCreateTask, covered = false, creating = false,
  proposals = [], proposalError, proposalsLoading, onRetryProposals, onApproveProposal, onRejectProposal,
  taskTitles, highlightProposalId, graph, onGraphChange, autoLink, onAutoLinkChange,
}: KanbanHeaderProps) {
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

  return (
    <header className="board-strip" data-column-head>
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
        {onGraphChange && <ToolButton pressed={Boolean(graph)} label="Show linked tasks as a graph" word="Graph" onClick={() => onGraphChange(!graph)} />}
        {onAutoLinkChange && <ToolButton pressed={Boolean(autoLink)} label="Add inferred prerequisites to backlog tasks" word="Auto-link" onClick={() => onAutoLinkChange(!autoLink)} />}
        <Proposals
          proposals={proposals}
          loading={proposalsLoading}
          error={proposalError}
          onRetry={onRetryProposals}
          onApprove={onApproveProposal}
          onReject={onRejectProposal}
          taskTitles={taskTitles}
          highlightId={highlightProposalId}
        />
        {/* One blue button at a time: the page of a task and the card of a new one have their own */}
        <Button variant={covered || creating ? 'outline' : 'main'} onClick={onCreateTask}><Plus aria-hidden="true" />New task</Button>
      </div>
    </header>
  );
});
