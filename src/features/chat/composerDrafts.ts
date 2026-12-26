import type { ReplyContext } from './messageActions';
import type { ChatMsg, UploadMode } from './types';

export interface StagedAttachment {
  id: string;
  file: File;
  origin: 'upload' | 'server_path';
  mode: UploadMode;
  previewUrl?: string;
  previewFailed?: boolean;
  relativePath?: string;
  fromPaste?: boolean;
  error?: string;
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
  answering?: string;
  recordings?: ReadonlyMap<string, { text: string; secret: boolean }>;
  sending: boolean;
  staging: number;
  unknown?: UnknownDelivery;
  outgoing?: Outgoing;
}

function emptyDraft(): Snapshot {
  return { text: '', stagedAttachments: [], attachmentError: null, sending: false, staging: 0 };
}

export function revokeAttachmentPreview(url?: string) {
  if (url?.startsWith('blob:')) URL.revokeObjectURL?.(url);
}

const REATTACH = 'Draft restored. Reattach your files before sending.';

/** Async callbacks hold the draft they started in, even when its composer has moved away. */
class ComposerDraft {
  private value = emptyDraft();
  private listeners = new Set<() => void>();
  disposed = false;
  private room: string;
  private missingFiles = false;

  constructor(room: string) {
    this.room = room;
    const saved = savedDrafts().get(room);
    if (saved) {
      const { sent } = saved;
      this.value.text = [sent?.text, saved.text].filter(Boolean).join('\n\n');
      this.value.reply = saved.reply;
      this.missingFiles = saved.hadFiles;
      // The page went away while this was on its way. History says whether it arrived, by its key
      if (sent?.sendKey) {
        this.value.unknown = {
          sendKey: sent.sendKey, text: sent.text, sentIds: new Set(), voice: false,
          reply: sent.withReply ? saved.reply : undefined,
        };
      }
      if (this.missingFiles) this.value.attachmentError = REATTACH;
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
    this.value = { ...this.value, ...patch };
    if (this.missingFiles && (!this.value.text.trim() || this.value.stagedAttachments.length)) {
      this.missingFiles = false;
      if (this.value.attachmentError === REATTACH) this.value.attachmentError = null;
    }
    rememberDraft(this.room, this.value, this.missingFiles);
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
  setStaging = (change: (count: number) => number) => this.update({ staging: change(this.value.staging) });

  removeSent = (ids: ReadonlySet<string>) => {
    this.setAttachments((items) => items.filter((item) => {
      if (!ids.has(item.id)) return true;
      revokeAttachmentPreview(item.previewUrl);
      return false;
    }));
  };

  dispose() {
    this.disposed = true;
    this.value.stagedAttachments.forEach((item) => revokeAttachmentPreview(item.previewUrl));
    this.value = emptyDraft();
    this.listeners.forEach((listener) => listener());
    this.listeners.clear();
  }
}

// Keep drafts in this tab only. A per-room file limit already applies while staging.
const MAX_ROOMS = 12;
const DRAFT_KEY = 'nerve:chat-drafts';
const MAX_TEXT = 64 * 1024;
interface SavedText {
  text: string;
  reply?: ReplyContext;
  hadFiles: boolean;
  sent?: { text: string; sendKey?: string; withReply?: boolean };
}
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
            text: draft.text, hadFiles: draft.hadFiles === true,
            reply: typeof reply?.sender === 'string' && typeof reply?.excerpt === 'string'
              ? { sender: reply.sender, excerpt: reply.excerpt } : undefined,
            sent: typeof sent?.text === 'string' ? {
              text: sent.text, withReply: sent.withReply === true,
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

function rememberDraft(room: string, draft: Snapshot, missingFiles: boolean) {
  if (!room) return;
  const drafts = savedDrafts();
  // Question answers never become ordinary chat text on reload. A message whose delivery is not known is kept
  // with its key, so that it cannot come back looking like a fresh one. File objects and URLs stay in memory.
  const { unknown, outgoing } = draft;
  const own = draft.answering ? '' : draft.text;
  // Words that came back stand in the field, together with what was typed since
  const sent = unknown && !unknown.checked ? unknown : outgoing;
  const reply = draft.reply ?? outgoing?.reply;
  const text = unknown && !unknown.checked ? withoutReturned(own, unknown.text) : own;
  if ((!text.trim() && !sent?.text && !reply) || text.length + (sent?.text.length ?? 0) > MAX_TEXT) {
    if (drafts.delete(room)) flushDrafts();
    return;
  }
  drafts.delete(room);
  drafts.set(room, {
    text, reply, hadFiles: missingFiles || draft.stagedAttachments.length > 0 || Boolean(outgoing?.hadFiles),
    sent: sent && (sent.text || sent.reply)
      ? { text: sent.text, sendKey: sent.sendKey, withReply: Boolean(reply && sent.reply === reply) } : undefined,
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
      return !snap.text && !snap.reply && !snap.recordings && !snap.stagedAttachments.length && !snap.unknown && !snap.sending && !snap.staging;
    });
    if (evicted) {
      rooms.delete(evicted[0]);
      evicted[1].dispose();
    }
  }
  return draft;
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
  const snapshot = draft?.read();
  const unknown = snapshot?.unknown;
  if (!draft || !snapshot || !unknown?.sendKey) return;
  if (!waiting.includes(unknown.sendKey) && !rows.some((row) => row.role === 'user' &&
    (row.idempotencyKey === unknown.sendKey || row.idempotencyKey === `${unknown.sendKey}:user`))) return;

  // Remove only the recovered portion. Later edits and files stay in the box.
  const remaining = unknown.edited ? snapshot.text : withoutReturned(snapshot.text, unknown.text);
  draft.removeSent(unknown.sentIds);
  draft.update({
    unknown: undefined, text: remaining,
    reply: !unknown.edited && unknown.reply === snapshot.reply ? undefined : snapshot.reply,
    answering: remaining ? snapshot.answering : undefined,
  });
}

/** Sign-out invalidates even callbacks still reading a file or waiting for the gateway. */
export function clearComposerDrafts() {
  saved = undefined;
  flushDrafts();
  for (const draft of rooms.values()) draft.dispose();
  rooms.clear();
}
