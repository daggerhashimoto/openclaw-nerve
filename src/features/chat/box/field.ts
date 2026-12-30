import { UNKNOWN_DELIVERY, type ImageAttachment, type OutgoingUploadPayload, type SendResult } from '../types';

export type SendMessage = (text: string, attachments?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload) => void | SendResult | Promise<void | SendResult>;

/** The open question, as the field needs it to write its answer. */
export interface FieldQuestion {
  /** The request. A recording and a draft remember which one they were meant for. */
  id: string;
  /** The own answer, as every view of the question has it. */
  text: string;
  /** Typed into a masked field, and into nothing else. */
  secret: boolean;
  busy: boolean;
  /** Nothing can be written either, such as a private answer while the line is down: those are never kept. */
  locked: boolean;
  /** Something is picked or written, or the question may stay empty. */
  ready: boolean;
  label: 'Next' | 'Submit answer';
  write: (text: string) => void;
  /** It has only just come up, so the Enter that comes now was not meant for it. */
  fresh?: () => boolean;
  /** Goes on with what the field holds. */
  next: (text?: string) => void;
  /** Puts speech into the answer, to be checked before it is sent. False when it cannot take it. */
  take: (text: string) => boolean;
}

/** What the box says under the draft when a send did not go through. */
export function sendFailureText(sent: Extract<SendResult, { ok: false }>): string {
  if (sent.unconfirmed) return UNKNOWN_DELIVERY;
  return sent.said ? sent.error : `The Gateway did not take this message: ${sent.error}`;
}

/** The words as they go out: under the message they reply to, if there is one. */
export function withReply(text: string, reply?: { sender: string; excerpt: string }): string {
  return reply ? `> Replying to ${reply.sender}: ${reply.excerpt}\n\n${text}`.trimEnd() : text;
}
