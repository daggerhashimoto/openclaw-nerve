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
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { fileTabId } from './fileTabId';
import { EditorTabBar } from './EditorTabBar';
import { OpenFileBar } from './OpenFileBar';
import { ImageViewer } from './ImageViewer';
import { MarkdownDocumentView } from './MarkdownDocumentView';
import { MediaViewer } from './MediaViewer';
import { PdfViewer } from './PdfViewer';
import { isAudioFile, isImageFile, isMarkdownFile, isPdfFile, isVideoFile } from './utils/fileTypes';
import type { OpenFile } from './types';
import { BeadViewerTab, type BeadLinkTarget, type OpenBeadTab } from '@/features/beads';

// Lazy-load CodeMirror editor: keeps it out of the initial bundle
const FileEditor = lazy(() => import('./FileEditor'));

const FileChanges = lazy(() => import('./FileChanges'));

interface TabbedContentAreaProps {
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
  linkNotice,
  onCancelLink,
  onRevealFolder,
}: TabbedContentAreaProps) {
  const selected = openFiles.find(file => fileTabId(file.path) === activeTab);
  const [previewTab, setPreviewTab] = useState<string | null>(null);
  const currentTab = JSON.stringify([workspaceAgentId, activeTab]);
  if (previewTab && (previewTab !== currentTab || !visible)) setPreviewTab(null);
  // A file that is loading or failed shows its editor, with the reason, instead of a preview.
  const previewable = (file: OpenFile) => /\.html?$/i.test(file.name) && activeTab === fileTabId(file.path) && visible &&
    !file.loading && !file.error;
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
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
      <EditorTabBar
        activeTab={activeTab}
        openFiles={openFiles}
        openBeads={openBeads}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
      />

      {selected && (
        <OpenFileBar
          key={workspaceAgentId + ':' + selected.path}
          file={selected}
          comparing={comparing}
          onCompare={() => setComparison(comparing ? null : { path: selected.path, agentId: workspaceAgentId })}
          onSave={() => onSaveFile(selected.path)}
          onFolder={onRevealFolder}
          slot={setBarSlot}
        />
      )}

      {/* Content area */}
      <div className="flex-1 min-h-0 relative">
        {linkNotice && (
          <div role="status" className="surface-float type-text absolute left-1/2 top-[0.8rem] z-20 flex max-w-[95%] -translate-x-1/2 items-center gap-[0.5333rem] py-[0.2667rem] pl-[1.0667rem] pr-[0.2667rem]">
            <span className="min-w-0 truncate" title={linkNotice.path}>{linkNotice.error ?? 'Opening'} {linkNotice.path}</span>
            <ToolButton icon={X} label={linkNotice.error ? 'Dismiss' : 'Cancel opening file'} onClick={onCancelLink} />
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
                <FileChanges file={file} />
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
                  barSlot={barSlot}
                />
              ) : (
                <div className="flex h-full min-h-0 flex-col">
                  {previewable(file) && (
                    previewTab === currentTab
                      ? <CanvasPanel compact={false} path={file.path} agentId={workspaceAgentId}
                          close={() => { refocusPreview.current = true; setPreviewTab(null); }} />
                      : <Button size="small" className="m-[0.5333rem] self-start"
                          ref={element => { if (element && refocusPreview.current) { refocusPreview.current = false; element.focus(); } }}
                          disabled={file.dirty} onClick={() => setPreviewTab(currentTab)}>
                          {file.dirty ? 'Save to preview' : 'Preview'}
                        </Button>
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
          <div role="status" className="file-notice surface-float type-text">
            <Lamp state="error" />
            <span className="min-w-0 break-words" title={conflictFile.path}>
              <strong>{conflictFile.name}</strong> changed on disk.
            </span>
            {onOverwriteFile && (
              <Button size="small" title="Save your version over the one on disk" onClick={() => onOverwriteFile(conflictFile.path)}>
                Keep mine
              </Button>
            )}
            {onReloadFile && (
              <Button size="small" title="Replace your edits with the version on disk" onClick={() => onReloadFile(conflictFile.path)}>
                Reload
              </Button>
            )}
            <ToolButton icon={X} label="Dismiss" onClick={() => onDismissDiskChange?.(conflictFile.path)} />
          </div>
        )}

        {/* Save failure notice: the edits are still in the tab, so the save can be tried again */}
        {saveFailedFile && (
          <div role="alert" className="file-notice surface-float type-text">
            <Lamp state="error" />
            <span className="min-w-0 break-words" title={saveFailedFile.saveError}>
              Could not save <strong>{saveFailedFile.name}</strong>: {saveFailedFile.saveError}
            </span>
            <Button size="small" title="Try the save again" onClick={() => onSaveFile(saveFailedFile.path)}>
              Retry
            </Button>
            <ToolButton icon={X} label="Dismiss" onClick={() => onDismissDiskChange?.(saveFailedFile.path)} />
          </div>
        )}
      </div>
    </div>
  );
}
