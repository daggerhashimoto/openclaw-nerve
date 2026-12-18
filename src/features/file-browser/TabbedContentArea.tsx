/**
 * TabbedContentArea: Container with tab bar that switches between
 * the chat panel and open file editors.
 *
 * Chat panel is always mounted (hidden via CSS, never unmounted)
 * to preserve scroll position, streaming state, and input draft.
 */

import { CanvasPanel } from '../canvas/CanvasPanel';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { type ReactNode, lazy, Suspense, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { fileTabId } from './fileTabId';
import { NightTabs, NightFileBar } from './NightTabs';
import { EditorTabBar } from './EditorTabBar';
import { ImageViewer } from './ImageViewer';
import { MarkdownDocumentView } from './MarkdownDocumentView';
import { MediaViewer } from './MediaViewer';
import { PdfViewer } from './PdfViewer';
import { isAudioFile, isImageFile, isMarkdownFile, isPdfFile, isVideoFile } from './utils/fileTypes';
import type { OpenFile } from './types';
import { BeadViewerTab, type BeadLinkTarget, type OpenBeadTab } from '@/features/beads';

// Lazy-load CodeMirror editor: keeps it out of the initial bundle
const FileEditor = lazy(() => import('./FileEditor'));

const NightChanges = lazy(() => import('./NightChanges'));

interface TabbedContentAreaProps {
  night?: boolean;
  linkNotice?: { path: string; error?: string } | null;
  onCancelLink?: () => void;
  onRevealFolder?: (path: string) => void;
  activeTab: string;
  openFiles: OpenFile[];
  openBeads?: OpenBeadTab[];
  workspaceAgentId: string;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onContentChange: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
  onRetryFile: (path: string) => void;
  onReloadFile?: (path: string) => void;
  /** Saves the tab's edits over the version on disk. */
  onOverwriteFile?: (path: string) => void;
  /** Hides a tab's notice (changed on disk, or a failed save), keeping its edits. */
  onDismissDiskChange?: (path: string) => void;
  onOpenWorkspacePath?: (path: string, basePath?: string) => void | Promise<void>;
  onOpenBeadId?: (target: BeadLinkTarget) => void;
  pathLinkPrefixes?: string[];
  pathLinkAliases?: Record<string, string>;
  /** The chat panel rendered as-is (never unmounted). */
  chatPanel: ReactNode;
  /** False while another view, such as the task board, covers the workspace: media players pause. */
  visible?: boolean;
}

export function TabbedContentArea({
  activeTab,
  openFiles,
  openBeads = [],
  workspaceAgentId,
  onSelectTab,
  onCloseTab,
  onContentChange,
  onSaveFile,
  onRetryFile,
  onReloadFile,
  onOverwriteFile,
  onDismissDiskChange,
  onOpenWorkspacePath,
  onOpenBeadId,
  pathLinkPrefixes,
  pathLinkAliases,
  chatPanel,
  visible = true,
  night = false,
  linkNotice,
  onCancelLink,
  onRevealFolder,
}: TabbedContentAreaProps) {
  const Tabs = night ? NightTabs : EditorTabBar;
  const selected = night ? openFiles.find(file => fileTabId(file.path) === activeTab) : undefined;
  const [previewTab, setPreviewTab] = useState<string | null>(null);
  const currentTab = JSON.stringify([workspaceAgentId, activeTab]);
  if (previewTab && (previewTab !== currentTab || !visible)) setPreviewTab(null);
  // A file that is loading or failed shows its editor, with the reason, instead of a preview.
  const previewable = (file: OpenFile) => /\.html?$/i.test(file.name) && activeTab === fileTabId(file.path) && visible &&
    !file.loading && !file.error;
  // Closing the preview puts focus back on its Preview button.
  const refocusPreview = useRef(false);
  const [comparison, setComparison] = useState<{ path: string; agentId: string } | null>(null);
  const comparing = Boolean(selected?.dirty && !selected.locked && comparison?.path === selected.path
    && comparison.agentId === workspaceAgentId);
  if (comparison && !comparing) setComparison(null);
  const hasOpenTabs = openFiles.length > 0 || openBeads.length > 0;
  // The tab on screen changed on disk under unsaved edits, or a save of it met a newer version. The notice
  // belongs to that tab: it names the file, stays until the operator acts, and acts on that file alone.
  const conflictFile = openFiles.find((file) => fileTabId(file.path) === activeTab && file.changedOnDisk);
  // A save of the tab on screen failed for another reason (Nerve restarting, a dropped link, a file too large).
  // The edits stay in the tab; the conflict notice, when there is one, comes first. A tab with nothing unsaved
  // (Reload took the disk version) has nothing left to save, so it shows nothing.
  const saveFailedFile = conflictFile
    ? undefined
    : openFiles.find((file) => fileTabId(file.path) === activeTab && file.dirty && file.saveError);

  return (
    <div className="h-full flex flex-col min-h-0 min-w-0">
      {/* Tab bar: only shown when files are open */}
      {hasOpenTabs && (
        <Tabs
          activeTab={activeTab}
          openFiles={openFiles}
          openBeads={openBeads}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
        />
      )}

      {selected && (
        <NightFileBar
          key={workspaceAgentId + ':' + selected.path}
          file={selected}
          comparing={comparing}
          onCompare={() => setComparison(comparing ? null : { path: selected.path, agentId: workspaceAgentId })}
          onSave={() => onSaveFile(selected.path)}
          onFolder={onRevealFolder}
        />
      )}

      {/* Content area */}
      <div className="flex-1 min-h-0 relative">
        {night && linkNotice && (
          <div role="status" className="absolute inset-x-2 top-2 z-20 mx-auto flex w-fit max-w-[95%] items-center gap-2 rounded border border-border bg-popover px-3 py-2 text-sm nerve-menu-shadow">
            <span className="min-w-0 truncate" title={linkNotice.path}>{linkNotice.error ?? 'Opening'} {linkNotice.path}</span>
            <button type="button" className="shell-icon-button shrink-0" aria-label={linkNotice.error ? 'Dismiss' : 'Cancel opening file'} onClick={onCancelLink}><X size={14} /></button>
          </div>
        )}
        {/* Chat panel: always mounted, hidden when file tab is active */}
        <div
          className={activeTab === 'chat' || !hasOpenTabs ? 'h-full' : 'hidden'}
          role="tabpanel"
          id="tabpanel-chat"
          aria-labelledby="tab-chat"
        >
          {chatPanel}
        </div>

        {/* File editors: one per open file, only active one visible */}
        {openFiles.map((file) => (
          <div
            key={workspaceAgentId + ':' + file.path}
            className={activeTab === fileTabId(file.path) ? 'h-full' : 'hidden'}
            role="tabpanel"
            id={`tabpanel-${fileTabId(file.path)}`}
            aria-labelledby={`tab-${fileTabId(file.path)}`}
          >
            {comparing && selected === file && (
              <Suspense fallback={<LoadingStatus label="Comparing changes" fill />}>
                <NightChanges file={file} />
              </Suspense>
            )}
            <div className={comparing && selected === file ? 'hidden' : 'h-full'}>
              {isImageFile(file.name) ? (
                <ImageViewer file={file} agentId={workspaceAgentId} />
              ) : isPdfFile(file.name) ? (
                <PdfViewer file={file} agentId={workspaceAgentId} />
              ) : isVideoFile(file.name) || isAudioFile(file.name) ? (
                <MediaViewer file={file} agentId={workspaceAgentId} active={visible && activeTab === fileTabId(file.path)} />
              ) : isMarkdownFile(file.name) ? (
                <MarkdownDocumentView
                  file={file}
                  active={visible && activeTab === fileTabId(file.path)}
                  onContentChange={onContentChange}
                  onSave={onSaveFile}
                  onRetry={onRetryFile}
                  onOpenWorkspacePath={onOpenWorkspacePath}
                  onOpenBeadId={onOpenBeadId}
                  pathLinkAliases={pathLinkAliases}
                  workspaceAgentId={workspaceAgentId}
                />
              ) : (
                <div className="flex h-full min-h-0 flex-col">
                  {previewable(file) && (
                    previewTab === currentTab
                      ? <CanvasPanel compact={false} path={file.path} agentId={workspaceAgentId}
                          close={() => { refocusPreview.current = true; setPreviewTab(null); }} />
                      : <button type="button" className="self-start rounded-sm border border-border px-3 py-2 text-sm hover:bg-muted disabled:opacity-60"
                          ref={element => { if (element && refocusPreview.current) { refocusPreview.current = false; element.focus(); } }}
                          disabled={file.dirty} onClick={() => setPreviewTab(currentTab)}>
                          {file.dirty ? 'Save to preview' : 'Preview'}
                        </button>
                  )}
                  <div className={previewable(file) && previewTab === currentTab ? 'hidden' : 'min-h-0 flex-1'}>
                <Suspense fallback={<LoadingStatus label="Loading editor" fill />}>
                  <FileEditor
                    file={file}
                    onContentChange={onContentChange}
                    onSave={onSaveFile}
                    onRetry={onRetryFile}
                  />
                </Suspense>
                  </div>
                </div>
              )}
            </div>
          </div>
        ))}

        {/* Bead viewer tabs */}
        {openBeads.map((bead) => (
          <div
            key={bead.id}
            className={activeTab === bead.id ? 'h-full' : 'hidden'}
            role="tabpanel"
            id={`tabpanel-${bead.id}`}
            aria-labelledby={`tab-${bead.id}`}
          >
            <BeadViewerTab
              beadTarget={{
                beadId: bead.beadId,
                explicitTargetPath: bead.explicitTargetPath,
                currentDocumentPath: bead.currentDocumentPath,
                workspaceAgentId: bead.workspaceAgentId,
              }}
              onOpenBeadId={onOpenBeadId}
              onOpenWorkspacePath={onOpenWorkspacePath}
              pathLinkPrefixes={pathLinkPrefixes}
              pathLinkAliases={pathLinkAliases}
            />
          </div>
        ))}

        {/* Conflict notice: keep the tab's edits (save over the disk) or take the disk version */}
        {conflictFile && (
          <div data-night-save-notice={night || undefined}
            role="status"
            className="absolute bottom-4 left-1/2 z-20 flex min-h-9 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-[3px] border border-border bg-popover py-1 pl-3 pr-1 text-[0.867rem] nerve-menu-shadow animate-fade-in"
          >
            <AlertTriangle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
            <span className="min-w-0 truncate text-foreground" title={conflictFile.path}>
              <span className="font-medium">{conflictFile.name}</span> changed on disk.
            </span>
            {onOverwriteFile && (
              <button
                type="button"
                className="inline-flex min-h-[var(--row-unit)] shrink-0 items-center rounded-[3px] border border-border px-2 text-[0.8rem] font-medium text-foreground transition-colors duration-[120ms] hover:bg-raised"
                title="Save your version over the one on disk"
                onClick={() => onOverwriteFile(conflictFile.path)}
              >
                Keep mine
              </button>
            )}
            {onReloadFile && (
              <button
                type="button"
                className="inline-flex min-h-[var(--row-unit)] shrink-0 items-center rounded-[3px] border border-border px-2 text-[0.8rem] font-medium text-foreground transition-colors duration-[120ms] hover:bg-raised"
                title="Replace your edits with the version on disk"
                onClick={() => onReloadFile(conflictFile.path)}
              >
                Reload
              </button>
            )}
            <button
              type="button"
              className="shell-icon-button shrink-0"
              onClick={() => onDismissDiskChange?.(conflictFile.path)}
              aria-label="Dismiss"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Save failure notice: the edits are still in the tab, so the save can be tried again */}
        {saveFailedFile && (
          <div data-night-save-notice={night || undefined}
            role="alert"
            className="absolute bottom-4 left-1/2 z-20 flex min-h-9 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-[3px] border border-border bg-popover py-1 pl-3 pr-1 text-[0.867rem] nerve-menu-shadow animate-fade-in"
          >
            <AlertTriangle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
            <span className="min-w-0 truncate text-foreground" title={saveFailedFile.saveError}>
              Could not save <span className="font-medium">{saveFailedFile.name}</span>: {saveFailedFile.saveError}
            </span>
            <button
              type="button"
              className="inline-flex min-h-[var(--row-unit)] shrink-0 items-center rounded-[3px] border border-border px-2 text-[0.8rem] font-medium text-foreground transition-colors duration-[120ms] hover:bg-raised"
              title="Try the save again"
              onClick={() => onSaveFile(saveFailedFile.path)}
            >
              Retry
            </button>
            <button
              type="button"
              className="shell-icon-button shrink-0"
              onClick={() => onDismissDiskChange?.(saveFailedFile.path)}
              aria-label="Dismiss"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
