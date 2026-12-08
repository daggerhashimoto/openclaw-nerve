/**
 * FileEditor: CodeMirror 6 wrapper for editing workspace files.
 *
 * Lazy-loaded (only imported when a file tab is opened).
 * Features: syntax highlighting, line numbers, search (Ctrl+F),
 * undo/redo, bracket matching, and Ctrl+S save.
 */

import { useEffect, useRef } from 'react';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';
import { bracketMatching, foldGutter } from '@codemirror/language';
import { Loader2, AlertTriangle, RotateCw } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { nerveTheme, nerveHighlighting } from './editorTheme';
import { getLanguageExtension, shouldWrap } from './utils/languageMap';
import type { OpenFile } from './types';

interface FileEditorProps {
  file: OpenFile;
  onContentChange: (path: string, content: string) => void;
  onSave: (path: string) => void;
  onRetry: (path: string) => void;
}

export function FileEditor({ file, onContentChange, onSave, onRetry }: FileEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompartment = useRef(new Compartment());
  // Stable callback refs to avoid recreating the editor on every render
  const onContentChangeRef = useRef(onContentChange);
  const onSaveRef = useRef(onSave);
  onContentChangeRef.current = onContentChange;
  onSaveRef.current = onSave;
  const filePathRef = useRef(file.path);
  filePathRef.current = file.path;
  const latestContentRef = useRef(file.content);
  latestContentRef.current = file.content;
  const latestLockedRef = useRef(file.locked);
  latestLockedRef.current = file.locked;

  // Create editor once content is available
  useEffect(() => {
    if (file.loading || file.error || !containerRef.current) return;

    let destroyed = false;

    const setup = async () => {
      let docContent = latestContentRef.current;
      let langExt = await getLanguageExtension(file.name, docContent);
      if (destroyed) return;
      // Recheck after each async language load so both language and initial doc match the latest content.
      let attempts = 0;
      while (latestContentRef.current !== docContent && attempts < 5) {
        attempts += 1;
        docContent = latestContentRef.current;
        langExt = await getLanguageExtension(file.name, docContent);
        if (destroyed) return;
      }
      docContent = latestContentRef.current;

      const extensions: Extension[] = [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        foldGutter(),
        bracketMatching(),
        history(),
        search(),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          {
            key: 'Mod-s',
            run: () => {
              onSaveRef.current(filePathRef.current);
              return true;
            },
          },
        ]),
        nerveTheme,
        nerveHighlighting,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onContentChangeRef.current(
              filePathRef.current,
              update.state.doc.toString(),
            );
          }
        }),
        // readOnly via compartment: can be reconfigured without recreating
        readOnlyCompartment.current.of(EditorState.readOnly.of(latestLockedRef.current)),
      ];

      if (shouldWrap(file.name)) {
        extensions.push(EditorView.lineWrapping);
      }

      if (langExt) {
        extensions.push(langExt);
      }

      const state = EditorState.create({
        doc: docContent,
        extensions,
      });

      if (destroyed || !containerRef.current) return;

      // Clear any previous editor
      if (viewRef.current) {
        viewRef.current.destroy();
      }

      const view = new EditorView({
        state,
        parent: containerRef.current,
      });

      viewRef.current = view;
    };

    setup();

    return () => {
      destroyed = true;
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
    };
    // Only recreate when file identity changes, not on every content update
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path, file.loading, file.error]);

  // Toggle readOnly via compartment reconfiguration, no editor recreate
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure(
        EditorState.readOnly.of(file.locked),
      ),
    });
  }, [file.locked]);

  // Sync content from external changes (e.g., file reload from disk)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || file.loading || file.error) return;

    const currentDoc = view.state.doc.toString();
    // Only replace if content differs AND it's a reload (savedContent changed)
    if (file.savedContent !== currentDoc && file.savedContent === file.content) {
      view.dispatch({
        changes: {
          from: 0,
          to: currentDoc.length,
          insert: file.content,
        },
      });
    }
  }, [file.savedContent, file.content, file.loading, file.error]);

  // Loading state
  if (file.loading) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-[0.8rem] gap-2">
        <Loader2 className="animate-spin" size={14} />
        Loading {file.name}...
      </div>
    );
  }

  // Error state
  if (file.error) {
    // A 413 is the size limit: reading the file again can only fail the same way, so there is no Retry.
    const tooLarge = file.errorStatus === 413;
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 text-muted-foreground">
        <AlertTriangle size={16} className="text-destructive" />
        <div className="text-[0.867rem]">
          {tooLarge ? (
            <><span className="font-mono text-foreground">{file.name}</span> is too large to open</>
          ) : (
            <>Failed to load <span className="font-mono text-foreground">{file.name}</span></>
          )}
        </div>
        <div className="text-[0.8rem]">{file.error}</div>
        {!tooLarge && (
          <button
            onClick={() => onRetry(file.path)}
            className="mt-1 inline-flex min-h-[var(--row-unit)] items-center gap-1.5 rounded-[3px] px-2 text-[0.867rem] text-foreground transition-colors duration-[120ms] hover:bg-raised"
          >
            <RotateCw size={14} />
            Retry
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col min-h-0 relative">
      {/* CodeMirror container */}
      <div ref={containerRef} className={`flex-1 min-h-0 overflow-hidden transition-opacity duration-[120ms] ${file.locked ? 'opacity-30' : ''}`} />

      {/* Lock overlay: centered over the dimmed editor while the agent writes */}
      {file.locked && (
        <div className="absolute inset-0 flex items-center justify-center z-10 pointer-events-none" role="status" aria-live="polite">
          <div className="flex items-center gap-3 rounded-[3px] border border-border bg-popover px-4 py-2.5 nerve-menu-shadow pointer-events-auto">
            <Pane state="live" />
            <div className="flex flex-col gap-0.5">
              <span className="text-[0.867rem] font-medium text-live-text">Agent is editing this file</span>
              <span className="text-[0.8rem] text-muted-foreground">Editor locked until changes complete</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default FileEditor;
