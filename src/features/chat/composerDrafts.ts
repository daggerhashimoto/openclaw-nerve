import type { ReplyContext } from './messageActions';
import type { ChatMsg, UploadMode } from './types';

/** Where a file is on its way into the message. A file without a stage is ready to send. */
export type AttachmentStage = 'preparing' | 'uploading' | 'failed' | 'refused';

/** What a file is made from, to try again with: one the browser handed over, or one of the workspace. */
export type AttachmentSource = { file: File } | { path: string; agentId?: string };

export interface StagedAttachment {
  id: string;
  file: File;
  source?: AttachmentSource;
  stage?: AttachmentStage;
  /** How much of the upload is out, in percent. Only there once the browser measured it. */
  uploaded?: number;
  origin: 'upload' | 'server_path';
  mode: UploadMode;
  previewUrl?: string;
  previewFailed?: boolean;
  relativePath?: string;
  fromPaste?: boolean;
  /** Why it failed, which can be tried again, or was refused, which cannot. */
  error?: string;
  /** It had left with a message that was not taken, and is back with its words. */
  returned?: boolean;
}

/** A file that was chosen for the message and is not in it. */
export interface LeftOutFile {
  /** Tells whether the same one was chosen again. */
  id: string;
  name: string;
  why: string;
}

/** How many files went away with the page. Infinity where nobody can say how many. */
export interface MissingFiles {
  own: number;
  /** Those of the message whose answer was lost. They are not missing once it turns out to have arrived. */
  sent: number;
}

interface UnknownDelivery {
  sendKey: string;
  text: string;
  reply?: ReplyContext;
  sentIds: ReadonlySet<string>;
  voice: boolean;
  checked?: boolean;
  edited?: boolean;
}

/** A message that has left the field and has no answer yet. */
interface Outgoing {
  text: string;
  reply?: ReplyContext;
  hadFiles: boolean;
  /** What the gateway records it under. Without one it has not gone out. */
  sendKey?: string;
}

interface Snapshot {
  text: string;
  reply?: ReplyContext;
  stagedAttachments: StagedAttachment[];
  attachmentError: string | null;
  /** The message waits until somebody says that it may go without these. */
  leftOut?: readonly LeftOutFile[];
  /** The message waits until as many are back, or somebody says that it may go without them. */
  missing?: MissingFiles;
  answering?: string;
  recordings?: ReadonlyMap<string, { text: string; secret: boolean }>;
  sending: boolean;
  /** The files of the message that is going out. They stay as they are until it has an answer. */
  sendingIds?: ReadonlySet<string>;
  unknown?: UnknownDelivery;
  outgoing?: Outgoing;
}

function emptyDraft(): Snapshot {
  return { text: '', stagedAttachments: [], attachmentError: null, sending: false };
}

/** The files of the message being written. Those of a message that is going out belong to that one. */
export function ownFiles({ stagedAttachments, sendingIds }: Pick<Snapshot, 'stagedAttachments' | 'sendingIds'>): StagedAttachment[] {
  return sendingIds?.size ? stagedAttachments.filter(({ id }) => !sendingIds.has(id)) : stagedAttachments;
}

export function revokeAttachmentPreview(url?: string) {
  if (url?.startsWith('blob:')) URL.revokeObjectURL?.(url);
}

export const REATTACH = 'Draft restored. Reattach your files before sending.';

export const missingCount = ({ own, sent }: MissingFiles) => own + sent;

/** A file as it was chosen. The browser gives a pasted one the time of its paste, so that is no part of what it is. */
export function fileIdentity({ source, file, fromPaste }: Pick<StagedAttachment, 'source' | 'file' | 'fromPaste'>): string {
  if (source && 'path' in source) return `${source.agentId ?? ''} ${source.path}`;
  const { name, size, lastModified } = source?.file ?? file;
  return `${name} ${size} ${fromPaste ? '' : lastModified}`;
}

/** How many files can stand for missing ones: each has to be ready, and one that was added twice is one. */
export const filesBack = (items: readonly StagedAttachment[]): number =>
  new Set(items.filter(({ stage }) => !stage).map(fileIdentity)).size;

/** Async callbacks hold the draft they started in, even when its composer has moved away. */
class ComposerDraft {
  private value = emptyDraft();
  private listeners = new Set<() => void>();
  disposed = false;
  private room: string;
  private attempts = new Map<string, AbortController>();

  constructor(room: string) {
    this.room = room;
    const saved = savedDrafts().get(room);
    if (saved) {
      const { sent } = saved;
      this.value.text = [sent?.text, saved.text].filter(Boolean).join('\n\n');
      this.value.reply = saved.reply;
      // The page went away while this was on its way. History says whether it arrived, by its key
      if (sent?.sendKey) {
        this.value.unknown = {
          sendKey: sent.sendKey, text: sent.text, sentIds: new Set(), voice: false, edited: sent.edited,
          reply: sent.withReply ? saved.reply : undefined,
        };
      }
      const own = countOf(saved);
      const theirs = sent ? countOf(sent) : 0;
      // Without a key the message had not gone out, and never turns out to have arrived
      const missing = sent?.sendKey ? { own, sent: theirs } : { own: own + theirs, sent: 0 };
      if (missingCount(missing) > 0) {
        this.value.missing = missing;
        this.value.attachmentError = REATTACH;
      }
    }
  }

  read = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get visible() { return this.listeners.size > 0; }
  // The recording can outlive this room's visible composer.
  retain = () => this.subscribe(() => {});

  update = (patch: Partial<Snapshot>) => {
    if (this.disposed) return;
    if (patch.text !== undefined && patch.text !== this.value.text && this.value.unknown && !('unknown' in patch)) {
      patch = { ...patch, unknown: { ...this.value.unknown, edited: true } };
    }
    if (patch.stagedAttachments) this.letGo(patch.stagedAttachments);
    this.value = { ...this.value, ...patch };
    const { missing } = this.value;
    if (missing && filesBack(ownFiles(this.value)) >= missingCount(missing)) this.value.missing = undefined;
    if (!this.value.missing && this.value.attachmentError === REATTACH) this.value.attachmentError = null;
    rememberDraft(this.room, this.value);
    this.listeners.forEach((listener) => listener());
  };

  setAttachments = (next: StagedAttachment[] | ((items: StagedAttachment[]) => StagedAttachment[])) => {
    const items = typeof next === 'function' ? next(this.value.stagedAttachments) : next;
    if (this.disposed) {
      items.forEach((item) => revokeAttachmentPreview(item.previewUrl));
      return;
    }
    this.update({ stagedAttachments: items });
  };

  /** Stops the work on files that are no longer here, and frees their previews. */
  private letGo(next: StagedAttachment[]) {
    const ids = new Set(next.map((item) => item.id));
    const previews = new Set(next.map((item) => item.previewUrl));
    for (const item of this.value.stagedAttachments) {
      if (!ids.has(item.id)) this.stopAttempt(item.id);
      if (!previews.has(item.previewUrl)) revokeAttachmentPreview(item.previewUrl);
    }
  }

  private stopAttempt(id: string) {
    const attempt = this.attempts.get(id);
    this.attempts.delete(id);
    attempt?.abort();
  }

  /**
   * One try at making a file ready. What it reports counts only while it is the latest try at this file
   * and the file is still in this draft, so a late answer changes nothing.
   */
  startAttempt = (id: string) => {
    this.stopAttempt(id);
    const controller = new AbortController();
    if (this.disposed) controller.abort();
    else this.attempts.set(id, controller);
    const report = (patch: Partial<StagedAttachment>): boolean => {
      if (this.attempts.get(id) !== controller) return false;
      this.setAttachments((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
      return true;
    };
    const finish = (patch: Partial<StagedAttachment>): boolean => {
      const counts = report(patch);
      if (counts) this.attempts.delete(id);
      return counts;
    };
    return { signal: controller.signal, report, finish };
  };

  setError = (attachmentError: string | null) => this.update({ attachmentError });
  setRecording = (id: string, answer?: { text: string; secret: boolean }) => {
    const recordings = new Map(this.value.recordings);
    if (answer === undefined) recordings.delete(id);
    else recordings.set(id, answer);
    this.update({ recordings: recordings.size ? recordings : undefined });
  };
  /** The message on its way goes out under this key now. */
  nameOutgoing = (sendKey: string) => {
    if (this.value.outgoing) this.update({ outgoing: { ...this.value.outgoing, sendKey } });
  };

  removeSent = (ids: ReadonlySet<string>) => {
    this.setAttachments((items) => items.filter((item) => !ids.has(item.id)));
  };

  /** The message whose answer was lost has arrived. It leaves the box with its files; later edits and files stay. */
  confirmDelivery = () => {
    const { unknown, text, reply, answering, missing } = this.value;
    if (!unknown) return;
    const remaining = unknown.edited ? text : withoutReturned(text, unknown.text);
    this.removeSent(unknown.sentIds);
    // A file that came back meanwhile can be one of those that have arrived, so it does not stand for one of the draft
    const unsure = Boolean(missing?.sent) && ownFiles(this.value).length > 0;
    this.update({
      unknown: undefined, text: remaining,
      missing: missing?.own ? { own: unsure ? Infinity : missing.own, sent: 0 } : undefined,
      reply: !unknown.edited && unknown.reply === reply ? undefined : reply,
      answering: remaining ? answering : undefined,
    });
  };

  dispose() {
    this.disposed = true;
    this.letGo([]);
    this.value = emptyDraft();
    this.listeners.forEach((listener) => listener());
    this.listeners.clear();
  }
}

// Keep drafts in this tab only. A per-room file limit already applies while staging.
const MAX_ROOMS = 12;
const DRAFT_KEY = 'nerve:chat-drafts';
const MAX_TEXT = 64 * 1024;
/** That files were there, and how many. Never which. */
interface SavedFiles {
  hadFiles: boolean;
  /** Not there when nobody can say. */
  files?: number;
}
interface SavedText extends SavedFiles {
  text: string;
  reply?: ReplyContext;
  /**
   * The message on its way. Its files are told apart from those of the draft, because they may have arrived.
   * Once its words were changed in the field, `text` has them all and this one only says so.
   */
  sent?: SavedFiles & { text: string; sendKey?: string; withReply?: boolean; edited?: boolean };
}
const countOf = ({ hadFiles, files }: SavedFiles) => (hadFiles ? files ?? Infinity : 0);
const savedCount = (count: number): SavedFiles => ({ hadFiles: count > 0, files: Number.isFinite(count) ? count : undefined });
/** An entry of an earlier version says that there were files, and not how many. */
const readCount = ({ hadFiles, files }: { hadFiles?: unknown; files?: unknown }): SavedFiles => (
  { hadFiles: hadFiles === true, files: typeof files === 'number' && files > 0 ? files : undefined });
let saved: Map<string, SavedText> | undefined;
let pendingWrite: ReturnType<typeof setTimeout> | undefined;

function savedDrafts() {
  if (saved) return saved;
  saved = new Map<string, SavedText>();
  try {
    const rows: unknown = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? '[]');
    if (Array.isArray(rows)) {
      for (const row of rows.slice(-MAX_ROOMS)) {
        if (!Array.isArray(row)) continue;
        const [room, draft] = row;
        if (typeof room === 'string' && room && typeof draft?.text === 'string' && draft.text.length <= MAX_TEXT) {
          const { sent, reply } = draft;
          saved.set(room, {
            text: draft.text, ...readCount(draft),
            reply: typeof reply?.sender === 'string' && typeof reply?.excerpt === 'string'
              ? { sender: reply.sender, excerpt: reply.excerpt } : undefined,
            sent: typeof sent?.text === 'string' ? {
              text: sent.text, withReply: sent.withReply === true, ...readCount(sent), edited: sent.edited === true,
              sendKey: typeof sent.sendKey === 'string' ? sent.sendKey : undefined,
            } : undefined,
          });
        }
      }
    }
  } catch {
    // Storage can be disabled or hold unreadable data. The live composer still works.
  }
  return saved;
}

function flushDrafts() {
  clearTimeout(pendingWrite);
  pendingWrite = undefined;
  window.removeEventListener('pagehide', flushDrafts);
  try {
    if (saved?.size) sessionStorage.setItem(DRAFT_KEY, JSON.stringify([...saved]));
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // If quota is exhausted, avoid restoring an old draft that has since been sent.
    try { sessionStorage.removeItem(DRAFT_KEY); } catch {
      /* inaccessible */
    }
  }
}

/** The words of the field without those of the message that came back into it. They may have been changed since. */
function withoutReturned(text: string, returned: string): string {
  if (text === returned) return '';
  if (returned && text.startsWith(`${returned}\n\n`)) return text.slice(returned.length + 2);
  if (returned && text.endsWith(`\n\n${returned}`)) return text.slice(0, -returned.length - 2);
  return text;
}

function rememberDraft(room: string, draft: Snapshot) {
  if (!room) return;
  const drafts = savedDrafts();
  // Question answers never become ordinary chat text on reload. A message whose delivery is not known is kept
  // with its key, so that it cannot come back looking like a fresh one. File objects and URLs stay in memory.
  const { answering, unknown, outgoing, stagedAttachments, sendingIds, leftOut, missing = { own: 0, sent: 0 } } = draft;
  const written = answering ? '' : draft.text;
  // Words that came back stand in the field, together with what was typed since. Untouched they are told apart
  // again here; once they were changed, only the field knows what is left of them.
  const lost = unknown && !unknown.checked ? unknown : undefined;
  const edited = Boolean(lost?.edited) && !answering;
  const sent = lost ?? outgoing;
  const sentText = edited ? '' : sent?.text ?? '';
  const text = lost && !edited ? withoutReturned(written, lost.text) : written;
  const reply = draft.reply ?? outgoing?.reply;
  if ((!text.trim() && !sentText && !sent?.sendKey && !reply) || text.length + sentText.length > MAX_TEXT) {
    if (drafts.delete(room)) flushDrafts();
    return;
  }
  // Until its words have left the field, the files of a message are still those of the draft
  const gone = lost ? lost.sentIds : outgoing && sendingIds;
  const staying = stagedAttachments.filter(({ id }) => !gone?.has(id)).length;
  const own = staying + (leftOut?.length ?? 0);
  const theirs = lost ? Math.max(missing.sent, stagedAttachments.length - staying)
    : outgoing?.hadFiles ? sendingIds?.size || Infinity : 0;
  const apart = Boolean(sent && (sentText || sent.sendKey || sent.reply));
  drafts.delete(room);
  drafts.set(room, {
    text, reply,
    // A file that is back is one of the missing ones, and is not counted twice
    ...savedCount(Math.max(missing.own + (lost ? 0 : missing.sent), own) + (apart ? 0 : theirs)),
    sent: sent && apart ? {
      text: sentText, sendKey: sent.sendKey, withReply: Boolean(reply && sent.reply === reply), edited, ...savedCount(theirs),
    } : undefined,
  });
  // Where the page goes away next, nothing else may tell of it in time
  if (sent) {
    flushDrafts();
    return;
  }
  if (drafts.size > MAX_ROOMS) drafts.delete(drafts.keys().next().value as string);
  clearTimeout(pendingWrite);
  pendingWrite = setTimeout(flushDrafts, 250);
  window.addEventListener('pagehide', flushDrafts);
}

export type { ComposerDraft };

const rooms = new Map<string, ComposerDraft>();
export function composerDraftFor(room: string) {
  const draft = rooms.get(room) ?? new ComposerDraft(room);
  rooms.delete(room);
  rooms.set(room, draft);
  if (rooms.size > MAX_ROOMS) {
    // Just browsing empty rooms shouldn't evict a refused upload or a send waiting for its reply.
    const inactive = [...rooms].filter(([, entry]) => !entry.visible && entry !== draft);
    const evicted = inactive.find(([, entry]) => {
      const snap = entry.read();
      return !snap.text && !snap.reply && !snap.recordings && !snap.stagedAttachments.length && !snap.leftOut && !snap.missing && !snap.unknown && !snap.sending;
    });
    if (evicted) {
      rooms.delete(evicted[0]);
      evicted[1].dispose();
    }
  }
  return draft;
}

/** Stage an artifact as ordinary chat text without replacing the room's draft or its files. */
export function appendComposerContext(room: string, block: string) {
  const draft = composerDraftFor(room);
  const { text, answering, recordings, unknown, outgoing, sending } = draft.read();
  if (answering !== undefined || recordings?.size || unknown || outgoing || sending || text.trimStart().startsWith('/')) {
    throw new Error('Finish what is in the chat composer before adding the note.');
  }
  const next = text ? `${text}\n\n${block}` : block;
  if (next.length > MAX_TEXT) throw new Error('There is not enough room in the chat draft for this note.');
  draft.update({ text: next });
}

/** The message of this chat that is on its way goes out under this key, so that a reload can ask history for it. */
export function noteSendKey(room: string, sendKey: string) {
  rooms.get(room)?.nameOutgoing(sendKey);
}

/**
 * A read on reconnect can confirm a lost acknowledgement, and so can the list of messages that wait for a
 * reply to end (`waiting`, by their keys). Never match another send by text.
 */
export function reconcileComposerDelivery(room: string, rows: readonly ChatMsg[], waiting: readonly (string | undefined)[] = []) {
  const draft = rooms.get(room);
  const sendKey = draft?.read().unknown?.sendKey;
  if (!draft || !sendKey) return;
  if (!waiting.includes(sendKey) && !rows.some((row) => row.role === 'user' &&
    (row.idempotencyKey === sendKey || row.idempotencyKey === `${sendKey}:user`))) return;
  draft.confirmDelivery();
}

/** Sign-out invalidates even callbacks still reading a file or waiting for the gateway. */
export function clearComposerDrafts() {
  saved = undefined;
  flushDrafts();
  for (const draft of rooms.values()) draft.dispose();
  rooms.clear();
}
