/**
 * MemoryList — Memory panel with view, add, edit, and delete functionality.
 *
 * Displays memories from MEMORY.md and daily files, with actions to
 * add new memories, edit sections inline, and delete via the OpenClaw gateway.
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { Plus, RefreshCw, AlertCircle, CheckCircle, ChevronRight, CalendarDays, NotebookText, X } from 'lucide-react';
import { WorkspaceFilter } from '@/features/workspace/WorkspaceFilter';
import { MemoryItem, AddMemoryDialog, ConfirmDeleteDialog, MemoryEditor, useMemories } from '@/features/memory';
import { MemorySkeletonGroup } from '@/components/skeletons';
import { clearPersistedDraft, readPersistedDraft, writePersistedDraft } from '@/features/workspace/persistedDrafts';
import type { Memory } from '@/types';
import { GatewayUnavailable } from '@/components/GatewayUnavailable';
import { useGatewayLacks, useGatewayServesMemoryFiles } from '@/lib/gatewayMethods';

interface MemoryListProps {
  agentId: string;
  memories: Memory[];
  onRefresh: (signal?: AbortSignal) => void | Promise<void>;
  isLoading?: boolean;
  loadFailed?: boolean;
  hideHeader?: boolean;
  /** True when the workspace lives in a remote sandbox. */
  remoteWorkspace?: boolean;
  /** Compact mode for mobile/topbar dropdown; uses kebab actions for rows. */
  compact?: boolean;
}

/** The section that holds a row: the nearest one above it in the list. */
function parentSectionOf(list: Memory[], index: number): string | undefined {
  for (let j = index - 1; j >= 0; j--) {
    if (list[j].type === 'section') return list[j].text;
  }
  return undefined;
}

/**
 * An item has no editor of its own: editing it opens the section that holds it.
 * Items with no section get no edit action.
 */
function editParentSectionOf(
  list: Memory[],
  index: number,
  openEditor: (text: string, type: Memory['type'], date?: string) => void,
): (() => void) | undefined {
  const title = parentSectionOf(list, index);
  return title === undefined ? undefined : () => openEditor(title, 'section');
}

interface EditingMemoryState {
  title: string;
  date?: string;
}

const MEMORY_EDITOR_STATE_KIND = 'memory-editor:active';

// Keep the parent even if only a child matches. Editing a result must still open its own section.
function matchingMemories(memories: Memory[], query: string) {
  if (!query) return memories;
  const matches: Memory[] = [];
  let parent: Memory | undefined;
  let sectionMatches = false;
  for (const memory of memories) {
    const match = memory.text.toLowerCase().includes(query);
    if (memory.type === 'section') {
      sectionMatches = match;
      parent = match ? undefined : memory;
      if (match) matches.push(memory);
    } else if (memory.type === 'daily') {
      if (match || memory.date?.includes(query)) matches.push(memory);
    } else if (match || sectionMatches) {
      if (parent) matches.push(parent);
      parent = undefined;
      matches.push(memory);
    }
  }
  return matches;
}

/** Searchable, editable list of agent memories with add/delete support. */
export function MemoryList({ agentId, memories: initialMemories, onRefresh, isLoading: initialLoading, loadFailed, hideHeader, remoteWorkspace = false, compact = false }: MemoryListProps) {
  // useMemories provides optimistic state that reflects pending operations
  const { memories, addMemory, deleteMemory, error, clearError, isLoading } = useMemories(initialMemories, agentId);
  const filesAbsent = useGatewayLacks('agents.files.get');
  // A workspace that is not on this host is still managed here when the gateway serves its memory
  // files itself; otherwise (an OpenClaw sandbox, or a gateway without them) the notice stays.
  const gatewayServesMemory = useGatewayServesMemoryFiles();
  const sandboxed = remoteWorkspace && !gatewayServesMemory;
  
  // Dialog states
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [memoryToDelete, setMemoryToDelete] = useState<{ text: string; type: Memory['type']; date?: string; section?: string } | null>(null);
  
  // Editor state
  const [editingMemory, setEditingMemory] = useState<EditingMemoryState | null>(() => (
    readPersistedDraft<EditingMemoryState>(MEMORY_EDITOR_STATE_KIND, agentId)
  ));
  
  // Collapse state — sections are collapsed by default; the dated notes group starts open
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set());
  const [dailyExpanded, setDailyExpanded] = useState(true);
  const [savedExpanded, setSavedExpanded] = useState(true);
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matches = useMemo(() => matchingMemories(memories, query), [memories, query]);
  const [closedResults, setClosedResults] = useState<Set<string>>(new Set());
  const changeSearch = (value: string) => {
    setSearch(value);
    setClosedResults(new Set());
  };
  const isOpen = (key: string, normal: boolean) => query ? !closedResults.has(key) : normal;

  const toggleSection = useCallback((sectionText: string) => {
    const update = query ? setClosedResults : setExpandedSections;
    update(prev => {
      const next = new Set(prev);
      if (next.has(sectionText)) next.delete(sectionText);
      else next.add(sectionText);
      return next;
    });
  }, [query]);

  // Count items per section for collapsed badge
  const sectionItemCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    let currentSection: string | null = null;
    for (const m of matches) {
      if (m.type === 'section') {
        currentSection = m.text;
        counts[currentSection] = 0;
      } else if (m.type === 'item' && currentSection) {
        counts[currentSection]++;
      }
    }
    return counts;
  }, [matches]);

  // Filter out items under collapsed sections
  const visibleMemories = useMemo(() => {
    const result: Memory[] = [];
    let currentSectionExpanded = true;
    for (const m of matches) {
      if (m.type === 'section') {
        currentSectionExpanded = query ? !closedResults.has('section:' + m.text) : expandedSections.has(m.text);
        result.push(m);
      } else if (m.type === 'daily') {
        result.push(m);
      } else if (currentSectionExpanded) {
        // item type: only show if current section is expanded
        result.push(m);
      }
    }
    return result;
  }, [matches, query, closedResults, expandedSections]);

  // MEMORY.md sections and items first, then the dated notes under one collapsible group
  const listMemories = useMemo(() => visibleMemories.filter((m) => m.type !== 'daily'), [visibleMemories]);
  const dailyMemories = useMemo(() => visibleMemories.filter((m) => m.type === 'daily'), [visibleMemories]);
  const groupSaved = listMemories.length > 0 && !listMemories.some(m => m.type === 'section');
  const showSaved = !groupSaved || isOpen('saved:', savedExpanded);
  const showDaily = isOpen('daily:', dailyExpanded);

  // Feedback states
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Cleanup feedback timer on unmount
  useEffect(() => () => clearTimeout(feedbackTimerRef.current), []);

  useEffect(() => {
    setEditingMemory(readPersistedDraft<EditingMemoryState>(MEMORY_EDITOR_STATE_KIND, agentId));
  }, [agentId]);

  useEffect(() => {
    if (editingMemory) {
      writePersistedDraft(MEMORY_EDITOR_STATE_KIND, agentId, editingMemory);
      return;
    }

    clearPersistedDraft(MEMORY_EDITOR_STATE_KIND, agentId);
  }, [agentId, editingMemory]);

  // Show feedback temporarily
  const showFeedback = useCallback((type: 'success' | 'error', message: string) => {
    clearTimeout(feedbackTimerRef.current);
    setFeedback({ type, message });
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), 3000);
  }, []);

  // Extract section names for the add dialog dropdown
  const sectionNames = useMemo(() => {
    return memories
      .filter((m) => m.type === 'section')
      .map((m) => m.text);
  }, [memories]);

  // Handle add memory
  const handleAddMemory = useCallback(async (text: string, section: string): Promise<boolean> => {
    const success = await addMemory(text, section);
    if (success) {
      showFeedback('success', 'Memory stored successfully');
      onRefresh();
    } else {
      showFeedback('error', 'Failed to store memory');
    }
    return success;
  }, [addMemory, showFeedback, onRefresh]);

  // Get all items that will be deleted when deleting a section
  const getItemsToDelete = (sectionText: string, sectionType: Memory['type']): string[] => {
    if (sectionType !== 'section' && sectionType !== 'daily') {
      return [];
    }
    
    // Find the section index
    const sectionIndex = memories.findIndex(m => 
      m.text === sectionText && m.type === sectionType
    );
    
    if (sectionIndex === -1) return [];
    
    // Collect all items until the next section
    const items: string[] = [];
    for (let i = sectionIndex + 1; i < memories.length; i++) {
      const m = memories[i];
      if (m.type === 'section' || m.type === 'daily') {
        break;
      }
      items.push(m.text);
    }
    
    return items;
  };

  // Handle delete memory click - opens confirmation dialog
  const handleDeleteClick = useCallback((text: string, type: Memory['type'], date?: string, section?: string) => {
    setMemoryToDelete({ text, type, date, section });
    setDeleteDialogOpen(true);
  }, []);

  // Handle confirmed delete
  const handleConfirmDelete = useCallback(async () => {
    if (!memoryToDelete) return;
    const success = await deleteMemory(memoryToDelete.text, memoryToDelete.type, memoryToDelete.date, memoryToDelete.section);
    if (success) {
      const msg = memoryToDelete.type === 'section' 
        ? 'Section deleted' 
        : memoryToDelete.type === 'daily'
          ? 'Daily entry deleted'
          : 'Memory deleted';
      showFeedback('success', msg);
      onRefresh();
    } else {
      showFeedback('error', 'Failed to delete memory');
    }
    setMemoryToDelete(null);
  }, [memoryToDelete, deleteMemory, showFeedback, onRefresh]);

  // Handle edit click - opens the editor
  const handleEditClick = useCallback((text: string, type: Memory['type'], date?: string) => {
    if (type === 'section' || type === 'daily') {
      setEditingMemory({ title: text, date });
    }
  }, []);

  // One stable edit callback per list row, pointing at the row's parent section. Built with the
  // list so an item whose section changed gets a new callback and re-renders (MemoryItem compares it).
  const itemEditHandlers = useMemo(
    () => listMemories.map((m, i) => (m.type === 'item' ? editParentSectionOf(listMemories, i, handleEditClick) : undefined)),
    [listMemories, handleEditClick],
  );
  // The same text can stand in two sections, so an item's delete names the one it sits in.
  const itemDeleteHandlers = useMemo(
    () => listMemories.map((m, i) => {
      const section = m.type === 'item' ? parentSectionOf(listMemories, i) : undefined;
      return section === undefined
        ? handleDeleteClick
        : (text: string, type: Memory['type'], date?: string) => handleDeleteClick(text, type, date, section);
    }),
    [listMemories, handleDeleteClick],
  );

  // Handle editor save - close editor and refresh
  const handleEditorSave = useCallback(() => {
    setEditingMemory(null);
    showFeedback('success', 'Section updated');
    onRefresh();
  }, [showFeedback, onRefresh]);

  // Handle editor cancel - close editor
  const handleEditorCancel = useCallback(() => {
    setEditingMemory(null);
  }, []);

  const openAddDialog = useCallback(() => setAddDialogOpen(true), []);

  // If editing, show the editor instead of the list
  if (editingMemory) {
    return (
      <MemoryEditor
        agentId={agentId}
        title={editingMemory.title}
        date={editingMemory.date}
        onSave={handleEditorSave}
        onCancel={handleEditorCancel}
      />
    );
  }

  return (
    <div className={`h-full flex flex-col min-h-0 ${compact ? '[--row-unit:44px]' : ''}`}>
      {/* Header — only when used standalone (not in workspace tabs) */}
      {!hideHeader && (
        <div className="panel-header">
          <span className="panel-label">Memory</span>
        </div>
      )}

      {/* Feedback toast */}
      <div aria-live="polite" aria-atomic="true">
        {feedback && (
          <div
            className={`min-h-[var(--row-unit)] px-3 py-1 text-[0.8rem] flex items-center gap-2 border-b border-border ${
              feedback.type === 'success' ? 'text-foreground' : 'text-destructive'
            }`}
          >
            {feedback.type === 'success' ? (
              <CheckCircle size={14} className="text-muted-foreground" aria-hidden="true" />
            ) : (
              <AlertCircle size={14} aria-hidden="true" />
            )}
            {feedback.message}
          </div>
        )}
      </div>

      {/* Error display */}
      {error && !feedback && (
        <div className="min-h-[var(--row-unit)] px-3 py-1 text-[0.8rem] flex items-center gap-2 text-destructive border-b border-border">
          <AlertCircle size={14} aria-hidden="true" />
          {error}
          <button
            onClick={clearError}
            className="shell-icon-button ml-auto text-muted-foreground"
            aria-label="Dismiss error"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Remote workspace notice: on a gateway without agents.files.get there is nothing to read at all */}
      {sandboxed && filesAbsent ? (
        <div className="flex-1">
          <GatewayUnavailable what="memory" />
        </div>
      ) : sandboxed ? (
        <div className="flex-1 flex items-center justify-center px-4">
          <div className="text-muted-foreground text-[0.8rem] text-center max-w-[260px]">
            <p className="font-medium text-foreground mb-1">Sandboxed workspace</p>
            <p>Memory management is not available when the workspace lives inside an OpenClaw sandbox. View and edit memories directly on the gateway host.</p>
          </div>
        </div>
      ) : (
      /* Memory list */
      <div className="ws-scroll flex-1 overflow-y-auto">
        {loadFailed && memories.length > 0 && !initialLoading && (
          <div className="px-3 py-2 text-[0.8rem] text-destructive" role="alert">
            Could not refresh. Showing saved memories.
            <button className="ml-2 min-h-[var(--row-unit)] px-2 underline" onClick={() => void onRefresh()}>Retry</button>
          </div>
        )}
        {initialLoading && !memories.length ? (
          <>
            <LoadingStatus label="Loading memories" />
            <MemorySkeletonGroup count={6} />
          </>
        ) : loadFailed && !memories.length ? (
          <div className="px-3 py-2 text-[0.8rem] text-destructive" role="alert">
            Could not load memories.
            <button className="ml-2 min-h-[var(--row-unit)] px-2 underline" onClick={() => void onRefresh()}>Retry</button>
          </div>
        ) : !memories.length ? (
          <div className="ws-empty text-muted-foreground px-3 py-4 text-[0.8rem] text-center">
            <p>No memories yet</p>
            <button
              onClick={() => setAddDialogOpen(true)}
              className="mt-2 min-h-[var(--row-unit)] text-foreground underline decoration-pane-edge underline-offset-4 hover:decoration-operator bg-transparent border-0 cursor-pointer rounded-[2px]"
            >
              Add your first memory
            </button>
          </div>
        ) : (
          <>
          <div className="ws-toolbar ws-memory-tools flex items-center border-b border-border">
            <WorkspaceFilter label="Search memories" value={search} onChange={changeSearch} />
            <button
              type="button"
              onClick={openAddDialog}
              className="shell-chip ws-new"
              aria-label="Add new memory"
              title="Add memory"
            >
              <Plus size={14} className="shrink-0" aria-hidden="true" />
              <span>New</span>
            </button>
            <button
              onClick={() => { clearError(); onRefresh(); }}
              disabled={isLoading || initialLoading}
              className="shell-icon-button shrink-0 disabled:opacity-50"
              title="Refresh memories"
              aria-label="Refresh memories"
            >
              <RefreshCw size={14} className={isLoading || initialLoading ? 'motion-safe:animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
          {!matches.length && <p className="ws-empty" role="status">No matching memories</p>}
          {groupSaved && (
            <button type="button" className="memory-group" aria-expanded={showSaved}
              onClick={() => query ? toggleSection('saved:') : setSavedExpanded(open => !open)}>
              <NotebookText size={15} aria-hidden="true" />
              <span>Saved notes</span>
              <span className="ws-count">{listMemories.length}</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          )}
          {showSaved && listMemories.map((m, i) => (
            <MemoryItem
              key={m.tempId || `${m.type}-${m.text}-${i}`}
              memory={m}
              query={query}
              onDelete={itemDeleteHandlers[i]}
              onEdit={m.type === 'item' ? itemEditHandlers[i] : handleEditClick}
              {...(m.type === 'section' ? {
                isExpanded: isOpen('section:' + m.text, expandedSections.has(m.text)),
                onToggleExpand: () => toggleSection(query ? 'section:' + m.text : m.text),
                itemCount: sectionItemCounts[m.text] || 0,
              } : {})}
              compact={compact}
            />
          ))}
          {dailyMemories.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => query ? toggleSection('daily:') : setDailyExpanded(open => !open)}
                aria-expanded={showDaily}
                className="memory-group memory-days"
              >
                <CalendarDays size={15} aria-hidden="true" />
                <span>Daily notes</span>
                <span className="ws-count">{dailyMemories.length}</span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
              {showDaily && dailyMemories.map((m, i) => (
                <MemoryItem
                  key={m.tempId || `daily-${m.date ?? ''}-${m.text.slice(0, 20)}-${i}`}
                  memory={m}
                  onDelete={handleDeleteClick}
                  onEdit={handleEditClick}
                  compact={compact}
                />
              ))}
            </>
          )}
          </>
        )}
      </div>
      )}

      {!sandboxed && (<>
      {/* Add Memory Dialog */}
      <AddMemoryDialog
        open={addDialogOpen}
        onOpenChange={setAddDialogOpen}
        onAdd={handleAddMemory}
        sections={sectionNames}
        isLoading={isLoading}
      />

      {/* Confirm Delete Dialog */}
      <ConfirmDeleteDialog
        agentId={agentId}
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        memoryText={memoryToDelete?.text || ''}
        memoryType={memoryToDelete?.type}
        memoryDate={memoryToDelete?.date}
        itemsToDelete={memoryToDelete ? getItemsToDelete(memoryToDelete.text, memoryToDelete.type) : []}
        onConfirm={handleConfirmDelete}
        isLoading={isLoading}
      />
      </>)}
    </div>
  );
}
