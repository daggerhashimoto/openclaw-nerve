/**
 * FileEditor: CodeMirror 6 wrapper for editing workspace files.
 *
 * Lazy-loaded (only imported when a file tab is opened).
 * Features: syntax highlighting, line numbers, search (Ctrl+F),
 * undo/redo, bracket matching, and Ctrl+S save.
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';
import { bracketMatching, foldGutter } from '@codemirror/language';
import { Lamp } from '@/components/ui/Lamp';
import { editorText, plainLineEnds } from '@/features/workspace/editor/lineEnds';
import { textChanges } from '@/features/workspace/editor/textChanges';
import { nerveTheme, nerveHighlighting } from './editorTheme';
import { getLanguageExtension, resolveLanguageExtensionKey, shouldWrap } from './utils/languageMap';
import { TextFileProblem } from './FileProblem';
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
  const languageCompartment = useRef(new Compartment());
  const latest = useRef({ file, onContentChange, onSave });
  useLayoutEffect(() => {
    latest.current = { file, onContentChange, onSave };
  }, [file, onContentChange, onSave]);

  // Mount the editable document without waiting for a syntax bundle.
  useLayoutEffect(() => {
    if (file.loading || file.error || !containerRef.current) return;

    const extensions: Extension[] = [
      plainLineEnds,
      languageCompartment.current.of([]),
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
            latest.current.onSave(file.path);
            return true;
          },
        },
      ]),
      nerveTheme,
      nerveHighlighting,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          latest.current.onContentChange(file.path, update.state.doc.toString());
        }
      }),
      // readOnly via compartment: can be reconfigured without recreating
      readOnlyCompartment.current.of(EditorState.readOnly.of(latest.current.file.locked)),
    ];

    if (shouldWrap(file.name)) {
      extensions.push(EditorView.lineWrapping);
    }

    const view = new EditorView({
      state: EditorState.create({ doc: editorText(latest.current.file.content), extensions }),
      parent: containerRef.current,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [file.path, file.name, file.loading, file.error]);

  // Reconfigure in place so typing, selection and undo survive a slow download.
  // A shebang can change the language even when the path stays the same.
  const languageKey = resolveLanguageExtensionKey(file.name, file.content);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let cancelled = false;
    void getLanguageExtension(file.name, latest.current.file.content).then((extension) => {
      if (cancelled || viewRef.current !== view) return;
      view.dispatch({ effects: languageCompartment.current.reconfigure(extension ?? []) });
    });
    return () => { cancelled = true; };
  }, [file.path, file.name, file.loading, file.error, languageKey]);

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

  // Both changes put together, or edits that came back with Undo. What was typed last can be ahead of `content`,
  // so the text alone does not say that it is another one.
  const taken = useRef(file.contentSet);
  useEffect(() => {
    const view = viewRef.current;
    if (!view || taken.current === file.contentSet) return;
    taken.current = file.contentSet;
    view.dispatch({ changes: textChanges(view.state.doc.toString(), editorText(latest.current.file.content)) });
  }, [file.contentSet]);

  // Sync content from external changes (e.g., file reload from disk)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || file.loading || file.error) return;

    const currentDoc = view.state.doc.toString();
    // Only replace if content differs AND it's a reload (savedContent changed)
    if (editorText(file.savedContent) !== currentDoc && file.savedContent === file.content) {
      view.dispatch({
        changes: {
          from: 0,
          to: currentDoc.length,
          insert: editorText(file.content),
        },
      });
    }
  }, [file.savedContent, file.content, file.loading, file.error]);

  // Loading state
  if (file.loading) {
    return <LoadingStatus label={`Loading ${file.name}...`} fill />;
  }

  // Error state
  if (file.error) {
    return <TextFileProblem file={file} onRetry={onRetry} />;
  }

  return (
    <div className="h-full flex flex-col min-h-0 relative">
      {/* CodeMirror container */}
      <div ref={containerRef} className={`flex-1 min-h-0 overflow-hidden transition-opacity duration-[120ms] ${file.locked ? 'opacity-30' : ''}`} />

      {/* Lock overlay: centered over the dimmed editor while the agent writes */}
      {file.locked && (
        <div className="absolute inset-0 flex items-center justify-center z-10 pointer-events-none" role="status" aria-live="polite">
          <div className="surface-float pointer-events-auto flex items-center gap-[0.8rem] px-[1.0667rem] py-[0.6667rem]">
            <Lamp state="live" />
            <div className="flex flex-col">
              <span className="text-live-text">Agent is editing this file</span>
              <span className="type-small">Editor locked until changes complete</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default FileEditor;
