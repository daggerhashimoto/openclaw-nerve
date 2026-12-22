/**
 * ConfigTab: view and edit workspace config files (SOUL.md, TOOLS.md, etc.)
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useEffect, useState, useCallback, useRef } from 'react';
import { RefreshCw, Pencil, CheckCircle, AlertCircle, AlertTriangle } from 'lucide-react';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { WorkspaceEditorBar } from '@/features/workspace/WorkspaceEditorBar';
import { useWorkspaceFile, workspaceFileOwner } from '../hooks/useWorkspaceFile';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { GatewayUnavailable } from '@/components/GatewayUnavailable';
import { forgetGatewayRouteAnswer, workspaceFilesRouteKey } from '@/lib/gatewayMethods';
import { createChatPathLinksTemplate, type ChatPathLinksSeedContext } from '@/features/chat/chatPathLinks';
import type { FileTreeChangeEvent } from '@/features/file-browser';
import type { InlineSelectOption } from '@/components/ui/InlineSelect';
import { clearPersistedDraft, readPersistedDraft, writePersistedDraft } from '../persistedDrafts';
import {
  CONFIG_SELECT_MENU_CLASS,
  CONFIG_SELECT_TRIGGER_CLASS,
  configFileName,
  configFileOptions,
  getInitialSelectedKey,
  rememberSelectedConfigFile,
} from './configFiles';

const NO_VIEW_OPTIONS: InlineSelectOption[] = [];
const NO_FILE_CHANGES: FileTreeChangeEvent[] = [];
/** The buttons of the notice, the ones a file tab's notice has. */
const NOTICE_BUTTON_CLASS =
  'inline-flex min-h-11 shrink-0 items-center rounded-[3px] border border-border px-2 text-[0.8rem] font-medium text-foreground transition-colors duration-[120ms] hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[var(--row-unit)]';

function getConfigDraftKind(fileKey: string): string {
  return `config-editor:${fileKey}`;
}

/** An open edit, as the editor and its stored draft hold it. */
interface ConfigEdit {
  text: string;
  /** The file's text this edit was made from. A draft from a Nerve that did not store it has none. */
  base?: string;
}

function readDraft(agentId: string, fileKey: string): ConfigEdit | null {
  const stored = readPersistedDraft<Partial<ConfigEdit> | string>(getConfigDraftKind(fileKey), agentId);
  if (typeof stored === 'string') return { text: stored };
  if (typeof stored?.text !== 'string') return null;
  return { text: stored.text, ...(typeof stored.base === 'string' ? { base: stored.base } : {}) };
}

function getBrowserPlatformSeed(): ChatPathLinksSeedContext['platform'] {
  if (typeof navigator === 'undefined') return undefined;

  const rawPlatform = (navigator.platform || navigator.userAgent || '').toLowerCase();
  if (rawPlatform.includes('mac')) return 'macos';
  if (rawPlatform.includes('win')) return 'windows';
  if (rawPlatform.includes('linux') || rawPlatform.includes('x11')) return 'linux';
  return undefined;
}

async function createSeededChatPathLinksTemplate(agentId: string): Promise<string> {
  const seedContext: ChatPathLinksSeedContext = {};
  const platform = getBrowserPlatformSeed();
  if (platform) {
    seedContext.platform = platform;
  }

  try {
    const params = new URLSearchParams({ depth: '1', agentId });
    const response = await fetch(`/api/files/tree?${params.toString()}`);

    if (response.ok) {
      const data = await response.json().catch(() => null) as { ok?: boolean; workspaceInfo?: { rootPath?: unknown } } | null;
      if (data?.ok && typeof data.workspaceInfo?.rootPath === 'string' && data.workspaceInfo.rootPath) {
        seedContext.workspaceRoot = data.workspaceInfo.rootPath;
      }
    }
  } catch {
    // ignore seed lookup failures and fall back to the base template
  }

  return createChatPathLinksTemplate(seedContext);
}

interface ConfigTabProps {
  agentId: string;
  /** Recent file.changed events (SSE), oldest first. The shown file is read again when the agent changes it; an open edit keeps its text. */
  fileChanges?: FileTreeChangeEvent[];
  /** Extra entries at the end of the file picker that switch the panel to another view. */
  viewOptions?: InlineSelectOption[];
  /** Called with the chosen view option's value; unsaved edits are guarded first. */
  onViewChange?: (value: string) => void;
}

/** Workspace tab displaying an editable agent config file. */
export function ConfigTab({
  agentId,
  fileChanges = NO_FILE_CHANGES,
  viewOptions = NO_VIEW_OPTIONS,
  onViewChange,
}: ConfigTabProps) {
  const [selectedKey, setSelectedKey] = useState(() => getInitialSelectedKey(agentId));
  const owner = workspaceFileOwner(agentId, selectedKey);
  const file = useWorkspaceFile(agentId);
  const { error, exists, load, save, unavailable, readOnly, readFailed, writeUnavailable } = file;
  // Between a switch and its load the hook still holds the file before
  const loaded = file.owner === owner;
  const content = loaded ? file.content : null;
  const missing = loaded && file.missing === true;
  const isLoading = file.isLoading || !loaded;
  // A file the server says cannot be saved, or whose save was refused, can be shown but not edited
  const writeAbsent = Boolean(writeUnavailable || readOnly || unavailable || readFailed);
  const [open, setOpen] = useState(() => ({ owner, edit: readDraft(agentId, selectedKey) }));
  // Another agent or file: its own unfinished edit, or none
  if (open.owner !== owner) setOpen({ owner, edit: readDraft(agentId, selectedKey) });
  const edit = open.owner === owner ? open.edit : null;
  const editing = edit !== null;
  const setEdit = useCallback((next: ConfigEdit | null) => setOpen({ owner, edit: next }), [owner]);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error' | 'unavailable'; message: string } | null>(null);
  /** What to do once the operator agrees to lose the open edit. */
  const [discardFor, setDiscardFor] = useState<{ switchTo: string } | 'cancel' | null>(null);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // A mount loads the file anyway, so events already in hand are not replayed
  const lastHandledChangeRef = useRef(fileChanges.at(-1)?.sequence ?? 0);
  // The shown file changed on disk while a request kept the reload back
  const pendingReloadRef = useRef(false);

  const draftKind = getConfigDraftKind(selectedKey);

  // Clean up feedback timer on unmount
  useEffect(() => () => clearTimeout(feedbackTimer.current), []);

  useEffect(() => {
    setSelectedKey(getInitialSelectedKey(agentId));
  }, [agentId]);

  useEffect(() => {
    rememberSelectedConfigFile(agentId, selectedKey);
  }, [agentId, selectedKey]);

  // Load file when key changes. Reset editing by keying on selectedKey.
  const loadFile = useCallback(() => {
    pendingReloadRef.current = false;
    load(selectedKey);
  }, [selectedKey, load]);

  // Refresh asks again even after "not available": the workspace may be readable by now. Loads the
  // tab makes on its own keep the per-connection answer.
  const refreshFile = useCallback(() => {
    forgetGatewayRouteAnswer(workspaceFilesRouteKey(agentId));
    loadFile();
  }, [agentId, loadFile]);

  useEffect(() => {
    loadFile();
  }, [loadFile]);

  // Nothing typed yet, or the file now says what was typed: the edit goes on from what is on disk now.
  if (edit && content !== null && edit.base !== content && (edit.text === edit.base || edit.text === content)) {
    setEdit({ text: content, base: content });
  }
  // An open editor whose text is the file's own holds nothing to lose
  const dirty = edit !== null && edit.text !== edit.base;
  // The file is no longer what this edit was made from: the agent, or somebody else, wrote it since. A save
  // would undo that, so it waits for a decision.
  const overtaken = edit !== null && dirty && (missing || (content !== null && edit.base !== content));

  useEffect(() => {
    if (edit && dirty) writePersistedDraft(draftKind, agentId, edit);
    else clearPersistedDraft(draftKind, agentId);
  }, [agentId, dirty, draftKind, edit]);

  const showFeedback = useCallback((type: 'success' | 'error' | 'unavailable', message: string) => {
    clearTimeout(feedbackTimer.current);
    setFeedback({ type, message });
    feedbackTimer.current = setTimeout(() => setFeedback(null), 3000);
  }, []);

  const handleEdit = useCallback(() => {
    if (content === null) return;
    setEdit({ text: content, base: content });
    // Focus textarea after render
    setTimeout(() => textareaRef.current?.focus(), 50);
  }, [content, setEdit]);

  /** A save met a newer version, which is being read now. */
  const [saveAgain, setSaveAgain] = useState(false);
  // Saves over the version last read and no other: 'changed' brings the newer one, and with it the notice.
  const handleSave = useCallback(async () => {
    if (!edit) return;
    const sent = edit.text;
    let saved = sent;
    const result = await save(selectedKey, sent, (text) => {
      saved = text;
      // Also when the tab is gone by now: a draft of what is on disk would come back as an unsaved edit
      if (readDraft(agentId, selectedKey)?.text === sent) clearPersistedDraft(draftKind, agentId);
    });
    if (result === 'saved') {
      showFeedback('success', 'File saved');
      // What was typed while the save ran is an edit of its own, on top of what was saved
      setOpen((now) => (now.owner !== owner || !now.edit ? now
        : { owner, edit: now.edit.text === sent ? null : { text: now.edit.text, base: saved } }));
      return;
    }
    if (result === 'changed') setSaveAgain(true);

    if (result === 'error') {
      showFeedback('error', 'Failed to save');
    }
    // The draft stays in the editor and in storage: nothing was written
    if (result === 'unavailable') {
      showFeedback('unavailable', 'Not available on this gateway. The file was not saved.');
    }
  }, [agentId, draftKind, edit, owner, selectedKey, save, showFeedback]);

  // The file got a new version with the same text, so there is nothing to decide: save over that one.
  useEffect(() => {
    if (!saveAgain || isLoading) return;
    setSaveAgain(false);
    if (dirty && !overtaken && !error) void handleSave();
  }, [dirty, error, handleSave, isLoading, overtaken, saveAgain]);

  /** Drops the edit for what is on disk, and goes on from there. */
  const handleReload = useCallback(() => {
    setEdit(content === null ? null : { text: content, base: content });
  }, [content, setEdit]);

  const handleCancel = useCallback(() => {
    if (dirty) setDiscardFor('cancel');
    else setEdit(null);
  }, [dirty, setEdit]);

  // The picker holds the workspace files and, when the panel offers it, the Skills view
  const applySelection = useCallback((value: string) => {
    if (viewOptions.some(option => option.value === value)) {
      onViewChange?.(value);
      return;
    }
    setSelectedKey(value);
  }, [onViewChange, viewOptions]);

  const handleEditorKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!isLoading && !writeAbsent && !overtaken) void handleSave();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      // Escape closes a clean editor; with unsaved edits it leaves them in place for Cancel or Save.
      if (!dirty) handleCancel();
    }
  }, [dirty, handleCancel, handleSave, isLoading, overtaken, writeAbsent]);

  const handleCreate = useCallback(async () => {
    const label = configFileName(selectedKey);
    const template = selectedKey === 'chatPathLinks'
      ? await createSeededChatPathLinksTemplate(agentId)
      : `# ${label}\n\n`;
    const result = await save(selectedKey, template);
    if (result === 'saved') {
      showFeedback('success', 'File created');
    } else if (result === 'error') {
      showFeedback('error', 'Failed to create file');
    } else if (result === 'changed') {
      showFeedback('unavailable', `${label} has been created meanwhile. This is it.`);
    } else if (result === 'unavailable') {
      showFeedback('unavailable', 'Not available on this gateway. The file was not created.');
    }
  }, [agentId, selectedKey, save, showFeedback]);

  const selectedLabel = configFileName(selectedKey);

  // Warn before unload only while the editor holds changes (issue #9)
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  // The agent rewrote the file on disk: read it. A change to the shown file is remembered, and the file
  // is read once no request is running, so Edit never seeds from an old copy. An open edit keeps its text.
  // Each event is handled once, every one of those that land together; a later event for another file cannot
  // cancel the remembered reload.
  useEffect(() => {
    const fresh = fileChanges.filter((change) => change.sequence > lastHandledChangeRef.current);
    if (fresh.length > 0) {
      lastHandledChangeRef.current = fresh[fresh.length - 1].sequence;
      if (fresh.some((change) => change.agentId === agentId && change.path === selectedLabel)) {
        pendingReloadRef.current = true;
      }
    }
    if (!pendingReloadRef.current || isLoading) return;
    loadFile();
  }, [agentId, isLoading, fileChanges, loadFile, selectedLabel]);

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="ws-toolbar flex shrink-0 items-center gap-1 border-b border-border py-1 pl-2 pr-1">
        <div className="min-w-0 flex-1">
          <InlineSelect
            inline
            value={selectedKey}
            onChange={(value) => {
              if (value === selectedKey) return;
              if (dirty) {
                setDiscardFor({ switchTo: value });
                return;
              }
              applySelection(value);
            }}
            options={[...configFileOptions(), ...viewOptions]}
            ariaLabel="Select config file"
            triggerClassName={CONFIG_SELECT_TRIGGER_CLASS}
            menuClassName={CONFIG_SELECT_MENU_CLASS}
          />
        </div>
        {/* Off while a load runs, and while a failed load stands: the text shown may be an old copy */}
        {exists && !editing && content !== null && !writeUnavailable && !readOnly && !unavailable && (
          <button
            onClick={handleEdit}
            disabled={isLoading || readFailed || error !== null}
            className="shell-icon-button shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
            title="Edit"
            aria-label="Edit file"
          >
            <Pencil size={14} />
          </button>
        )}
        <button
          onClick={refreshFile}
          disabled={isLoading}
          className="shell-icon-button shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
          title="Refresh"
          aria-label="Refresh file"
        >
          <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Feedback toast */}
      {feedback && (
        <div className={`flex min-h-[var(--row-unit)] items-center gap-1.5 border-b border-border px-3 text-[0.8rem] ${
          feedback.type === 'success'
            ? 'text-foreground'
            : feedback.type === 'unavailable'
              ? 'text-muted-foreground'
              : 'bg-destructive/10 text-destructive'
        }`}>
          {feedback.type === 'success'
            ? <CheckCircle size={14} className="shrink-0 text-muted-foreground" />
            : feedback.type === 'unavailable'
              ? null
              : <AlertCircle size={14} className="shrink-0" />}
          {feedback.message}
        </div>
      )}

      {error && (
        <div role="alert" className="border-b border-border bg-destructive/10 px-3 py-2 text-[0.8rem] text-destructive">
          {error}
          {readFailed && <button className="ml-2 underline" disabled={isLoading} onClick={refreshFile}>Retry</button>}
        </div>
      )}

      {overtaken && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 text-[0.8rem] text-foreground">
          <AlertTriangle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1 basis-40">
            <span className="font-medium">{selectedLabel}</span>{' '}
            {missing ? 'was deleted' : edit?.base === undefined ? 'may have changed' : 'changed'} on disk since you began this edit.
          </span>
          <span className="flex gap-1.5">
            <button type="button" className={NOTICE_BUTTON_CLASS} disabled={isLoading || writeAbsent}
              title="Save your version over the one on disk" onClick={() => void handleSave()}>
              Keep mine
            </button>
            <button type="button" className={NOTICE_BUTTON_CLASS} disabled={isLoading}
              title="Replace your edits with the version on disk" onClick={handleReload}>
              {missing ? 'Discard' : 'Reload'}
            </button>
          </span>
        </div>
      )}

      <div className="ws-scroll flex-1 overflow-y-auto">
        {isLoading && !editing && !exists && !error && !unavailable && (
          <LoadingStatus label={`Loading ${selectedLabel}`} />
        )}
        {unavailable && <GatewayUnavailable what="workspace files" />}
        {missing && !isLoading && !error && !writeAbsent && !editing && (
          <div className="ws-empty px-3 py-4 text-center text-[0.8rem] text-muted-foreground">
            <p>File does not exist yet</p>
            <button
              onClick={handleCreate}
              className="cockpit-toolbar-button mt-2 cursor-pointer"
            >
              Create {selectedLabel}
            </button>
          </div>
        )}

        {exists && !editing && content !== null && (
          <pre tabIndex={0} aria-label={selectedLabel} className="ws-reader px-3 py-2 text-[0.867rem] text-foreground whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono leading-relaxed">
            {/* Keep copy/paste byte-for-byte plain text, including the Markdown markers. */}
            {selectedLabel.endsWith('.md') ? content.split(/^(#{1,6}[ \t]+.*)$/gm).map((part, index) =>
              index % 2 ? <span className="ws-heading" key={index}>{part}</span> : part
            ) : content}
          </pre>
        )}

        {edit && (
          /* The editor is an operator window: Plate ground that warms while the operator types,
             a pane in its status line, and the same footer as the memory editor */
          <div className="nerve-window-frame flex h-full flex-col">
            <div className="nerve-window flex min-h-0 flex-1 flex-col">
              <textarea
                ref={textareaRef}
                value={edit.text}
                onChange={e => setEdit({ ...edit, text: e.target.value })}
                onKeyDown={handleEditorKeyDown}
                className="w-full flex-1 resize-none whitespace-pre-wrap break-words border-0 bg-transparent px-3 py-2 font-mono text-[0.867rem] leading-relaxed text-foreground outline-none [overflow-wrap:anywhere]"
                spellCheck={false}
                wrap="soft"
                aria-label={`Edit ${selectedLabel}`}
              />
            </div>
            <WorkspaceEditorBar
              dirty={dirty}
              label={selectedLabel}
              saveDisabled={isLoading || writeAbsent || overtaken}
              onCancel={handleCancel}
              onSave={handleSave}
            />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={discardFor !== null}
        title="Unsaved changes"
        message={discardFor === 'cancel' ? 'You have unsaved changes. Discard them?' : 'You have unsaved changes. Discard and switch files?'}
        confirmLabel="Discard"
        cancelLabel={discardFor === 'cancel' ? 'Keep editing' : 'Cancel'}
        onConfirm={() => {
          setEdit(null);
          clearPersistedDraft(draftKind, agentId);
          if (discardFor !== null && discardFor !== 'cancel') applySelection(discardFor.switchTo);
          setDiscardFor(null);
        }}
        onCancel={() => setDiscardFor(null)}
        variant="danger"
      />
    </div>
  );
}
