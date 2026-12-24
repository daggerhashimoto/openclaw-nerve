import { createPortal } from 'react-dom';
import { Choice } from '@/components/ui/Choice';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { lazy, Suspense, useEffect, useState } from 'react';
import { TextFileProblem } from './FileProblem';
import type { OpenFile } from './types';
import { fetchAhead } from '@/pwa/quietImport';

const MarkdownRenderer = lazy(() =>
  import('@/features/markdown/MarkdownRenderer').then((module) => ({
    default: module.MarkdownRenderer,
  })),
);
const loadEditor = () => import('./FileEditor').then(({ FileEditor }) => ({ default: FileEditor }));
const FileEditor = lazy(loadEditor);

interface MarkdownDocumentViewProps {
  file: OpenFile;
  active?: boolean;
  onContentChange: (path: string, content: string) => void;
  onSave: (path: string) => void;
  onRetry: (path: string) => void;
  onOpenWorkspacePath?: (path: string, basePath?: string) => void | Promise<void>;
  onOpenBeadId?: (target: import('@/features/beads').BeadLinkTarget) => void | Promise<void>;
  pathLinkAliases?: Record<string, string>;
  workspaceAgentId?: string;
  /** Where the switch between reading and editing stands: the bar of the open file. */
  barSlot?: HTMLElement | null;
}

const MODES = [{ value: 'preview', label: 'Preview' }, { value: 'edit', label: 'Edit' }] as const;

export function MarkdownDocumentView({
  file,
  active = true,
  onContentChange,
  onSave,
  onRetry,
  onOpenWorkspacePath,
  onOpenBeadId,
  pathLinkAliases,
  workspaceAgentId,
  barSlot,
}: MarkdownDocumentViewProps) {
  const [mode, setMode] = useState<'preview' | 'edit'>('preview');

  // Start the editor shell alongside the selected document. Background tabs and
  // ordinary chat never need it. On a failed preload, Edit can still retry.
  useEffect(() => {
    if (active && mode === 'preview' && !file.error) void fetchAhead([loadEditor]);
  }, [active, mode, file.error]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {active && barSlot && createPortal(
        <Choice label="Document mode" value={mode} onChange={setMode} options={MODES} />,
        barSlot,
      )}

      {mode === 'preview' ? (
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 md:px-6">
          {file.loading ? (
            <LoadingStatus label={`Loading ${file.name}...`} fill />
          ) : file.error ? (
            <TextFileProblem file={file} onRetry={onRetry} />
          ) : (
            <Suspense fallback={<LoadingStatus label="Loading preview" fill />}>
              <MarkdownRenderer
                content={file.content}
                className="markdown-document-content"
                currentDocumentPath={file.path}
                onOpenBeadId={onOpenBeadId}
                onOpenWorkspacePath={(targetPath, basePath) => onOpenWorkspacePath?.(targetPath, basePath ?? file.path)}
                pathLinkAliases={pathLinkAliases}
                workspaceAgentId={workspaceAgentId}
                syncLocationHash
              />
            </Suspense>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0">
          <Suspense fallback={<LoadingStatus label="Loading editor" fill />}>
            <FileEditor
              file={file}
              onContentChange={onContentChange}
              onSave={onSave}
              onRetry={onRetry}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}
