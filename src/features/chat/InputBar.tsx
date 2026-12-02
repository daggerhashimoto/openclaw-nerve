import { useRef, useEffect, useState, useCallback, useImperativeHandle, forwardRef, useMemo } from 'react';
import { Mic, Paperclip, Camera, X, Loader2, ArrowUp, FileText, FolderOpen, Command, Square } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import type { TreeEntry } from '@/features/file-browser';
import { fetchTreeListing } from '@/features/file-browser/utils/fetchTreeListing';
import { useVoiceInput } from '@/features/voice/useVoiceInput';
import { useCoarsePointer } from '@/features/voice/useCoarsePointer';
import { useTabCompletion } from '@/hooks/useTabCompletion';
import { useInputHistory } from '@/hooks/useInputHistory';
import { useSessionContext } from '@/contexts/SessionContext';
import { useSettings } from '@/contexts/SettingsContext';
import { useGatewayAttachmentPolicy } from '@/contexts/GatewayContext';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useBackHandler } from '@/hooks/useBackHandler';
import { MAX_ATTACHMENTS } from '@/lib/constants';
import { formatWorkspacePathAddToChat, mergeAddToChatText } from './addToChat';
import type {
  FileUploadReference,
  ImageAttachment,
  GatewayUploadFile,
  OutgoingUploadPayload,
  UploadAttachmentDescriptor,
  UploadPreparationMetadata,
  UploadMode,
  SendResult,
} from './types';
import {
  checkFileAgainstPolicy,
  checkRequestAgainstPolicy,
  fileMimeType,
  fileTypeLabel,
  isImageFile,
} from './gatewayAttachments';
import {
  DEFAULT_UPLOAD_FEATURE_CONFIG,
  getDefaultUploadMode,
  getInlineAttachmentMaxBytes,
  isUploadsEnabled,
  type UploadFeatureConfig,
} from './uploadPolicy';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface InputBarProps {
  /** Sends the message. A result that says it was not sent keeps the text and the files in the composer. */
  onSend: (text: string, attachments?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload) => void | SendResult | Promise<void | SendResult>;
  isGenerating: boolean;
  onWakeWordState?: (enabled: boolean, toggle: () => void) => void;
  /** Agent name for dynamic wake phrase (e.g., "Hey Helena") */
  agentName?: string;
  /** Whether to show the compact command-palette launcher inside the composer. */
  showCommandPaletteButton?: boolean;
  /** Open the command palette from the compact composer launcher. */
  onOpenCommandPalette?: () => void;
  /** Whether back handlers in the composer should run (false while another view hides the Chat pane). */
  backEnabled?: boolean;
}

export interface InputBarHandle {
  focus: () => void;
  injectText: (text: string, mode?: 'replace' | 'append') => void;
  addWorkspacePath: (path: string, kind: 'file' | 'directory', agentId?: string) => Promise<void>;
}

type SlashCommandCategory = 'session' | 'status' | 'model' | 'subagents' | 'config' | 'tools';

interface SlashCommandOption {
  command: string;
  description: string;
  keywords: string[];
  category: SlashCommandCategory;
  argumentHint?: string;
}

const CATEGORY_LABELS: Record<SlashCommandCategory, string> = {
  session: 'Session',
  status: 'Status & Info',
  model: 'Model & Options',
  subagents: 'Subagents',
  config: 'Config',
  tools: 'Tools & Actions',
};

const CATEGORY_ORDER: Record<SlashCommandCategory, number> = {
  session: 0,
  status: 1,
  model: 2,
  subagents: 3,
  config: 4,
  tools: 5,
};

const SLASH_COMMANDS: SlashCommandOption[] = [
  // Session management
  { command: '/new', description: 'Start a new session', keywords: ['new', 'session', 'create'], category: 'session' },
  { command: '/reset', description: 'Reset the current session', keywords: ['reset', 'clear', 'fresh'], category: 'session' },
  { command: '/compact', description: 'Compact the session context', keywords: ['compact', 'context', 'memory'], category: 'session' },
  { command: '/session', description: 'Manage session-level settings', keywords: ['session', 'idle', 'max-age'], category: 'session', argumentHint: '[setting] [value]' },
  { command: '/stop', description: 'Stop the current run', keywords: ['stop', 'cancel', 'abort'], category: 'session' },

  // Status & info
  { command: '/status', description: 'Show current status', keywords: ['status', 'info', 'state'], category: 'status' },
  { command: '/help', description: 'Show available commands', keywords: ['help', 'docs', 'usage'], category: 'status' },
  { command: '/commands', description: 'List all slash commands', keywords: ['commands', 'list', 'all'], category: 'status' },
  { command: '/tools', description: 'List available runtime tools', keywords: ['tools', 'functions', 'capabilities'], category: 'status' },
  { command: '/whoami', description: 'Show your sender id', keywords: ['whoami', 'id', 'identity'], category: 'status' },
  { command: '/context', description: 'Explain how context is built', keywords: ['context', 'explain', 'prompt'], category: 'status' },
  { command: '/usage', description: 'Usage footer or cost summary', keywords: ['usage', 'tokens', 'cost'], category: 'status' },
  { command: '/tasks', description: 'List background tasks', keywords: ['tasks', 'background', 'jobs'], category: 'status' },

  // Model & options
  { command: '/model', description: 'Show or set the model', keywords: ['model', 'engine', 'llm'], category: 'model', argumentHint: '[model]' },
  { command: '/models', description: 'List model providers or models', keywords: ['models', 'providers', 'available'], category: 'model' },
  { command: '/think', description: 'Set thinking level', keywords: ['think', 'thinking', 'reasoning', 't'], category: 'model', argumentHint: '[level]' },
  { command: '/verbose', description: 'Toggle verbose mode', keywords: ['verbose', 'v', 'detail'], category: 'model' },
  { command: '/fast', description: 'Toggle fast mode', keywords: ['fast', 'speed', 'quick'], category: 'model' },
  { command: '/reasoning', description: 'Toggle reasoning visibility', keywords: ['reasoning', 'reason', 'stream'], category: 'model' },
  { command: '/elevated', description: 'Toggle elevated mode', keywords: ['elevated', 'elev', 'permissions'], category: 'model' },
  { command: '/exec', description: 'Set exec defaults', keywords: ['exec', 'sandbox', 'gateway', 'node'], category: 'model', argumentHint: '[option] [value]' },

  // Subagents & management
  { command: '/subagents', description: 'List, kill, log, spawn subagents', keywords: ['subagents', 'spawn', 'kill', 'log'], category: 'subagents' },
  { command: '/acp', description: 'Manage ACP sessions', keywords: ['acp', 'spawn', 'cancel', 'steer'], category: 'subagents', argumentHint: '[action] [id]' },
  { command: '/agents', description: 'List thread-bound agents', keywords: ['agents', 'list', 'bound'], category: 'subagents' },
  { command: '/kill', description: 'Kill a running subagent', keywords: ['kill', 'stop', 'terminate'], category: 'subagents', argumentHint: '[id]' },
  { command: '/steer', description: 'Send guidance to a running subagent', keywords: ['steer', 'tell', 'guide'], category: 'subagents', argumentHint: '[id] [message]' },
  { command: '/focus', description: 'Bind thread to a session target', keywords: ['focus', 'bind', 'target'], category: 'subagents', argumentHint: '[target]' },
  { command: '/unfocus', description: 'Remove thread binding', keywords: ['unfocus', 'unbind', 'release'], category: 'subagents' },

  // Config & management
  { command: '/config', description: 'Show or set config values', keywords: ['config', 'settings', 'get', 'set'], category: 'config', argumentHint: '[key] [value]' },
  { command: '/mcp', description: 'Show or set MCP servers', keywords: ['mcp', 'servers', 'tools'], category: 'config', argumentHint: '[server]' },
  { command: '/plugins', description: 'List, enable, or disable plugins', keywords: ['plugins', 'plugin', 'enable', 'disable'], category: 'config', argumentHint: '[action] [plugin]' },
  { command: '/debug', description: 'Set runtime debug overrides', keywords: ['debug', 'overrides', 'verbose'], category: 'config', argumentHint: '[key] [value]' },
  { command: '/approve', description: 'Approve or deny exec requests', keywords: ['approve', 'deny', 'allow'], category: 'config', argumentHint: '[id]' },
  { command: '/allowlist', description: 'List/add/remove allowlist entries', keywords: ['allowlist', 'whitelist', 'permissions'], category: 'config', argumentHint: '[action] [entry]' },
  { command: '/activation', description: 'Set group activation mode', keywords: ['activation', 'mention', 'always'], category: 'config', argumentHint: '[mode]' },
  { command: '/send', description: 'Set send policy', keywords: ['send', 'policy', 'inherit'], category: 'config', argumentHint: '[policy]' },
  { command: '/queue', description: 'Adjust queue settings', keywords: ['queue', 'debounce', 'cap', 'drop'], category: 'config', argumentHint: '[setting] [value]' },

  // Tools & actions
  { command: '/skill', description: 'Run a skill by name', keywords: ['skill', 'run', 'execute'], category: 'tools', argumentHint: '[skill]' },
  { command: '/btw', description: 'Ask side question without context change', keywords: ['btw', 'side', 'question'], category: 'tools', argumentHint: '[question]' },
  { command: '/export', description: 'Export session to HTML file', keywords: ['export', 'session', 'html'], category: 'tools' },
  { command: '/tts', description: 'Control text-to-speech', keywords: ['tts', 'voice', 'speech', 'audio'], category: 'tools', argumentHint: '[action]' },
  { command: '/bash', description: 'Run host shell commands', keywords: ['bash', 'shell', 'command'], category: 'tools', argumentHint: '[command]' },
  { command: '/restart', description: 'Restart OpenClaw', keywords: ['restart', 'reload', 'refresh'], category: 'tools' },
];

function getSlashCommandQuery(text: string, cursor: number): string | null {
  if (!text.startsWith('/')) return null;
  const commandEnd = text.search(/\s/);
  const tokenEnd = commandEnd === -1 ? text.length : commandEnd;
  if (cursor > tokenEnd) return null;
  const query = text.slice(0, cursor).trim().toLowerCase();
  return query.startsWith('/') ? query : null;
}

function filterSlashCommands(query: string | null): SlashCommandOption[] {
  if (!query) return [];
  return SLASH_COMMANDS.filter((option) => {
    if (option.command.startsWith(query)) return true;
    return option.keywords.some((keyword) => keyword.startsWith(query.slice(1)));
  });
}

function groupSlashCommands(commands: SlashCommandOption[]): Map<SlashCommandCategory, SlashCommandOption[]> {
  const grouped = new Map<SlashCommandCategory, SlashCommandOption[]>();
  for (const cmd of commands) {
    const existing = grouped.get(cmd.category) || [];
    existing.push(cmd);
    grouped.set(cmd.category, existing);
  }
  const sorted = new Map<SlashCommandCategory, SlashCommandOption[]>();
  const categories = [...grouped.keys()].sort((a, b) => CATEGORY_ORDER[a] - CATEGORY_ORDER[b]);
  for (const cat of categories) {
    sorted.set(cat, grouped.get(cat)!);
  }
  return sorted;
}

function getFlatIndexFromGrouped(grouped: Map<SlashCommandCategory, SlashCommandOption[]>, groupIndex: number, itemIndex: number): number {
  let flatIndex = 0;
  const entries = [...grouped.entries()];
  for (let i = 0; i < groupIndex; i++) {
    flatIndex += entries[i][1].length;
  }
  return flatIndex + itemIndex;
}

interface StagedAttachment {
  id: string;
  file: File;
  origin: 'upload' | 'server_path';
  mode: UploadMode;
  previewUrl?: string;
  relativePath?: string;
  /** A `gateway_attachment` from the clipboard rather than the picker or a drop. */
  fromPaste?: boolean;
  /** Why this file cannot be sent (over a Gateway limit); it stays in the composer, marked, until removed. */
  error?: string;
}

interface FileTreeResponse {
  ok: boolean;
  root?: string;
  entries?: TreeEntry[];
  workspaceInfo?: {
    isCustomWorkspace: boolean;
    rootPath: string;
  };
  error?: string;
}

interface ComposerSnapshot {
  text: string;
  stagedAttachments: StagedAttachment[];
  attachmentError: string | null;
  showAttachByPathDialog: boolean;
  pathPickerCurrentDir: string;
  pathPickerEntries: TreeEntry[];
  pathPickerSelected: TreeEntry | null;
  pathPickerError: string | null;
  pathPickerCustomRoot: boolean;
}

function createEmptyComposerSnapshot(): ComposerSnapshot {
  return {
    text: '',
    stagedAttachments: [],
    attachmentError: null,
    showAttachByPathDialog: false,
    pathPickerCurrentDir: '',
    pathPickerEntries: [],
    pathPickerSelected: null,
    pathPickerError: null,
    pathPickerCustomRoot: false,
  };
}

let persistedComposerSnapshot: ComposerSnapshot = createEmptyComposerSnapshot();

// eslint-disable-next-line react-refresh/only-export-components -- test helper export is intentional
export function resetInputBarComposerSnapshotForTests() {
  persistedComposerSnapshot = createEmptyComposerSnapshot();
}

interface CanonicalUploadReference {
  kind: 'direct_workspace_reference' | 'imported_workspace_reference';
  canonicalPath: string;
  absolutePath: string;
  uri: string;
  mimeType: string;
  sizeBytes: number;
  originalName: string;
}

interface UploadReferenceResolveResponse {
  ok: boolean;
  items?: CanonicalUploadReference[];
  error?: string;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function buildFileUriFromPath(path: string): string {
  if (path.startsWith('file://')) return path;

  const normalized = path.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  if (normalized.startsWith('/')) {
    return `file://${encodeURI(normalized)}`;
  }
  return `file:///${encodeURI(normalized)}`;
}

function inferMimeTypeFromName(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.avif': return 'image/avif';
    case '.svg': return 'image/svg+xml';
    case '.ico': return 'image/x-icon';
    case '.txt': return 'text/plain';
    case '.md': return 'text/markdown';
    case '.json': return 'application/json';
    case '.pdf': return 'application/pdf';
    default: return 'application/octet-stream';
  }
}

function createServerPathBackedFile(params: { name: string; absolutePath: string; sizeBytes?: number; mimeType?: string }): File {
  const file = new File([''], params.name, { type: params.mimeType || inferMimeTypeFromName(params.name) });

  Object.defineProperty(file, 'path', {
    configurable: true,
    value: params.absolutePath,
  });

  if (typeof params.sizeBytes === 'number') {
    Object.defineProperty(file, 'size', {
      configurable: true,
      value: params.sizeBytes,
    });
  }

  return file;
}

function revokeAttachmentPreview(previewUrl?: string) {
  if (previewUrl?.startsWith('blob:')) {
    URL.revokeObjectURL(previewUrl);
  }
}

function resolveFileReference(file: File): FileUploadReference {
  const fileWithPath = file as File & { path?: string; webkitRelativePath?: string };
  const maybePath = fileWithPath.path || fileWithPath.webkitRelativePath;
  if (!maybePath) {
    throw new Error(`"${file.name}" does not expose a local path for file-reference mode.`);
  }

  const path = maybePath.startsWith('file://')
    ? decodeURI(maybePath.replace(/^file:\/\//, ''))
    : maybePath;

  return {
    kind: 'local_path',
    path,
    uri: buildFileUriFromPath(path),
  };
}

function hasResolvableLocalPath(file: File): boolean {
  const fileWithPath = file as File & { path?: string; webkitRelativePath?: string };
  return Boolean(fileWithPath.path || fileWithPath.webkitRelativePath);
}

async function importBrowserUploadsToCanonicalReferences(files: File[]): Promise<CanonicalUploadReference[]> {
  const formData = new FormData();
  files.forEach((file) => formData.append('files', file, file.name));

  const response = await fetch('/api/upload-reference/resolve', {
    method: 'POST',
    body: formData,
  });

  // The server's body limit answers 413 with plain text, so there is no JSON to read an error from
  if (response.status === 413) {
    throw new Error(`"${files[0].name}" is too large to upload (about 13 MB per file).`);
  }

  const payload = await response.json().catch(() => null) as UploadReferenceResolveResponse | null;
  if (!response.ok || payload?.ok !== true || !Array.isArray(payload.items)) {
    throw new Error(payload?.error || 'Failed to import browser uploads.');
  }

  return payload.items;
}

async function resolveWorkspacePathToCanonicalReference(
  targetPath: string,
  agentId?: string,
): Promise<CanonicalUploadReference> {
  const response = await fetch('/api/upload-reference/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: targetPath, ...(agentId ? { agentId } : {}) }),
  });

  const payload = await response.json().catch(() => null) as UploadReferenceResolveResponse | null;
  const item = Array.isArray(payload?.items) ? payload.items[0] : null;
  if (!response.ok || payload?.ok !== true || !item) {
    throw new Error(payload?.error || 'Failed to resolve selected workspace path.');
  }

  return item;
}

/** Chat input bar with file attachments, voice input, and model effort selector. */
export const InputBar = forwardRef<InputBarHandle, InputBarProps>(function InputBar({
  onSend,
  isGenerating,
  onWakeWordState,
  agentName = 'Agent',
  showCommandPaletteButton = false,
  onOpenCommandPalette,
  backEnabled = true,
}, ref) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const deferredResizeFrameRef = useRef<number | null>(null);
  const deferredResizeSettledFrameRef = useRef<number | null>(null);
  const focusRingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set from the moment a send starts until onSend answers. A ref, not state, so a
  // second Enter in the same frame (before React re-renders) sees it too.
  const sendInFlightRef = useRef(false);
  const [draftText, setDraftText] = useState(() => persistedComposerSnapshot.text);
  const [stagedAttachments, setStagedAttachments] = useState<StagedAttachment[]>(() => persistedComposerSnapshot.stagedAttachments);
  const [uploadConfig, setUploadConfig] = useState<UploadFeatureConfig>(DEFAULT_UPLOAD_FEATURE_CONFIG);
  const [attachmentError, setAttachmentError] = useState<string | null>(() => persistedComposerSnapshot.attachmentError);
  const [offlineSendBlocked, setOfflineSendBlocked] = useState(false);
  // Count, not a boolean: a second picker/paste can start while the first upload is in flight.
  const [stagingUploadCount, setStagingUploadCount] = useState(0);
  const isStagingAttachments = stagingUploadCount > 0;
  const online = useOnlineStatus();
  const [isDragging, setIsDragging] = useState(false);
  const [isPreparingInline, setIsPreparingInline] = useState(false);
  const [showAttachByPathDialog, setShowAttachByPathDialog] = useState(() => persistedComposerSnapshot.showAttachByPathDialog);
  const [pathPickerCurrentDir, setPathPickerCurrentDir] = useState(() => persistedComposerSnapshot.pathPickerCurrentDir);
  const [pathPickerEntries, setPathPickerEntries] = useState<TreeEntry[]>(() => persistedComposerSnapshot.pathPickerEntries);
  const [pathPickerSelected, setPathPickerSelected] = useState<TreeEntry | null>(() => persistedComposerSnapshot.pathPickerSelected);
  const [pathPickerLoading, setPathPickerLoading] = useState(false);
  const [pathPickerError, setPathPickerError] = useState<string | null>(() => persistedComposerSnapshot.pathPickerError);
  const [pathPickerCustomRoot, setPathPickerCustomRoot] = useState(() => persistedComposerSnapshot.pathPickerCustomRoot);
  const [sendPulse, setSendPulse] = useState(false);
  const [sendError, setSendError] = useState(false);
  const [slashCommandQuery, setSlashCommandQuery] = useState<string | null>(null);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const slashOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const uploadsEnabled = isUploadsEnabled(uploadConfig);
  const attachByPathEnabled = uploadConfig.fileReferenceEnabled;
  // A Gateway that advertised attachment limits takes any file in `chat.send` itself; images
  // and a Gateway that says nothing keep the staged-file path.
  const attachmentPolicy = useGatewayAttachmentPolicy();
  const gatewayFilesEnabled = attachmentPolicy !== null && uploadConfig.inlineEnabled;

  // Persistent command history (terminal-style up/down navigation)
  const inputHistory = useInputHistory();

  // Tab completion for session names
  const { sessions, agentName: ctxAgentName, currentSession } = useSessionContext();
  // The room the operator is in now, read after a send answers: the composer is not keyed by room
  const currentSessionRef = useRef(currentSession);
  useEffect(() => {
    currentSessionRef.current = currentSession;
  }, [currentSession]);
  const { liveTranscriptionPreview, sttInputMode, sttProvider } = useSettings();
  const getSessionLabels = useMemo(() => {
    // Build a closure that returns current session labels
    const labels = sessions.map((s) => {
      const sessionKey = s.sessionKey || s.key || s.id || '';
      return (
        s.label ||
        (sessionKey === 'agent:main:main'
          ? `${ctxAgentName} (main)`
          : sessionKey.split(':').pop()?.slice(0, 10) || sessionKey)
      );
    });
    return () => labels;
  }, [sessions, ctxAgentName]);

  const { handleKeyDown: handleTabKey, reset: resetTabCompletion } = useTabCompletion(getSessionLabels, inputRef);

  const slashSuggestions = useMemo(
    () => filterSlashCommands(slashCommandQuery),
    [slashCommandQuery],
  );

  const groupedSlashSuggestions = useMemo(
    () => groupSlashCommands(slashSuggestions),
    [slashSuggestions],
  );

  const isSlashMenuOpen = slashSuggestions.length > 0 && slashCommandQuery !== dismissedSlashQuery;

  useEffect(() => {
    slashOptionRefs.current.length = slashSuggestions.length;
  }, [slashSuggestions.length]);


  const resizeInput = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  }, []);

  const focusInput = useCallback(() => {
    inputRef.current?.focus();
    // Add brief highlight animation
    inputRef.current?.classList.add('ring-1', 'ring-ring');
    if (focusRingTimerRef.current !== null) {
      clearTimeout(focusRingTimerRef.current);
    }
    focusRingTimerRef.current = setTimeout(() => {
      focusRingTimerRef.current = null;
      inputRef.current?.classList.remove('ring-1', 'ring-ring');
    }, 500);
  }, []);

  const scheduleDeferredResize = useCallback(() => {
    if (deferredResizeFrameRef.current !== null) {
      cancelAnimationFrame(deferredResizeFrameRef.current);
    }
    if (deferredResizeSettledFrameRef.current !== null) {
      cancelAnimationFrame(deferredResizeSettledFrameRef.current);
    }

    deferredResizeFrameRef.current = requestAnimationFrame(() => {
      resizeInput();
      deferredResizeSettledFrameRef.current = requestAnimationFrame(() => {
        resizeInput();
        const input = inputRef.current;
        if (!input) return;
        input.setSelectionRange(input.value.length, input.value.length);
      });
    });
  }, [resizeInput]);

  useEffect(() => () => {
    if (deferredResizeFrameRef.current !== null) {
      cancelAnimationFrame(deferredResizeFrameRef.current);
    }
    if (deferredResizeSettledFrameRef.current !== null) {
      cancelAnimationFrame(deferredResizeSettledFrameRef.current);
    }
    if (focusRingTimerRef.current !== null) {
      clearTimeout(focusRingTimerRef.current);
      focusRingTimerRef.current = null;
    }
    if (sendPulseTimerRef.current !== null) {
      clearTimeout(sendPulseTimerRef.current);
      sendPulseTimerRef.current = null;
    }
    if (sendErrorTimerRef.current !== null) {
      clearTimeout(sendErrorTimerRef.current);
      sendErrorTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    persistedComposerSnapshot = {
      text: draftText,
      stagedAttachments,
      attachmentError,
      showAttachByPathDialog,
      pathPickerCurrentDir,
      pathPickerEntries,
      pathPickerSelected,
      pathPickerError,
      pathPickerCustomRoot,
    };
  }, [
    attachmentError,
    draftText,
    pathPickerCurrentDir,
    pathPickerCustomRoot,
    pathPickerEntries,
    pathPickerError,
    pathPickerSelected,
    showAttachByPathDialog,
    stagedAttachments,
  ]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    if (input.value !== draftText) {
      input.value = draftText;
    }
    resizeInput();
  }, [draftText, resizeInput]);

  useEffect(() => {
    const controller = new AbortController();

    fetch('/api/upload-config', { signal: controller.signal })
      .then((r) => (r.ok ? r.json().catch(() => null) : null))
      .then((data) => {
        if (controller.signal.aborted || !data) return;
        const nextConfig: UploadFeatureConfig = {
          twoModeEnabled: Boolean(data.twoModeEnabled),
          inlineEnabled: Boolean(data.inlineEnabled),
          fileReferenceEnabled: Boolean(data.fileReferenceEnabled),
          inlineAttachmentMaxMb:
            typeof data.inlineAttachmentMaxMb === 'number' && data.inlineAttachmentMaxMb > 0
              ? data.inlineAttachmentMaxMb
              : DEFAULT_UPLOAD_FEATURE_CONFIG.inlineAttachmentMaxMb,
        };
        setUploadConfig(nextConfig);
      })
      .catch((err) => {
        if ((err as DOMException)?.name === 'AbortError') return;
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (uploadsEnabled) return;
    if (stagedAttachments.length > 0) {
      stagedAttachments.forEach((item) => {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      });
      setStagedAttachments([]);
    }
  }, [uploadsEnabled, stagedAttachments]);

  const syncSlashStateFromInput = useCallback((input: HTMLTextAreaElement) => {
    const nextQuery = getSlashCommandQuery(input.value, input.selectionStart ?? input.value.length);
    setSlashCommandQuery(nextQuery);
    if (nextQuery === null) setDismissedSlashQuery(null);
    setSelectedSlashIndex(0);
  }, []);

  const injectComposerText = useCallback((text: string, mode: 'replace' | 'append' = 'append') => {
    const input = inputRef.current;
    if (!input) return;

    input.value = mode === 'append'
      ? mergeAddToChatText(input.value, text)
      : text;
    setDraftText(input.value);
    syncSlashStateFromInput(input);
    resizeInput();
    focusInput();
    scheduleDeferredResize();
    input.setSelectionRange(input.value.length, input.value.length);
    resetTabCompletion();
  }, [focusInput, resetTabCompletion, resizeInput, scheduleDeferredResize, syncSlashStateFromInput]);

  // Fetch current language for voice phrase matching
  const [voiceLang, setVoiceLang] = useState('en');
  const [voicePhrasesVersion, setVoicePhrasesVersion] = useState(0);

  useEffect(() => {
    let currentController: AbortController | null = null;

    const fetchLang = () => {
      currentController?.abort();
      const controller = new AbortController();
      currentController = controller;

      fetch('/api/language', { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!controller.signal.aborted && data?.language) {
            setVoiceLang(data.language);
          }
        })
        .catch((err) => {
          if ((err as DOMException)?.name === 'AbortError') return;
        });
    };

    const handlePhrasesChanged = () => {
      setVoicePhrasesVersion((v) => v + 1);
    };

    fetchLang();
    // Listen for language changes from settings
    window.addEventListener('nerve:language-changed', fetchLang);
    window.addEventListener('nerve:voice-phrases-changed', handlePhrasesChanged);
    return () => {
      window.removeEventListener('nerve:language-changed', fetchLang);
      window.removeEventListener('nerve:voice-phrases-changed', handlePhrasesChanged);
      currentController?.abort();
    };
  }, []);

  const effectiveSttInputMode = sttProvider === 'openai' ? 'local' : sttInputMode;

  // Voice never writes into the textarea: the box only ever holds the typed draft.
  // A finished transcription goes out as its own message straight through onSend
  // (not handleSend, which reads the draft and staged attachments), so the draft,
  // attachments, history and slash state stay exactly as the user left them.
  const { voiceState, isStarting: voiceIsStarting, interimTranscript, startRecording, stopAndTranscribe, discardRecording, wakeWordEnabled, toggleWakeWord, error: voiceError, clearError: clearVoiceError } = useVoiceInput((text) => {
    void onSend('[voice] ' + text);
  }, agentName, voiceLang, voicePhrasesVersion, effectiveSttInputMode);

  // Phones and tablets have no Left-Shift key, so expose a visible mic control there.
  const showVoiceControls = useCoarsePointer();

  // While voice records, the draft is locked: read-only, and neither Enter nor Send
  // can send it. Transcribing leaves it free: the voice message goes out on its own
  // and never touches the draft, and a stalled transcription must not hold it.
  const isRecording = voiceState === 'recording';
  const showSlashMenu = isSlashMenuOpen && !isRecording;
  // Back mirrors Escape: dismiss the menu without touching the draft or the view.
  const dismissSlashMenu = useCallback(() => {
    setDismissedSlashQuery(slashCommandQuery);
    setSelectedSlashIndex(0);
  }, [slashCommandQuery]);
  useBackHandler(showSlashMenu && backEnabled, dismissSlashMenu);
  // Mobile users get the interim transcript even with the desktop-only preview preference off.
  const voicePreviewText = (liveTranscriptionPreview || showVoiceControls) && isRecording ? interimTranscript : '';

  const handleVoiceButton = useCallback(() => {
    if (voiceIsStarting) return;
    if (voiceState === 'recording') {
      stopAndTranscribe();
      return;
    }
    if (voiceState === 'idle' || voiceState === 'listening') {
      void startRecording();
    }
  }, [startRecording, stopAndTranscribe, voiceIsStarting, voiceState]);

  const voiceButtonLabel = voiceIsStarting
    ? 'Requesting microphone access'
    : voiceState === 'transcribing'
      ? 'Transcribing voice input'
      : voiceState === 'recording'
        ? 'Stop voice input and send'
        : 'Start voice input';

  // Keep the selected slash command in view, also when the menu comes back after recording
  useEffect(() => {
    if (!showSlashMenu) return;

    const menu = slashMenuRef.current;
    const option = slashOptionRefs.current[selectedSlashIndex];
    if (!menu || !option) return;

    const menuRect = menu.getBoundingClientRect();
    const optionRect = option.getBoundingClientRect();

    if (optionRect.top < menuRect.top) {
      menu.scrollTop -= menuRect.top - optionRect.top;
    } else if (optionRect.bottom > menuRect.bottom) {
      menu.scrollTop += optionRect.bottom - menuRect.bottom;
    }
  }, [showSlashMenu, selectedSlashIndex, slashSuggestions.length]);

  // Keep the newest words of a long live preview in view once its height cap is reached.
  const voicePreviewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const preview = voicePreviewRef.current;
    if (preview) preview.scrollTop = preview.scrollHeight;
  }, [voicePreviewText]);

  const processFiles = useCallback(async (files: FileList | File[], options: { fromPaste?: boolean } = {}) => {
    const selected = Array.from(files);
    if (selected.length === 0) return;
    setAttachmentError(null);

    if (!uploadsEnabled) {
      setAttachmentError('Uploads are disabled by configuration.');
      return;
    }

    const availableSlots = MAX_ATTACHMENTS - stagedAttachments.length;
    if (availableSlots <= 0) {
      setAttachmentError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }

    const filesToStage = selected.slice(0, availableSlots);
    if (selected.length > availableSlots) {
      setAttachmentError(`Only ${MAX_ATTACHMENTS} files are allowed per message.`);
    }

    const inlineCapBytes = getInlineAttachmentMaxBytes(uploadConfig);
    const accepted: File[] = [];
    const gatewayFiles: File[] = [];
    let firstError: string | null = null;

    for (const file of filesToStage) {
      const defaultMode = getDefaultUploadMode(file, uploadConfig);
      if (!defaultMode) {
        firstError ||= 'Uploads are disabled by configuration.';
        continue;
      }

      if (!uploadConfig.inlineEnabled) {
        firstError ||= 'Browser uploads are disabled by configuration. Enable uploads or browse by path.';
        continue;
      }

      // With the Gateway's limits known a file that is not an image goes in the message itself,
      // checked against those limits; the staged-file cap below is for the older path.
      if (attachmentPolicy && !isImageFile(file)) {
        gatewayFiles.push(file);
        continue;
      }

      if (!file.type.startsWith('image/') && file.size > inlineCapBytes) {
        const maxMb = Number.isInteger(uploadConfig.inlineAttachmentMaxMb)
          ? String(uploadConfig.inlineAttachmentMaxMb)
          : uploadConfig.inlineAttachmentMaxMb.toFixed(1);
        firstError ||= `"${file.name}" is too large to send as a browser upload (${maxMb}MB max inline). Choose a smaller file or browse by path.`;
        continue;
      }

      accepted.push(file);
    }

    // Each staged file by the file it came from, so the composer lists them in the order they were picked
    const stagedByFile = new Map<File, StagedAttachment>();

    if (gatewayFiles.length > 0 && attachmentPolicy) {
      const textBytes = new TextEncoder().encode(inputRef.current?.value ?? '').length;
      const okSizes = stagedAttachments
        .filter((item) => item.mode === 'gateway_attachment' && !item.error)
        .map((item) => item.file.size);
      for (const file of gatewayFiles) {
        // The file is checked alone, then with the files already in the composer
        const error = checkFileAgainstPolicy(file, attachmentPolicy)
          ?? checkRequestAgainstPolicy([...okSizes, file.size], textBytes, attachmentPolicy);
        if (!error) okSizes.push(file.size);
        else firstError ||= error;
        stagedByFile.set(file, {
          id: crypto.randomUUID ? crypto.randomUUID() : `att-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          file,
          origin: 'upload',
          mode: 'gateway_attachment',
          ...(options.fromPaste ? { fromPaste: true } : {}),
          ...(error ? { error } : {}),
        });
      }
    }

    if (accepted.length > 0) {
      setStagingUploadCount((count) => count + 1);
      try {
        // One request per file: together the photos of a pick can pass the server's body limit, alone each one stays under it
        const results = await Promise.allSettled(
          accepted.map((file) => importBrowserUploadsToCanonicalReferences([file])),
        );
        const failures: string[] = [];
        results.forEach((result, index) => {
          const sourceFile = accepted[index];
          if (result.status === 'rejected') {
            const reason = result.reason instanceof Error ? result.reason.message : 'Failed to stage browser uploads.';
            // The 413 message already names its file; any other reason gets the file's name in front
            failures.push(reason.startsWith(`"${sourceFile.name}"`) ? reason : `"${sourceFile.name}" was not uploaded: ${reason}`);
            return;
          }
          const artifact = result.value[0];
          const mimeType = artifact.mimeType || sourceFile.type || 'application/octet-stream';
          const stagedFile = createServerPathBackedFile({
            name: sourceFile.name || artifact.originalName,
            absolutePath: artifact.absolutePath,
            sizeBytes: artifact.sizeBytes,
            mimeType,
          });

          stagedByFile.set(sourceFile, {
            id: crypto.randomUUID ? crypto.randomUUID() : `att-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            file: stagedFile,
            origin: 'upload' as const,
            mode: 'file_reference' as const,
            previewUrl: mimeType.startsWith('image/') ? URL.createObjectURL(sourceFile) : undefined,
            relativePath: artifact.canonicalPath,
          });
        });
        if (failures.length > 0) firstError = [firstError, ...failures].filter(Boolean).join(' ');
      } catch (error) {
        firstError ||= error instanceof Error ? error.message : 'Failed to stage browser uploads.';
      } finally {
        setStagingUploadCount((count) => Math.max(0, count - 1));
      }
    }

    const next = filesToStage.flatMap((file) => stagedByFile.get(file) ?? []);
    if (next.length > 0) setStagedAttachments((prev) => [...prev, ...next]);

    if (firstError) {
      setAttachmentError(firstError);
    }
  }, [stagedAttachments, uploadConfig, uploadsEnabled, attachmentPolicy]);

  // Drag & drop handlers (exposed via className on parent)
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer.files.length > 0) processFiles(e.dataTransfer.files);
  }, [processFiles]);

  // Paste images: use ref to avoid re-registering on every stagedAttachments change
  const processFilesRef = useRef(processFiles);
  useEffect(() => {
    processFilesRef.current = processFiles;
  }, [processFiles]);

  // Any file on the clipboard is an attachment when the Gateway takes files; otherwise only images are
  const pasteAnyFileRef = useRef(gatewayFilesEnabled);
  useEffect(() => {
    pasteAnyFileRef.current = gatewayFilesEnabled;
  }, [gatewayFilesEnabled]);

  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      // Another field of the page (a search box, an editor) keeps its own paste
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        target !== inputRef.current &&
        (target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
      ) return;
      // Cells from Excel or Numbers, or a slide, carry their text next to a picture of it: the text is what was copied.
      // The exception is Finder, which puts a copied file's name as text next to the file: that is a file paste.
      let hasText = false;
      const fileNames: string[] = [];
      for (let i = 0; i < items.length; i++) {
        if (items[i].kind === 'string' && items[i].type === 'text/plain') hasText = true;
        else if (items[i].kind === 'file') {
          const name = items[i].getAsFile()?.name;
          if (name) fileNames.push(name);
        }
      }
      if (hasText) {
        const lines = (e.clipboardData?.getData('text/plain') ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        if (!lines.every((line) => fileNames.includes(line))) return;
      }
      const pasted: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const wanted = pasteAnyFileRef.current ? item.kind === 'file' : item.type.startsWith('image/');
        if (!wanted) continue;
        const file = item.getAsFile();
        if (file) pasted.push(file);
      }
      if (pasted.length > 0) {
        e.preventDefault();
        processFilesRef.current(pasted, { fromPaste: true });
      }
    };
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, []);

  const removeStagedAttachment = useCallback((id: string) => {
    setStagedAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      revokeAttachmentPreview(target?.previewUrl);
      return prev.filter((item) => item.id !== id);
    });
    setAttachmentError(null);
  }, []);

  // Only what a send carried leaves the composer; a file staged while it was going out stays.
  const clearSentAttachments = useCallback((sentIds: ReadonlySet<string>) => {
    setStagedAttachments((prev) => {
      prev.forEach((item) => {
        if (sentIds.has(item.id)) revokeAttachmentPreview(item.previewUrl);
      });
      return prev.filter((item) => !sentIds.has(item.id));
    });
  }, []);

  const stageWorkspaceFileReference = useCallback(async (path: string, agentId?: string) => {
    if (!attachByPathEnabled) {
      setAttachmentError('Workspace path attachments are disabled by configuration.');
      return;
    }

    const availableSlots = MAX_ATTACHMENTS - stagedAttachments.length;
    if (availableSlots <= 0) {
      setAttachmentError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }

    setAttachmentError(null);
    const reference = await resolveWorkspacePathToCanonicalReference(path, agentId);
    const mimeType = reference.mimeType || inferMimeTypeFromName(reference.originalName || path);
    const syntheticFile = createServerPathBackedFile({
      name: reference.originalName,
      absolutePath: reference.absolutePath,
      sizeBytes: reference.sizeBytes,
      mimeType,
    });
    const previewUrl = mimeType.startsWith('image/')
      ? `/api/files/raw?path=${encodeURIComponent(reference.canonicalPath)}`
      : undefined;

    setStagedAttachments((prev) => ([...prev, {
      id: crypto.randomUUID ? crypto.randomUUID() : `att-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      file: syntheticFile,
      origin: 'server_path',
      mode: 'file_reference',
      previewUrl,
      relativePath: reference.canonicalPath,
    }]));
    focusInput();
  }, [attachByPathEnabled, focusInput, stagedAttachments.length]);

  // Expose focus/add-to-chat methods to parent
  useImperativeHandle(ref, () => ({
    focus: focusInput,
    injectText: injectComposerText,
    addWorkspacePath: async (path: string, kind: 'file' | 'directory', agentId?: string) => {
      if (kind === 'directory') {
        injectComposerText(formatWorkspacePathAddToChat({
          source: 'Workspace',
          kind,
          path,
        }), 'append');
        return;
      }

      await stageWorkspaceFileReference(path, agentId);
    },
  }), [focusInput, injectComposerText, stageWorkspaceFileReference]);

  const loadPathPickerDirectory = useCallback(async (dirPath: string) => {
    setPathPickerLoading(true);
    setPathPickerError(null);
    try {
      const query = dirPath ? `?path=${encodeURIComponent(dirPath)}&depth=1` : '?depth=1';
      const { response, payload } = await fetchTreeListing<FileTreeResponse>(`/api/files/tree${query}`);
      if (!response.ok || !payload?.ok || !Array.isArray(payload.entries) || !payload.workspaceInfo?.rootPath) {
        throw new Error(payload?.error || 'Failed to load workspace files.');
      }

      setPathPickerEntries(payload.entries);
      setPathPickerCurrentDir(payload.root === '.' ? '' : (payload.root || dirPath));
      setPathPickerSelected(null);
      setPathPickerCustomRoot(Boolean(payload.workspaceInfo.isCustomWorkspace));
    } catch (error) {
      setPathPickerError(error instanceof Error ? error.message : 'Failed to load workspace files.');
      setPathPickerEntries([]);
      setPathPickerSelected(null);
    } finally {
      setPathPickerLoading(false);
    }
  }, []);

  const attachSelectedServerPath = useCallback(async () => {
    if (!pathPickerSelected || pathPickerSelected.type !== 'file') return;

    try {
      await stageWorkspaceFileReference(pathPickerSelected.path);
      setShowAttachByPathDialog(false);
    } catch (error) {
      setPathPickerError(error instanceof Error ? error.message : 'Failed to resolve selected workspace path.');
    }
  }, [pathPickerSelected, stageWorkspaceFileReference]);

  useEffect(() => {
    if (!showAttachByPathDialog) return;
    void loadPathPickerDirectory(pathPickerCurrentDir);
  }, [loadPathPickerDirectory, pathPickerCurrentDir, showAttachByPathDialog]);

  // Report wake word state to parent
  useEffect(() => {
    onWakeWordState?.(wakeWordEnabled, toggleWakeWord);
  }, [wakeWordEnabled, toggleWakeWord, onWakeWordState]);

  const buildFileReferenceDescriptor = useCallback(async (
    item: StagedAttachment,
    preparation?: UploadPreparationMetadata,
  ): Promise<UploadAttachmentDescriptor> => ({
    id: item.id,
    origin: item.origin,
    mode: 'file_reference',
    name: item.file.name,
    mimeType: item.file.type || 'application/octet-stream',
    sizeBytes: item.file.size,
    reference: resolveFileReference(item.file),
    preparation,
    policy: {
      forwardToSubagents: true,
    },
  }), []);

  const handleSend = useCallback(async () => {
    // The draft is locked while voice records; a voice send goes
    // straight to onSend and never through here.
    if (isRecording) return;
    // A picker/paste/camera upload has not reached the composer yet. Sending now
    // would omit it; wait for processFiles to stage it.
    if (isStagingAttachments) return;
    // The last send is still going out (files being read, `chat.send` not answered).
    // Its files stay in the composer until it answers, so sending now would send
    // them again as a second message.
    if (sendInFlightRef.current) return;
    const text = inputRef.current?.value.trim();
    if (!text && stagedAttachments.length === 0) {
      // Shake on empty send attempt
      setSendError(true);
      if (sendErrorTimerRef.current !== null) {
        clearTimeout(sendErrorTimerRef.current);
      }
      sendErrorTimerRef.current = setTimeout(() => {
        sendErrorTimerRef.current = null;
        setSendError(false);
      }, 400);
      return;
    }

    // A message is never queued and then shown as sent. Offline, keep the draft and
    // attachments exactly where they are and say plainly that nothing went out.
    if (!online) {
      setOfflineSendBlocked(true);
      return;
    }
    setOfflineSendBlocked(false);

    // A file the Gateway would refuse stays marked in the composer; nothing is sent until it is removed
    const gatewayItems = stagedAttachments.filter((item) => item.mode === 'gateway_attachment');
    if (gatewayItems.some((item) => item.error)) {
      setAttachmentError('Remove the attachments marked in red, then send again.');
      return;
    }
    if (gatewayItems.length > 0 && attachmentPolicy) {
      const requestError = checkRequestAgainstPolicy(
        gatewayItems.map((item) => item.file.size),
        new TextEncoder().encode(text ?? '').length,
        attachmentPolicy,
      );
      if (requestError) {
        setAttachmentError(requestError);
        return;
      }
    }

    // Add to persistent command history (deduplication handled by hook)
    if (text) inputHistory.addToHistory(text);

    sendInFlightRef.current = true;
    setIsPreparingInline(true);
    const sentIds = new Set(stagedAttachments.map((item) => item.id));
    try {
      const descriptors: UploadAttachmentDescriptor[] = [];
      const gatewayFiles: GatewayUploadFile[] = [];

      for (const item of stagedAttachments) {
        if (item.mode === 'gateway_attachment') {
          descriptors.push({
            id: item.id,
            origin: 'upload',
            mode: 'gateway_attachment',
            name: item.file.name,
            mimeType: fileMimeType(item.file),
            sizeBytes: item.file.size,
            policy: { forwardToSubagents: false },
          });
          gatewayFiles.push({ descriptorId: item.id, file: item.file, origin: item.fromPaste ? 'paste' : 'file' });
          continue;
        }
        const descriptor = await buildFileReferenceDescriptor(item, {
          sourceMode: 'file_reference',
          finalMode: 'file_reference',
          outcome: 'file_reference_ready',
          reason: 'Sent as file reference.',
          originalMimeType: item.file.type || 'application/octet-stream',
          originalSizeBytes: item.file.size,
          localPathAvailable: hasResolvableLocalPath(item.file),
        });
        descriptors.push(descriptor);
      }

      const uploadPayload: OutgoingUploadPayload | undefined = descriptors.length > 0
        ? {
          descriptors,
          manifest: {
            enabled: true,
            exposeInlineBase64ToAgent: false,
            allowSubagentForwarding: true,
          },
          ...(gatewayFiles.length > 0 ? { gatewayFiles } : {}),
        }
        : undefined;

      // Trigger pulse animation on successful send
      setSendPulse(true);
      if (sendPulseTimerRef.current !== null) {
        clearTimeout(sendPulseTimerRef.current);
      }
      sendPulseTimerRef.current = setTimeout(() => {
        sendPulseTimerRef.current = null;
        setSendPulse(false);
      }, 400);

      const input = inputRef.current;
      if (input) {
        input.value = '';
        input.style.height = 'auto';
      }
      setDraftText('');
      setSlashCommandQuery(null);
      setDismissedSlashQuery(null);
      setSelectedSlashIndex(0);

      const sendRoom = currentSessionRef.current;
      const sent = await onSend(text || '', undefined, uploadPayload);
      // The Gateway refused the message: bring the draft back with its files, and say why. A
      // composer the operator has taken to another room is not given the first room's draft.
      if (sent && sent.ok === false && currentSessionRef.current === sendRoom) {
        if (input) {
          // What the operator typed while the send was out stays, after the message that came back
          const typed = input.value.trim() ? input.value : '';
          input.value = [text, typed].filter(Boolean).join('\n\n');
          input.setSelectionRange(input.value.length, input.value.length);
          setDraftText(input.value);
          resizeInput();
        }
        setAttachmentError(`The Gateway did not take this message: ${sent.error}`);
        return;
      }
      clearSentAttachments(sentIds);
      setAttachmentError(null);
      clearVoiceError();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to prepare attachment payload.';
      if (message.includes('does not expose a local path')) {
        setAttachmentError(`${message} Choose inline mode when available or attach from a local workspace path.`);
      } else {
        setAttachmentError(message);
      }
    } finally {
      sendInFlightRef.current = false;
      setIsPreparingInline(false);
    }
  }, [
    isRecording,
    isStagingAttachments,
    stagedAttachments,
    attachmentPolicy,
    inputHistory,
    online,
    buildFileReferenceDescriptor,
    onSend,
    clearSentAttachments,
    clearVoiceError,
    resizeInput,
  ]);

  const applySlashCommand = useCallback((option: SlashCommandOption) => {
    const input = inputRef.current;
    if (!input) return;
    input.value = `${option.command} `;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    setDraftText(input.value);
    setSlashCommandQuery(null);
    setDismissedSlashQuery(null);
    setSelectedSlashIndex(0);
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // IME composition guard: during active CJK composition the browser may
    // fire keydown for Enter/Escape/etc.  Let the IME handle them – acting
    // on these events causes ghost messages (issue #65).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    // Locked while voice records: Enter must not send the draft,
    // and the slash menu, tab completion and history recall must not rewrite it.
    // Everything else (caret keys, copy) stays native, and the left-Shift voice
    // shortcuts are window listeners, so nothing here stops them.
    if (isRecording) {
      if (e.key === 'Enter') e.preventDefault();
      return;
    }

    // Slash command menu keyboard handling
    if (isSlashMenuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedSlashIndex((index) => (index + 1) % slashSuggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedSlashIndex((index) => (index - 1 + slashSuggestions.length) % slashSuggestions.length);
        return;
      }
      // Only autocomplete on plain Enter/Tab (no modifiers) to preserve send shortcuts
      if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) || (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.shiftKey)) {
        e.preventDefault();
        applySlashCommand(slashSuggestions[selectedSlashIndex]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissSlashMenu();
        return;
      }
    }

    // Tab completion for session names (Tab cycles, Escape cancels)
    if (e.key === 'Tab' || e.key === 'Escape') {
      const consumed = handleTabKey(e as React.KeyboardEvent<HTMLTextAreaElement>);
      if (consumed) return;
    }

    // Escape leaves history navigation and puts back the draft that was there before it
    if (e.key === 'Escape' && inputHistory.isNavigating()) {
      e.preventDefault();
      const draft = inputHistory.reset();
      const input = inputRef.current;
      if (input) {
        input.value = draft;
        syncSlashStateFromInput(input);
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 160) + 'px';
        input.setSelectionRange(draft.length, draft.length);
      }
      setDraftText(draft);
      return;
    }

    // Cmd+Enter or Ctrl+Enter to send (works even with Shift held)
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void handleSend();
      return;
    }
    // Plain Enter sends (Shift+Enter for newline)
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
      return;
    }

    // Up arrow history behavior for single-line inputs:
    // 1) caret not at start -> move caret to start
    // 2) caret already at start -> load older history entry
    // Multi-line input keeps native ArrowUp behavior.
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      const input = inputRef.current;
      if (!input) return;

      const isAtStart = input.selectionStart === 0 && input.selectionEnd === 0;
      const isSingleLine = !input.value.includes('\n');

      if (!isSingleLine) return;

      if (!isAtStart) {
        e.preventDefault();
        input.setSelectionRange(0, 0);
        return;
      }

      const entry = inputHistory.navigateUp(input.value);
      if (entry !== null) {
        e.preventDefault();
        input.value = entry;
        setDraftText(entry);
        syncSlashStateFromInput(input);
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 160) + 'px';
        input.setSelectionRange(input.value.length, input.value.length);
      }
      return;
    }
    // Down arrow: navigate to newer history or back to draft
    if (e.key === 'ArrowDown' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      if (inputHistory.isNavigating()) {
        const input = inputRef.current;
        if (!input) return;
        e.preventDefault();

        const entry = inputHistory.navigateDown();
        if (entry !== null) {
          input.value = entry;
          setDraftText(entry);
        } else {
          input.value = '';
          setDraftText('');
        }
        syncSlashStateFromInput(input);
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 160) + 'px';
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  };

  const handleInput = () => {
    if (!inputRef.current) return;
    const input = inputRef.current;
    setDraftText(input.value);
    syncSlashStateFromInput(input);
    resetTabCompletion();
    clearVoiceError();
    resizeInput();
  };

  const openUploadFilesPicker = useCallback(() => {
    if (!uploadsEnabled) return;
    fileInputRef.current?.click();
  }, [uploadsEnabled]);

  const pathPickerBreadcrumbs = pathPickerCurrentDir
    ? pathPickerCurrentDir.split('/').filter(Boolean)
    : [];
  // The Gateway takes any file; without its limits the older rules decide what the picker offers
  const fileAccept = gatewayFilesEnabled || uploadConfig.fileReferenceEnabled || uploadConfig.twoModeEnabled ? '*/*' : 'image/*';

  return (
    <>
      {/* Drag overlay: rendered by parent via dragHandlers */}
      {isDragging && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center border border-dashed border-operator bg-background/85">
          <span className="text-[0.867rem] font-semibold text-operator-text">Drop files here</span>
        </div>
      )}

      {/* Composer band: the foot of the column */}
      <div className="nerve-composer-band shrink-0 px-3 pb-3 pt-1.5 sm:px-6">
        {/* Same gutter as the transcript: the composer lines up with the plates above it */}
        <div className="flex w-full flex-col gap-2 pl-6">
          {/* Staged attachments preview */}
          {stagedAttachments.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {stagedAttachments.map((item) => {
                const relativePathBasename = item.relativePath?.split('/').filter(Boolean).pop();
                const showRelativePath = item.origin === 'server_path'
                  && Boolean(item.relativePath)
                  && relativePathBasename !== item.file.name;

                return (
                  <div
                    key={item.id}
                    data-attachment-state={item.error ? 'error' : undefined}
                    className={`relative min-w-[190px] max-w-[260px] rounded-[3px] border bg-background px-2 py-1.5 ${item.error ? 'border-destructive' : 'border-border'}`}
                  >
                    <button
                      type="button"
                      onClick={() => removeStagedAttachment(item.id)}
                      aria-label={`Remove ${item.file.name}`}
                      title="Remove"
                      className="absolute right-1 top-1 flex size-6 cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground transition-colors duration-[120ms] hover:bg-raised hover:text-foreground"
                    >
                      <X size={14} aria-hidden="true" />
                    </button>

                    <div className="flex items-center gap-2 pr-6">
                      {item.previewUrl ? (
                        <img src={item.previewUrl} alt={item.file.name} className="size-10 rounded-[3px] border border-border object-cover" />
                      ) : (
                        <div className="flex size-10 items-center justify-center rounded-[3px] border border-border bg-raised">
                          <FileText size={14} className="text-muted-foreground" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[0.8rem] text-foreground">{item.file.name}</div>
                        <div className="flex items-center gap-1.5 text-[0.733rem] text-muted-foreground">
                          <span className="font-mono tabular">{formatFileSize(item.file.size)}</span>
                          <span>{item.origin === 'server_path' ? 'Local file' : item.mode === 'gateway_attachment' ? fileTypeLabel(item.file) : 'Upload'}</span>
                        </div>
                        {item.error && (
                          <div role="alert" className="mt-0.5 text-[0.733rem] text-destructive">{item.error}</div>
                        )}
                        {showRelativePath && (
                          <div className="mt-0.5 truncate font-mono text-[0.733rem] text-muted-foreground">{item.relativePath}</div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {attachmentError && (
            <div aria-live="polite" className="text-[0.8rem] text-destructive">{attachmentError}</div>
          )}
          {!online && offlineSendBlocked && (
            <div role="alert" aria-live="polite" className="text-[0.8rem] text-destructive">
              You are offline. This message was not sent.
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept={fileAccept}
            multiple
            className="hidden"
            onChange={e => { if (e.target.files) { processFiles(e.target.files); e.target.value = ''; } }}
          />
          {/* A phone's system picker separates the gallery from the camera. This input
              asks Android for the camera directly; the paperclip still opens the picker. */}
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={e => { if (e.target.files) { processFiles(e.target.files); e.target.value = ''; } }}
          />
          {/* Input box */}
          <div
            className={`nerve-composer relative rounded-[4px] border transition-colors duration-[120ms] ${voiceState === 'recording' ? 'border-operator' : 'border-transparent focus-within:border-operator/60'} ${sendPulse ? 'is-sending' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {/* The operator's pane in the gutter: dark until you are in the composer, then it lights (see .nerve-composer-pane) */}
            <Pane state="off" size="sm" className="nerve-composer-pane" />
            {/* Uncontrolled textarea: value is read/written via inputRef.
                This is intentional: useTabCompletion and history navigation
                set input.value directly, which is safe without a `value` prop.
                Do NOT add a `value={state}` prop without also passing a
                setValue callback to useTabCompletion. */}
            {showSlashMenu && (
              <div className="absolute inset-x-0 bottom-full z-20 mb-1 overflow-hidden rounded-[3px] border border-border bg-popover nerve-menu-shadow">
                <div ref={slashMenuRef} role="listbox" aria-label="Slash commands" className="max-h-[min(16rem,40dvh)] overflow-y-auto py-1">
                  {[...groupedSlashSuggestions.entries()].map(([category, commands], groupIndex) => (
                    <div key={category} className="mb-1 last:mb-0">
                      <div className="px-3 py-1 text-[0.8rem] font-semibold text-muted-foreground">
                        {CATEGORY_LABELS[category]} <span className="font-mono font-normal tabular">({commands.length})</span>
                      </div>
                      {commands.map((option, itemIndex) => {
                        const flatIndex = getFlatIndexFromGrouped(groupedSlashSuggestions, groupIndex, itemIndex);
                        const isSelected = flatIndex === selectedSlashIndex;
                        return (
                          <button
                            key={option.command}
                            ref={(node) => {
                              slashOptionRefs.current[flatIndex] = node;
                            }}
                            type="button"
                            role="option"
                            aria-label={option.command}
                            aria-selected={isSelected}
                            className={`flex min-h-[var(--row-unit)] w-full items-center gap-3 px-3 py-1 text-left transition-colors duration-[120ms] ${isSelected ? 'bg-raised text-foreground' : 'text-popover-foreground hover:bg-raised'}`}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => applySlashCommand(option)}
                          >
                            <span className="min-w-[5.5rem] font-mono text-[0.8rem] font-medium">
                              {option.command}
                              {option.argumentHint && <span className="ml-1 text-muted-foreground">{option.argumentHint}</span>}
                            </span>
                            <span className="text-[0.8rem] text-muted-foreground">{option.description}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}
            <textarea
              ref={inputRef}
              onKeyDown={handleKeyDown}
              onInput={handleInput}
              onSelect={e => syncSlashStateFromInput(e.currentTarget)}
              placeholder={`Message ${agentName}`}
              aria-label="Message input"
              readOnly={isRecording}
              rows={1}
              className="block max-h-[160px] min-h-[42px] w-full resize-none border-none bg-transparent px-3 pb-1 pt-2.5 text-[1rem] leading-normal text-foreground outline-none placeholder:text-muted-foreground"
            />
            {/* Live transcription preview: its own line under the draft, never written into the textarea */}
            {voicePreviewText && (
              <div
                ref={voicePreviewRef}
                aria-live="polite"
                className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words px-3 pb-1 text-[0.867rem] italic leading-normal text-muted-foreground"
              >
                {voicePreviewText}
              </div>
            )}
            {/* Toolbar: quiet tools on the left, hint and Send on the right */}
            <div className="flex flex-wrap items-center gap-1 px-1 pb-1">
              {showVoiceControls && (
                <>
                  <button
                    type="button"
                    onClick={handleVoiceButton}
                    disabled={voiceIsStarting || voiceState === 'transcribing'}
                    aria-label={voiceButtonLabel}
                    aria-pressed={voiceState === 'recording'}
                    data-active={voiceState === 'recording' ? 'true' : undefined}
                    title={voiceButtonLabel}
                    className={`shell-icon-button relative shrink-0 min-h-11 min-w-11 ${voiceState === 'recording' ? 'text-operator-text' : ''} disabled:cursor-not-allowed disabled:opacity-60`}
                  >
                    {voiceIsStarting || voiceState === 'transcribing' ? (
                      <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    ) : voiceState === 'recording' ? (
                      <Square size={14} fill="currentColor" aria-hidden="true" />
                    ) : (
                      <Mic size={16} aria-hidden="true" />
                    )}
                  </button>
                  {voiceState === 'recording' && (
                    <button
                      type="button"
                      onClick={discardRecording}
                      aria-label="Cancel voice recording"
                      title="Cancel recording"
                      className="shell-icon-button shrink-0 min-h-11 min-w-11 text-muted-foreground"
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                onClick={openUploadFilesPicker}
                disabled={!uploadsEnabled}
                className="shell-icon-button shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                title={uploadsEnabled ? 'Attach files' : 'Uploads disabled by configuration'}
                aria-label={uploadsEnabled ? 'Attach files' : 'Uploads disabled by configuration'}
              >
                <Paperclip size={16} />
              </button>
              {/* A photo is a browser upload, so the camera needs inline uploads; reference-only
                  mode keeps the paperclip's workspace browsing and shows no camera. */}
              {showVoiceControls && uploadsEnabled && uploadConfig.inlineEnabled && (
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="shell-icon-button shrink-0"
                  title="Take a photo"
                  aria-label="Take a photo"
                >
                  <Camera size={16} aria-hidden="true" />
                </button>
              )}
              {showCommandPaletteButton && onOpenCommandPalette && (
                <button
                  type="button"
                  onClick={onOpenCommandPalette}
                  className="shell-icon-button shrink-0"
                  title="Open command palette"
                  aria-label="Open command palette"
                >
                  <Command size={16} aria-hidden="true" />
                </button>
              )}
              {!showVoiceControls && voiceState === 'recording' ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 px-1.5 text-operator-text">
                  <Pane state="operator" size="sm" label="Recording" />
                  <Mic size={14} aria-hidden="true" />
                </span>
              ) : !showVoiceControls && voiceState === 'transcribing' ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 px-1.5 text-live-text">
                  <Pane state="live" size="sm" label="Transcribing" />
                  <Mic size={14} aria-hidden="true" />
                </span>
              ) : null}
              <span className={`order-last basis-full px-2 pb-1 text-[0.8rem] text-muted-foreground sm:order-none sm:ml-auto sm:min-w-0 sm:flex-1 sm:basis-0 sm:truncate sm:pb-0 sm:text-right ${voiceState === 'recording' || voiceState === 'transcribing' ? '' : '[@media(pointer:coarse)]:hidden'}`}>
                {voiceState === 'recording'
                  ? (showVoiceControls
                    ? 'Recording… tap the mic to send'
                    : 'Recording… Left Shift to send · Double Left Shift to discard')
                  : voiceState === 'transcribing'
                  ? 'Transcribing…'
                  : (
                    /* Shortcuts as keycaps: scannable, and the words stay short */
                    <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <span className="inline-flex items-center gap-1" title="Enter or ⌘Enter sends">
                        <kbd className="cockpit-kbd">Enter</kbd> send
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <kbd className="cockpit-kbd">⇧ Enter</kbd> new line
                      </span>
                      <span className="inline-flex items-center gap-1" title="Double-tap Left Shift to talk">
                        <kbd className="cockpit-kbd">⇧ ⇧</kbd> voice
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <kbd className="cockpit-kbd">⌘K</kbd> command palette
                      </span>
                    </span>
                  )}
              </span>
              <button
                type="button"
                onClick={() => { void handleSend(); }}
                disabled={isGenerating || isPreparingInline || isStagingAttachments || isRecording}
                aria-label={isGenerating ? 'Generating response...' : (isPreparingInline || isStagingAttachments ? 'Preparing attachments...' : 'Send message')}
                aria-busy={isGenerating || isPreparingInline || isStagingAttachments}
                className={`send-btn ml-auto inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[3px] border-none bg-primary px-3.5 text-[0.867rem] font-semibold text-primary-foreground transition-[filter] duration-[120ms] sm:ml-0 sm:min-h-8 ${isGenerating || isPreparingInline || isStagingAttachments || isRecording ? 'cursor-not-allowed opacity-50' : 'hover:brightness-110'} ${sendPulse ? 'animate-send-pulse' : ''} ${sendError ? 'animate-shake' : ''}`}
              >
                Send
                {isPreparingInline || isStagingAttachments ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <ArrowUp size={14} aria-hidden="true" />}
              </button>
            </div>
          </div>
          {voiceError && (
            <div className="text-[0.8rem] text-destructive" role="alert">
              {voiceError}
            </div>
          )}
        </div>
      </div>
      <Dialog open={showAttachByPathDialog} onOpenChange={setShowAttachByPathDialog}>
        <DialogContent className="flex max-h-[calc(100dvh-2rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] flex-col overflow-hidden p-0 sm:max-w-2xl">
          <DialogHeader className="shrink-0 px-6 pt-6">
            <DialogTitle>Browse workspace files</DialogTitle>
            <DialogDescription>
              Pick a validated workspace file. The selected path will be attached directly as a file reference.
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 space-y-3 overflow-y-auto px-6 pb-4">
            <div className="flex flex-wrap items-center gap-1 rounded-[3px] border border-border bg-background px-2 py-1 font-mono text-[0.8rem] text-muted-foreground">
              <button
                type="button"
                onClick={() => setPathPickerCurrentDir('')}
                className="rounded-sm px-1.5 py-0.5 transition-colors duration-[120ms] hover:bg-raised hover:text-foreground"
              >
                {pathPickerCustomRoot ? 'Server root' : 'Workspace'}
              </button>
              {pathPickerBreadcrumbs.map((segment, index) => {
                const nextPath = pathPickerBreadcrumbs.slice(0, index + 1).join('/');
                return (
                  <span key={nextPath} className="flex items-center gap-1">
                    <span>/</span>
                    <button
                      type="button"
                      onClick={() => setPathPickerCurrentDir(nextPath)}
                      className="rounded-sm px-1.5 py-0.5 transition-colors duration-[120ms] hover:bg-raised hover:text-foreground"
                    >
                      {segment}
                    </button>
                  </span>
                );
              })}
            </div>

            <div className="rounded-[3px] border border-border">
              <div className="max-h-[320px] overflow-y-auto">
                {pathPickerLoading ? (
                  <div className="flex items-center justify-center gap-2 px-3 py-8 text-[0.8rem] text-muted-foreground">
                    <Loader2 size={14} className="animate-spin" />
                    Loading files…
                  </div>
                ) : pathPickerError ? (
                  <div className="px-3 py-8 text-center text-[0.8rem] text-destructive">{pathPickerError}</div>
                ) : pathPickerEntries.length === 0 ? (
                  <div className="px-3 py-8 text-center text-[0.8rem] text-muted-foreground">No files in this directory.</div>
                ) : (
                  <div className="divide-y divide-border">
                    {pathPickerEntries.map((entry) => {
                      const isSelected = pathPickerSelected?.path === entry.path;
                      const isFile = entry.type === 'file';
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => {
                            if (entry.type === 'directory') {
                              setPathPickerCurrentDir(entry.path);
                              return;
                            }
                            setPathPickerSelected(entry);
                          }}
                          className={`flex min-h-[var(--row-unit)] w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-[0.8rem] transition-colors duration-[120ms] hover:bg-raised ${isSelected ? 'bg-raised font-medium text-foreground' : ''}`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {entry.type === 'directory' ? <FolderOpen size={14} className="shrink-0 text-muted-foreground" /> : <FileText size={14} className="shrink-0 text-muted-foreground" />}
                            <span className="min-w-0">
                              <span className="block truncate font-medium">{entry.name}</span>
                              <span className="block truncate font-mono text-[0.733rem] text-muted-foreground">{entry.path}</span>
                            </span>
                          </span>
                          <span className="shrink-0 text-[0.733rem] tabular text-muted-foreground">{isFile ? formatFileSize(entry.size ?? 0) : 'Folder'}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="rounded-[3px] border border-border bg-background px-3 py-2 text-[0.8rem] text-muted-foreground">
              {pathPickerSelected
                ? <>Selected: <span className="font-mono text-foreground">{pathPickerSelected.path}</span></>
                : 'Select a file to attach it as a server path reference.'}
            </div>
          </div>
          <DialogFooter showCloseButton className="shrink-0 border-t border-border px-6 py-4">
            <button
              type="button"
              onClick={() => {
                const current = pathPickerCurrentDir;
                if (!current) return;
                const parent = current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : '';
                setPathPickerCurrentDir(parent);
              }}
              disabled={!pathPickerCurrentDir || pathPickerLoading}
              className="inline-flex min-h-8 items-center rounded-[3px] border border-border px-3 text-[0.8rem] text-foreground transition-colors duration-[120ms] hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50"
            >
              Up
            </button>
            <button
              type="button"
              onClick={() => { void loadPathPickerDirectory(pathPickerCurrentDir); }}
              disabled={pathPickerLoading}
              className="inline-flex min-h-8 items-center rounded-[3px] border border-border px-3 text-[0.8rem] text-foreground transition-colors duration-[120ms] hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={() => { void attachSelectedServerPath(); }}
              disabled={!pathPickerSelected || pathPickerLoading}
              className="inline-flex min-h-8 items-center rounded-[3px] bg-primary px-3 text-[0.8rem] font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              Attach selected path
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
});
