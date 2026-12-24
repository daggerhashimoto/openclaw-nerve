import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type RefObject } from 'react';
import { useGatewayAttachmentPolicy } from '@/contexts/GatewayContext';
import { MAX_ATTACHMENTS } from '@/lib/constants';
import { MODAL_DIALOG_SELECTOR } from '@/lib/modalDialog';
import { revokeAttachmentPreview, type composerDraftFor, type StagedAttachment } from '../composerDrafts';
import { checkFileAgainstPolicy, checkRequestAgainstPolicy, isImageFile } from '../gatewayAttachments';
import type { UploadAttachmentDescriptor, UploadPreparationMetadata } from '../types';
import {
  DEFAULT_UPLOAD_FEATURE_CONFIG,
  getDefaultUploadMode,
  getInlineAttachmentMaxBytes,
  isUploadsEnabled,
  type UploadFeatureConfig,
} from '../uploadPolicy';
import {
  createServerPathBackedFile,
  importBrowserUploadsToCanonicalReferences,
  inferMimeTypeFromName,
  markGatewayFiles,
  resolveFileReference,
  resolveWorkspacePathToCanonicalReference,
} from './staging';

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

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `att-${Date.now()}-${Math.random().toString(36).slice(2)}`);

interface AttachmentsInput {
  draft: ReturnType<typeof composerDraftFor>;
  stagedAttachments: StagedAttachment[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** The chat is on screen: a paste anywhere on its page is meant for it. */
  enabled: boolean;
  /** The draft is locked while voice records. */
  locked: boolean;
  /** Called when a file from the workspace was put beside the text. */
  onStaged: (draft: ReturnType<typeof composerDraftFor>) => void;
}

/** The files of a message: picked, dropped, pasted or taken from the workspace, within the limits of the gateway. */
export function useAttachments({ draft, stagedAttachments, inputRef, enabled, locked, onStaged }: AttachmentsInput) {
  const { setAttachments: setStagedAttachments, setError: setAttachmentError, setStaging: setStagingUploadCount } = draft;
  const [uploadConfig, setUploadConfig] = useState<UploadFeatureConfig>(DEFAULT_UPLOAD_FEATURE_CONFIG);
  const [isDragging, setIsDragging] = useState(false);
  const uploadsEnabled = isUploadsEnabled(uploadConfig);
  const attachByPathEnabled = uploadConfig.fileReferenceEnabled;
  const attachByPathEnabledRef = useRef(attachByPathEnabled);
  const uploadConfigPromiseRef = useRef<Promise<boolean> | null>(null);
  const uploadConfigControllerRef = useRef<AbortController | null>(null);
  const uploadConfigMountedRef = useRef(true);
  // A Gateway that advertised attachment limits takes any file in `chat.send` itself, images
  // included; a Gateway that says nothing keeps the staged-file path.
  const attachmentPolicy = useGatewayAttachmentPolicy();
  const gatewayFilesEnabled = attachmentPolicy !== null && uploadConfig.inlineEnabled;

  const ensureUploadConfigLoaded = useCallback((): Promise<boolean> => {
    if (uploadConfigPromiseRef.current) return uploadConfigPromiseRef.current;
    const controller = new AbortController();
    uploadConfigControllerRef.current = controller;

    const request = fetch('/api/upload-config', { signal: controller.signal })
      .then((r) => (r.ok ? r.json().catch(() => null) : null))
      .then((data) => {
        if (controller.signal.aborted || !uploadConfigMountedRef.current || !data) {
          return attachByPathEnabledRef.current;
        }
        const nextConfig: UploadFeatureConfig = {
          twoModeEnabled: Boolean(data.twoModeEnabled),
          inlineEnabled: Boolean(data.inlineEnabled),
          fileReferenceEnabled: Boolean(data.fileReferenceEnabled),
          inlineAttachmentMaxMb:
            typeof data.inlineAttachmentMaxMb === 'number' && data.inlineAttachmentMaxMb > 0
              ? data.inlineAttachmentMaxMb
              : DEFAULT_UPLOAD_FEATURE_CONFIG.inlineAttachmentMaxMb,
        };
        attachByPathEnabledRef.current = nextConfig.fileReferenceEnabled;
        setUploadConfig(nextConfig);
        return nextConfig.fileReferenceEnabled;
      })
      .catch(() => attachByPathEnabledRef.current);

    uploadConfigPromiseRef.current = request;
    return request;
  }, []);

  useEffect(() => {
    uploadConfigMountedRef.current = true;
    void ensureUploadConfigLoaded();

    return () => {
      uploadConfigMountedRef.current = false;
      uploadConfigControllerRef.current?.abort();
      uploadConfigControllerRef.current = null;
      uploadConfigPromiseRef.current = null;
    };
  }, [ensureUploadConfigLoaded]);

  useEffect(() => {
    if (uploadsEnabled) return;
    if (stagedAttachments.length > 0) {
      stagedAttachments.forEach((item) => revokeAttachmentPreview(item.previewUrl));
      setStagedAttachments([]);
    }
  }, [uploadsEnabled, stagedAttachments, setStagedAttachments]);

  const appendStagedAttachments = useCallback((incoming: StagedAttachment[], existingError?: string | null) => {
    if (incoming.length === 0) {
      if (existingError) setAttachmentError(existingError);
      return;
    }
    let overflowReported = false;
    setStagedAttachments((prev) => {
      const remaining = Math.max(0, MAX_ATTACHMENTS - prev.length);
      const allowed = incoming.slice(0, remaining);
      const overflow = incoming.slice(remaining);
      if (overflow.length > 0) {
        for (const item of overflow) {
          if (item.previewUrl?.startsWith('blob:')) {
            try { URL.revokeObjectURL(item.previewUrl); } catch {
              /* ignore */
            }
          }
        }
        if (!overflowReported) {
          overflowReported = true;
          const capMessage = `Only ${MAX_ATTACHMENTS} files are allowed per message.`;
          queueMicrotask(() => {
            setAttachmentError(existingError ? `${existingError} ${capMessage}` : capMessage);
          });
        }
      }
      return allowed.length > 0 ? [...prev, ...allowed] : prev;
    });
    if (existingError) {
      setAttachmentError(existingError);
    }
  }, [setAttachmentError, setStagedAttachments]);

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
        firstError ||= 'Browser uploads are disabled by configuration. Attach a workspace file with "Add to chat" in the file browser.';
        continue;
      }

      // With the Gateway's limits known every file, images included, goes in the message itself,
      // checked against those limits; the staged-file cap below is for the older path.
      if (attachmentPolicy) {
        gatewayFiles.push(file);
        continue;
      }

      if (!file.type.startsWith('image/') && file.size > inlineCapBytes) {
        const maxMb = Number.isInteger(uploadConfig.inlineAttachmentMaxMb)
          ? String(uploadConfig.inlineAttachmentMaxMb)
          : uploadConfig.inlineAttachmentMaxMb.toFixed(1);
        const elsewhere = uploadConfig.fileReferenceEnabled ? ', or attach it with "Add to chat" in the file browser' : '';
        firstError ||= `"${file.name}" is too large to send as a browser upload (${maxMb}MB max inline). Choose a smaller file${elsewhere}.`;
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
        // The file is checked alone, then with the files already in the composer. An image over
        // the image limit is refused outright; other files stay marked so they can be removed.
        const fileError = checkFileAgainstPolicy(file, attachmentPolicy);
        if (fileError && isImageFile(file)) {
          firstError ||= fileError;
          continue;
        }
        const error = fileError ?? checkRequestAgainstPolicy([...okSizes, file.size], textBytes, attachmentPolicy);
        if (!error) okSizes.push(file.size);
        else firstError ||= error;
        stagedByFile.set(file, {
          id: newId(),
          file,
          origin: 'upload',
          mode: 'gateway_attachment',
          ...(isImageFile(file) ? { previewUrl: URL.createObjectURL(file) } : {}),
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
            id: newId(),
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
    appendStagedAttachments(next, firstError);
  }, [appendStagedAttachments, stagedAttachments, uploadConfig, uploadsEnabled, attachmentPolicy, inputRef, setAttachmentError, setStagingUploadCount]);

  const handleDragOver = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  }, []);
  const handleDragLeave = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);
  const handleDrop = useCallback((e: DragEvent) => {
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

  const lockedRef = useRef(locked);
  useLayoutEffect(() => {
    lockedRef.current = locked;
  }, [locked]);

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
    setStagedAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      revokeAttachmentPreview(target?.previewUrl);
      const rest = prev.filter((item) => item.id !== id);
      if (!attachmentPolicy) return rest;
      // A file marked too large for one message with the removed one may fit now: check the
      // files left again as staging does, each alone and then with the ones before it.
      const textBytes = new TextEncoder().encode(inputRef.current?.value ?? '').length;
      return markGatewayFiles(rest, textBytes, attachmentPolicy);
    });
    setAttachmentError(null);
  }, [attachmentPolicy, inputRef, setAttachmentError, setStagedAttachments]);

  const stageWorkspaceFileReference = useCallback(async (path: string, agentId?: string) => {
    let enabled = attachByPathEnabled || attachByPathEnabledRef.current;
    if (!enabled) {
      enabled = await ensureUploadConfigLoaded();
    }
    if (!enabled) {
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
      ? `/api/files/raw?path=${encodeURIComponent(reference.canonicalPath)}${agentId ? '&agentId=' + encodeURIComponent(agentId) : ''}`
      : undefined;

    appendStagedAttachments([{
      id: newId(),
      file: syntheticFile,
      origin: 'server_path',
      mode: 'file_reference',
      previewUrl,
      relativePath: reference.canonicalPath,
    }]);
    onStaged(draft);
  }, [appendStagedAttachments, attachByPathEnabled, ensureUploadConfigLoaded, stagedAttachments.length, setAttachmentError, draft, onStaged]);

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
    attachmentPolicy,
    isDragging,
    dropHandlers: { onDragOver: handleDragOver, onDragLeave: handleDragLeave, onDrop: handleDrop },
    processFiles,
    removeStagedAttachment,
    stageWorkspaceFileReference,
    buildFileReferenceDescriptor,
    /** The Gateway takes any file; without its limits the older rules decide what the picker offers. */
    fileAccept: gatewayFilesEnabled || uploadConfig.fileReferenceEnabled || uploadConfig.twoModeEnabled ? '*/*' : 'image/*',
  };
}
