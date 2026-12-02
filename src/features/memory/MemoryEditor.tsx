/**
 * MemoryEditor: inline editor for memory section content.
 *
 * Displays a textarea with the section content and provides
 * save/cancel actions.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Save, X, Loader2, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pane } from '@/components/ui/Pane';
import { clearPersistedDraft, encodeDraftPart, readPersistedDraft, writePersistedDraft } from '@/features/workspace/persistedDrafts';

interface MemoryEditorProps {
  agentId: string;
  title: string;
  date?: string; // For daily files
  onSave: () => void;
  onCancel: () => void;
}

interface MemoryEditorDraft {
  content: string;
  originalContent: string;
}

function getMemoryDraftKind(title: string, date?: string): string {
  const draftTitle = encodeDraftPart(title);
  const draftDate = date ? encodeDraftPart(date) : 'root';
  return `memory-editor:${draftDate}:${draftTitle}`;
}

/** Inline editor for modifying a memory entry's content. */
export function MemoryEditor({ agentId, title, date, onSave, onCancel }: MemoryEditorProps) {
  const draftKind = useMemo(() => getMemoryDraftKind(title, date), [title, date]);
  const initialDraft = useMemo(
    () => readPersistedDraft<MemoryEditorDraft>(draftKind, agentId),
    [draftKind, agentId],
  );
  const [content, setContent] = useState(() => initialDraft?.content ?? '');
  const [originalContent, setOriginalContent] = useState(() => initialDraft?.originalContent ?? '');
  const [isLoading, setIsLoading] = useState(() => initialDraft === null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The section changed since this editor loaded it: the error bar then offers Reload
  const [sectionChanged, setSectionChanged] = useState(false);
  // Reload bumps this to run the load effect again
  const [reloadCount, setReloadCount] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const requestVersionRef = useRef(0);
  const activeEditorKeyRef = useRef('');

  const editorKey = useMemo(
    () => `${agentId}:${date ?? 'root'}:${title}`,
    [agentId, date, title],
  );

  const clearDraft = useCallback(() => {
    clearPersistedDraft(draftKind, agentId);
  }, [draftKind, agentId]);

  useEffect(() => {
    activeEditorKeyRef.current = editorKey;
  }, [editorKey]);

  // Load persisted draft immediately, otherwise fetch the latest section content.
  useEffect(() => {
    const storedDraft = readPersistedDraft<MemoryEditorDraft>(draftKind, agentId);
    setIsSaving(false);
    setSectionChanged(false);

    if (storedDraft) {
      setContent(storedDraft.content);
      setOriginalContent(storedDraft.originalContent);
      setIsLoading(false);
      setError(null);
      return;
    }

    const requestVersion = ++requestVersionRef.current;
    const controller = new AbortController();

    setContent('');
    setOriginalContent('');
    setIsLoading(true);
    setError(null);

    const fetchContent = async () => {
      try {
        const params = new URLSearchParams({ title, agentId });
        if (date) params.set('date', date);

        const res = await fetch(`/api/memories/section?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = await res.json().catch(() => null) as { ok?: boolean; content?: string; error?: string } | null;

        if (controller.signal.aborted || requestVersionRef.current !== requestVersion || activeEditorKeyRef.current !== editorKey) {
          return;
        }

        if (!res.ok || !data?.ok) {
          setError(data?.error || 'Failed to load section');
          return;
        }

        const nextContent = data.content || '';
        setContent(nextContent);
        setOriginalContent(nextContent);
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        if (requestVersionRef.current !== requestVersion || activeEditorKeyRef.current !== editorKey) {
          return;
        }
        setError((err as Error).message);
      } finally {
        if (!controller.signal.aborted && requestVersionRef.current === requestVersion && activeEditorKeyRef.current === editorKey) {
          setIsLoading(false);
        }
      }
    };

    void fetchContent();

    return () => controller.abort();
  }, [agentId, title, date, draftKind, editorKey, reloadCount]);

  // Focus textarea after loading
  useEffect(() => {
    if (!isLoading && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [isLoading]);

  const hasChanges = content !== originalContent;

  useEffect(() => {
    if (isLoading) return;

    if (hasChanges) {
      writePersistedDraft(draftKind, agentId, { content, originalContent });
      return;
    }

    clearDraft();
  }, [agentId, clearDraft, content, draftKind, hasChanges, isLoading, originalContent]);

  const handleSave = async () => {
    if (!hasChanges || isSaving) return;

    const requestVersion = ++requestVersionRef.current;
    const requestEditorKey = editorKey;

    setIsSaving(true);
    setError(null);
    setSectionChanged(false);

    try {
      // originalContent is the section as this editor loaded it (or as the restored draft was started on);
      // the server refuses the save with 409 when the section no longer reads that way.
      const res = await fetch('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, content, baseContent: originalContent, date, agentId }),
      });

      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;

      if (requestVersionRef.current !== requestVersion || activeEditorKeyRef.current !== requestEditorKey) {
        return;
      }

      if (!res.ok || !data?.ok) {
        setError(data?.error || 'Failed to save');
        setSectionChanged(res.status === 409);
        return;
      }

      clearDraft();
      onSave();
    } catch (err) {
      if (requestVersionRef.current !== requestVersion || activeEditorKeyRef.current !== requestEditorKey) {
        return;
      }
      setError((err as Error).message);
    } finally {
      if (requestVersionRef.current === requestVersion && activeEditorKeyRef.current === requestEditorKey) {
        setIsSaving(false);
      }
    }
  };

  const handleCancel = () => {
    if (hasChanges) {
      const confirmed = window.confirm('Discard unsaved changes?');
      if (!confirmed) return;
      clearDraft();
    }
    onCancel();
  };

  // Drop the edits and the stored draft, then load the section as it is now
  const handleReload = () => {
    clearDraft();
    setReloadCount((count) => count + 1);
  };

  // Handle keyboard shortcuts
  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Cmd/Ctrl + S to save
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      handleSave();
    }
    // Escape to cancel
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCancel();
    }
  };

  return (
    <div className="nerve-window-frame h-full flex flex-col min-h-0">
      {/* Header */}
      <div className="panel-header">
        <button
          onClick={handleCancel}
          className="shell-icon-button -ml-2"
          title="Back to list"
        >
          <ArrowLeft size={14} />
        </button>
        <span className="panel-label min-w-0 flex-1">
          <span className="truncate">{date ? `${date} / ${title}` : title}</span>
        </span>
      </div>

      {/* Error display */}
      {error && (
        <div className="flex min-h-[var(--row-unit)] items-center gap-1.5 border-b border-border bg-destructive/10 pl-3 pr-1 text-[0.8rem] text-destructive">
          <span className="min-w-0 flex-1 truncate" title={error}>{error}</span>
          {sectionChanged && (
            <button
              type="button"
              onClick={handleReload}
              title="Replace your edits with the section as it is now"
              className="inline-flex h-6 shrink-0 items-center rounded-[3px] border border-border px-2 text-[0.8rem] font-medium text-foreground transition-colors duration-[120ms] hover:bg-raised"
            >
              Reload
            </button>
          )}
          <button
            onClick={() => setError(null)}
            className="grid size-6 shrink-0 place-items-center rounded-[3px] text-destructive transition-colors duration-[120ms] hover:bg-raised"
            aria-label="Dismiss error"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Editor content: the window warms while the operator types in it */}
      <div className="nerve-window flex-1 min-h-0 flex flex-col">
        {isLoading ? (
          <div className="flex-1 flex items-center justify-center">
            <Loader2 size={16} className="animate-spin text-muted-foreground" />
          </div>
        ) : (
          <textarea
            ref={textareaRef}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={handleKeyDown}
            className="flex-1 w-full bg-transparent text-[0.867rem] leading-relaxed font-mono text-foreground px-3 py-2 resize-none focus:outline-none border-none placeholder:text-muted-foreground"
            placeholder="Enter section content"
            disabled={isSaving}
            spellCheck={false}
            aria-label={`Edit ${date ? `${date} / ${title}` : title}`}
          />
        )}
      </div>

      {/* Footer with actions */}
      <div className="flex min-h-[var(--row-unit)] items-center justify-between gap-2 border-t border-border py-1 pl-3 pr-1.5">
        <span className="flex min-w-0 items-center gap-2 text-[0.8rem] text-muted-foreground">
          <Pane state="off" size="sm" className="nerve-window-pane" />
          <span className="truncate">{hasChanges ? 'Unsaved changes' : 'Editing'}</span>
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            onClick={handleCancel}
            disabled={isSaving}
            title="Esc"
            className="text-[0.8rem] sm:h-6 sm:px-2"
          >
            <X size={14} />
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={!hasChanges || isSaving || isLoading}
            title="Ctrl+S"
            className="text-[0.8rem] sm:h-6 sm:px-2"
          >
            {isSaving ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Save size={14} />
            )}
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}
