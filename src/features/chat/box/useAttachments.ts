import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type RefObject } from 'react';
import { useGatewayAttachmentPolicy } from '@/contexts/GatewayContext';
import { MAX_ATTACHMENTS } from '@/lib/constants';
import { MODAL_DIALOG_SELECTOR } from '@/lib/modalDialog';
import { fileIdentity, ownFiles, type ComposerDraft, type StagedAttachment } from '../composerDrafts';
import { isImageFile } from '../gatewayAttachments';
import type { UploadAttachmentDescriptor, UploadPreparationMetadata } from '../types';
import { DEFAULT_UPLOAD_FEATURE_CONFIG, isUploadsEnabled, type UploadFeatureConfig } from '../uploadPolicy';
import { browserFilesOff, prepareAttachment, WORKSPACE_FILES_OFF } from './attachmentWork';
import { inferMimeTypeFromName, resolveFileReference, TOO_MANY_FILES } from './staging';

function isElementVisible(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  let current: HTMLElement | null = el;
  while (current) {
    if (
      current.hasAttribute('hidden')
      || current.hasAttribute('inert')
      || current.getAttribute('aria-hidden') === 'true'
      || current.classList.contains('hidden')
    ) {
      return false;
    }
    const style = getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    current = current.parentElement;
  }
  return true;
}

function hasOpenModalDialog(): boolean {
  const dialogs = document.querySelectorAll(MODAL_DIALOG_SELECTOR);
  for (const dialog of dialogs) {
    if (dialog instanceof HTMLElement && isElementVisible(dialog)) return true;
  }
  return false;
}

const holdsFiles = ({ dataTransfer }: DragEvent) => Array.from(dataTransfer.types ?? []).includes('Files');

type ChosenFile = StagedAttachment & Required<Pick<StagedAttachment, 'source'>>;

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `att-${Date.now()}-${Math.random().toString(36).slice(2)}`);

interface AttachmentsInput {
  draft: ComposerDraft;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** The chat is on screen: a paste anywhere on its page is meant for it. */
  enabled: boolean;
  /** The draft is locked while voice records. */
  locked: boolean;
  /** Called when a file from the workspace was put beside the text. */
  onStaged: (draft: ComposerDraft) => void;
}

/** The files of a message: picked, dropped, pasted or taken from the workspace, within the limits of the gateway. */
export function useAttachments({ draft, inputRef, enabled, locked, onStaged }: AttachmentsInput) {
  const { setAttachments: setStagedAttachments, setError: setAttachmentError } = draft;
  const [uploadConfig, setUploadConfig] = useState<UploadFeatureConfig>(DEFAULT_UPLOAD_FEATURE_CONFIG);
  const [isDragging, setIsDragging] = useState(false);
  const uploadsEnabled = isUploadsEnabled(uploadConfig);
  const uploadConfigPromiseRef = useRef<Promise<UploadFeatureConfig> | null>(null);
  /** The configuration once the server has answered. Before that a file waits for it in its tile. */
  const knownConfigRef = useRef<UploadFeatureConfig | null>(null);
  const uploadConfigMountedRef = useRef(true);
  // A Gateway that advertised attachment limits takes any file in `chat.send` itself, images
  // included; a Gateway that says nothing keeps the staged-file path.
  const attachmentPolicy = useGatewayAttachmentPolicy();
  const gatewayFilesEnabled = attachmentPolicy !== null && uploadConfig.inlineEnabled;

  // A file can still wait for the answer after its composer has gone, so leaving does not stop the request
  const ensureUploadConfigLoaded = useCallback((): Promise<UploadFeatureConfig> => {
    if (uploadConfigPromiseRef.current) return uploadConfigPromiseRef.current;
    const request = fetch('/api/upload-config')
      .then((r) => (r.ok ? r.json().catch(() => null) : null))
      .then((data) => {
        if (!data) return DEFAULT_UPLOAD_FEATURE_CONFIG;
        const nextConfig: UploadFeatureConfig = {
          twoModeEnabled: Boolean(data.twoModeEnabled),
          inlineEnabled: Boolean(data.inlineEnabled),
          fileReferenceEnabled: Boolean(data.fileReferenceEnabled),
          inlineAttachmentMaxMb:
            typeof data.inlineAttachmentMaxMb === 'number' && data.inlineAttachmentMaxMb > 0
              ? data.inlineAttachmentMaxMb
              : DEFAULT_UPLOAD_FEATURE_CONFIG.inlineAttachmentMaxMb,
        };
        if (uploadConfigMountedRef.current) {
          knownConfigRef.current = nextConfig;
          setUploadConfig(nextConfig);
        }
        return nextConfig;
      })
      .catch(() => DEFAULT_UPLOAD_FEATURE_CONFIG);

    uploadConfigPromiseRef.current = request;
    return request;
  }, []);

  useEffect(() => {
    uploadConfigMountedRef.current = true;
    void ensureUploadConfigLoaded();

    return () => {
      uploadConfigMountedRef.current = false;
      uploadConfigPromiseRef.current = null;
    };
  }, [ensureUploadConfigLoaded]);

  /** Keeps in the draft which files were chosen and are not in it: it is not sent without them unasked. */
  const leaveOut = useCallback((items: ChosenFile[], why: string) => {
    if (items.length === 0) return;
    const now = items.map((item) => ({ id: fileIdentity(item), name: item.file.name, why }));
    const before = (draft.read().leftOut ?? []).filter(({ id }) => !now.some((item) => item.id === id));
    draft.update({ leftOut: [...before, ...now] });
  }, [draft]);

  /** Puts files into the draft at once, each in a tile of its own, and starts the work on them. */
  const register = useCallback((items: ChosenFile[]): Promise<string | null>[] => {
    setAttachmentError(null);
    // The files of a message that is going out take no place in the next one
    const places = Math.max(0, MAX_ATTACHMENTS - ownFiles(draft.read()).length);
    const taken = items.slice(0, places);
    leaveOut(items.slice(places), TOO_MANY_FILES);
    if (taken.length === 0) return [];
    // One that was left out before and is chosen again is in the message now
    const added = new Set(taken.map(fileIdentity));
    const still = draft.read().leftOut?.filter(({ id }) => !added.has(id));
    draft.update({ leftOut: still?.length ? still : undefined });
    const drawn = taken.map((item) => (item.origin === 'upload' && isImageFile(item.file)
      ? { ...item, previewUrl: URL.createObjectURL(item.file) } : item));
    setStagedAttachments((prev) => [...prev, ...drawn]);
    const means = { policy: attachmentPolicy, config: ensureUploadConfigLoaded };
    return taken.map(({ id }) => prepareAttachment(draft, id, means));
  }, [draft, attachmentPolicy, ensureUploadConfigLoaded, leaveOut, setAttachmentError, setStagedAttachments]);

  const processFiles = useCallback((files: FileList | File[], options: { fromPaste?: boolean } = {}) => {
    const selected = Array.from(files);
    if (selected.length === 0) return;
    const items = selected.map((file): ChosenFile => ({
      id: newId(),
      file,
      source: { file },
      stage: 'preparing',
      origin: 'upload',
      mode: attachmentPolicy ? 'gateway_attachment' : 'file_reference',
      ...(options.fromPaste ? { fromPaste: true } : {}),
    }));
    const off = knownConfigRef.current && browserFilesOff(knownConfigRef.current);
    if (off) leaveOut(items, off);
    else register(items);
  }, [register, attachmentPolicy, leaveOut]);

  const retryAttachment = useCallback((id: string) => {
    if (draft.read().stagedAttachments.find((item) => item.id === id)?.stage !== 'failed') return;
    void prepareAttachment(draft, id, { policy: attachmentPolicy, config: ensureUploadConfigLoaded });
  }, [draft, attachmentPolicy, ensureUploadConfigLoaded]);

  const lockedRef = useRef(locked);
  useLayoutEffect(() => {
    lockedRef.current = locked;
  }, [locked]);

  // Only files are taken. Words dragged into the field are the browser's to drop, and a file over a locked box
  // is stopped here, because the browser would leave the page to open it.
  const handleDragOver = useCallback((e: DragEvent) => {
    if (!holdsFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (lockedRef.current) e.dataTransfer.dropEffect = 'none';
    setIsDragging(!lockedRef.current);
  }, []);
  const handleDragLeave = useCallback((e: DragEvent) => {
    // Going from one part of the box to another is not leaving it
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    setIsDragging(false);
  }, []);
  const handleDrop = useCallback((e: DragEvent) => {
    setIsDragging(false);
    if (!holdsFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!lockedRef.current) processFiles(e.dataTransfer.files);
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
    if (!enabled) return;
    const handlePaste = (e: ClipboardEvent) => {
      if (lockedRef.current) return;
      if (!isElementVisible(inputRef.current) || hasOpenModalDialog()) return;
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
  }, [enabled, inputRef]);

  const removeStagedAttachment = useCallback((id: string) => {
    // What is on its way is out of the box's hands
    if (draft.read().sendingIds?.has(id)) return;
    setStagedAttachments((prev) => prev.filter((item) => item.id !== id));
    setAttachmentError(null);
  }, [draft, setAttachmentError, setStagedAttachments]);

  const stageWorkspaceFileReference = useCallback(async (path: string, agentId?: string) => {
    const name = path.split('/').filter(Boolean).pop() ?? path;
    const item: ChosenFile = {
      id: newId(),
      file: new File([], name, { type: inferMimeTypeFromName(name) }),
      source: { path, agentId },
      stage: 'preparing',
      origin: 'server_path',
      mode: 'file_reference',
    };
    if (knownConfigRef.current?.fileReferenceEnabled === false) {
      leaveOut([item], WORKSPACE_FILES_OFF);
      return;
    }
    const [work] = register([item]);
    if (!work) return;
    const failed = await work;
    // The file browser says it where the file was picked, too
    if (failed) throw new Error(failed);
    onStaged(draft);
  }, [register, leaveOut, draft, onStaged]);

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

  return {
    uploadsEnabled,
    /** Why the picker cannot be used, or null when it can. */
    pickerOff: browserFilesOff(uploadConfig),
    attachmentPolicy,
    isDragging,
    dropHandlers: { onDragOver: handleDragOver, onDragLeave: handleDragLeave, onDrop: handleDrop },
    processFiles,
    removeStagedAttachment,
    retryAttachment,
    stageWorkspaceFileReference,
    buildFileReferenceDescriptor,
    /** The Gateway takes any file; without its limits the older rules decide what the picker offers. */
    fileAccept: gatewayFilesEnabled || uploadConfig.fileReferenceEnabled || uploadConfig.twoModeEnabled ? '*/*' : 'image/*',
  };
}
