import { memo, useState, useCallback, useRef, useEffect } from 'react';
import { Filter, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pane } from '@/components/ui/Pane';
import { useBackHandler } from '@/hooks/useBackHandler';
import type { TaskStatus, TaskPriority } from './types';
import type { KanbanFilters } from './hooks/useKanban';
import { ProposalInbox } from './ProposalInbox';
import type { KanbanProposal } from './hooks/useProposals';
import { boardWords } from './tone';

const PRIORITY_FILTERS: { value: TaskPriority; label: string }[] = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'normal', label: 'Normal' },
  { value: 'low', label: 'Low' },
];

interface KanbanHeaderProps {
  filters: KanbanFilters;
  onFiltersChange: (filters: KanbanFilters) => void;
  statusCounts: Record<TaskStatus, number>;
  onCreateTask: () => void;
  proposals?: KanbanProposal[];
  pendingProposalCount?: number;
  proposalError?: string | null;
  proposalsLoading?: boolean;
  onRetryProposals?: () => void;
  onApproveProposal?: (id: string) => void | Promise<void>;
  onRejectProposal?: (id: string) => void | Promise<void>;
  /** Task titles by id, so an update proposal can name the task it changes. */
  taskTitles?: Record<string, string>;
  /** Open the proposal inbox with this proposal marked (set from outside the Tasks view). */
  highlightProposalId?: string | null;
}

/**
 * The board's header row: the Tasks nameplate with the board in words, then search, the
 * priority filter, agent proposals (a pane that lights cantaloupe while any wait on you)
 * and New task. The priority filter opens as a second hairline row.
 */
export const KanbanHeader = memo(function KanbanHeader({
  filters,
  onFiltersChange,
  statusCounts,
  onCreateTask,
  proposals = [],
  pendingProposalCount = 0,
  proposalError,
  proposalsLoading,
  onRetryProposals,
  onApproveProposal,
  onRejectProposal,
  taskTitles,
  highlightProposalId,
}: KanbanHeaderProps) {
  const [showFilters, setShowFilters] = useState(false);
  const [showInbox, setShowInbox] = useState(false);
  const [markedProposalId, setMarkedProposalId] = useState<string | null>(null);
  const [searchValue, setSearchValue] = useState(filters.q);
  // The board's "Clear filters" empties filters.q from outside; the box follows it.
  const [shownQ, setShownQ] = useState(filters.q);
  if (filters.q !== shownQ) {
    setShownQ(filters.q);
    setSearchValue(filters.q);
  }
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const filtersRef = useRef(filters);
  const inboxRef = useRef<HTMLDivElement>(null);

  /* Keep filtersRef in sync (avoids stale closures in debounced search) */
  useEffect(() => { filtersRef.current = filters; });

  /* Open the inbox for a proposal asked for from outside. The mark is kept here, so it
     stays while the caller clears its request, and drops when the operator toggles the inbox. */
  useEffect(() => {
    if (!highlightProposalId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional sync from prop
    setMarkedProposalId(highlightProposalId);
    setShowInbox(true);
  }, [highlightProposalId]);

  const toggleInbox = useCallback(() => {
    setMarkedProposalId(null);
    setShowInbox((open) => !open);
  }, []);

  // Back closes the inbox before the App view goes back to Chat, and drops the mark so a
  // reopened inbox starts clean. The proposal deep link lands here with the inbox open.
  const closeInbox = useCallback(() => {
    setMarkedProposalId(null);
    setShowInbox(false);
  }, []);
  useBackHandler(showInbox, closeInbox);

  /* Close inbox popover when clicking outside */
  useEffect(() => {
    if (!showInbox) return;
    const handler = (e: MouseEvent) => {
      if (inboxRef.current && !inboxRef.current.contains(e.target as Node)) {
        setShowInbox(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showInbox]);

  /* Debounced search: reads filtersRef to avoid overwriting concurrent filter changes */
  const handleSearchChange = useCallback((value: string) => {
    setSearchValue(value);
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      onFiltersChange({ ...filtersRef.current, q: value });
    }, 300);
  }, [onFiltersChange]);

  /* Cleanup debounce on unmount */
  useEffect(() => {
    return () => clearTimeout(debounceRef.current);
  }, []);

  const togglePriority = useCallback((p: TaskPriority) => {
    const current = filters.priority;
    const next = current.includes(p) ? current.filter(x => x !== p) : [...current, p];
    onFiltersChange({ ...filters, priority: next });
  }, [filters, onFiltersChange]);

  const clearFilters = useCallback(() => {
    clearTimeout(debounceRef.current);
    setSearchValue('');
    onFiltersChange({ q: '', priority: [], assignee: '', labels: [] });
  }, [onFiltersChange]);

  const hasActiveFilters = filters.q || filters.priority.length > 0 || filters.assignee || filters.labels.length > 0;
  const words = boardWords(statusCounts);
  const proposalsWaiting = pendingProposalCount > 0;

  return (
    <div className="board-tools shrink-0 border-b border-border">
      {/* Row 1: nameplate, words, actions */}
      <div className="relative flex min-h-[2.933rem] flex-wrap items-center gap-x-3 gap-y-2 py-1.5 pl-4 pr-2">
        <div className="flex min-w-0 items-center">
          <h1 className="nerve-nameplate text-foreground">Tasks</h1>
          {words && (
            <span className="nerve-fleet-words hidden sm:inline-flex" data-testid="board-words">{words}</span>
          )}
        </div>

        <div className="flex-1" />

        <div className="board-actions flex w-full flex-wrap items-center justify-end gap-1.5 sm:w-auto sm:flex-nowrap">
          {/* Search */}
          <div className="relative min-w-0 flex-1 sm:flex-none">
            <input
              type="search"
              value={searchValue}
              onChange={e => handleSearchChange(e.target.value)}
              placeholder="Search tasks"
              aria-label="Search tasks"
              className="cockpit-input h-11 w-full min-w-0 pr-11 max-sm:min-h-[44px] sm:h-[var(--row-unit)] sm:w-[220px] sm:pr-8"
            />
            {searchValue && (
              <button
                type="button"
                onClick={() => handleSearchChange('')}
                className="absolute right-0 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[3px] text-muted-foreground hover:bg-raised hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px] sm:right-1"
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Priority filter */}
          <button
            type="button"
            onClick={() => setShowFilters(!showFilters)}
            className="shell-icon-button shrink-0 max-sm:min-h-[44px] max-sm:min-w-[44px]"
            data-active={showFilters || filters.priority.length > 0 ? 'true' : 'false'}
            title="Filter by priority"
            aria-label="Filter by priority"
            aria-pressed={showFilters}
          >
            <Filter size={14} />
          </button>

          {/* Agent proposals: the pane lights cantaloupe while any wait on you. From sm up the
              popover anchors to this wrapper; below sm it anchors to row 1 (full width), because the
              wrapper sits mid-row there and a right-aligned popover would run off the left edge. */}
          <div className="shrink-0 sm:relative" ref={inboxRef}>
            <button
              type="button"
              onClick={toggleInbox}
              className="shell-chip max-sm:min-h-[44px] max-sm:min-w-[44px]"
              data-active={showInbox ? 'true' : 'false'}
              title="Agent proposals"
              aria-label={proposalError ? 'Agent proposals unavailable' : proposalsWaiting ? `Agent proposals, ${pendingProposalCount} waiting on you` : 'Agent proposals'}
              aria-expanded={showInbox}
            >
              <Pane state={proposalError ? 'error' : proposalsWaiting ? 'operator' : 'off'} size="sm" />
              {proposalsWaiting && <span className="font-mono text-[0.8rem] tabular">{pendingProposalCount}</span>}
              <span className="hidden sm:inline">Proposals</span>
            </button>

            {showInbox && (
              <div className="absolute top-full z-50 mt-1 overflow-hidden rounded-[3px] border border-border bg-popover nerve-menu-shadow max-sm:inset-x-2 sm:right-0 sm:w-[min(380px,calc(100vw-1.067rem))]">
                <div className="flex min-h-[var(--row-unit)] items-center gap-2 border-b border-border px-3 text-[0.867rem] font-medium text-foreground">
                  <span>Agent proposals</span>
                  {proposalsWaiting && (
                    <span className="font-mono text-[0.8rem] font-normal text-muted-foreground tabular">{pendingProposalCount} waiting</span>
                  )}
                </div>
                {proposalError && (
                  <div role="alert" className="cockpit-note" data-tone="danger">
                    Could not refresh proposals. {proposalError}{' '}
                    <button className="underline" onClick={onRetryProposals} disabled={proposalsLoading}>Retry</button>
                  </div>
                )}
                {proposalsLoading && !proposalsWaiting && !proposalError && <div role="status" className="p-3">Loading proposals…</div>}
                {(proposalsWaiting || (!proposalsLoading && !proposalError)) && <ProposalInbox
                  proposals={proposals}
                  highlightId={markedProposalId}
                  taskTitles={taskTitles}
                  onApprove={(id) => onApproveProposal?.(id)}
                  onReject={(id) => onRejectProposal?.(id)}
                />}
              </div>
            )}
          </div>

          {/* Create */}
          <Button size="sm" onClick={onCreateTask} aria-label="New task" className="shrink-0 max-sm:min-h-[44px] max-sm:min-w-[44px]">
            <Plus size={14} />
            <span className="hidden sm:inline">New task</span>
          </Button>
        </div>
      </div>

      {/* Row 2: priority filter */}
      {showFilters && (
        <div className="flex flex-wrap items-center gap-1 border-t border-border px-3 py-1">
          <span className="mr-1 text-[0.8rem] text-muted-foreground">Priority</span>
          {PRIORITY_FILTERS.map(p => (
            <button
              key={p.value}
              type="button"
              onClick={() => togglePriority(p.value)}
              className="shell-chip"
              data-active={filters.priority.includes(p.value) ? 'true' : 'false'}
              aria-pressed={filters.priority.includes(p.value)}
            >
              {p.label}
            </button>
          ))}
          {hasActiveFilters && (
            <button type="button" onClick={clearFilters} className="shell-chip ml-1">
              Clear
            </button>
          )}
        </div>
      )}
    </div>
  );
});
