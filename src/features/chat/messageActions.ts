import { replyExcerpt } from '@/features/sessions/replyMarkers';

export interface ReplyContext {
  sender: string;
  excerpt: string;
}

export type MessageAction = { kind: 'reply'; reply: ReplyContext } | { kind: 'quote'; text: string };

/** Keep only what the preview shows, never the entire source row or its attachments. */
export function replyContext(sender: string, markdown: string): ReplyContext {
  return {
    sender: sender.replace(/\s+/g, ' ').trim().slice(0, 80),
    excerpt: replyExcerpt(markdown) || markdown.trim().slice(0, 160).replace(/\s+/g, ' '),
  };
}

export function appendQuote(draft: string, markdown: string): string {
  const gap = !draft || draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n';
  const quote = markdown.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '').replace(/^/gm, '> ');
  return `${draft}${gap}${quote}\n\n`;
}

/** A selection in another row, the work, or the composer is not part of this message. */
export function selectedWords(body: Element | null): string | undefined {
  const selection = body?.ownerDocument.getSelection();
  if (!body || !selection || selection.isCollapsed || selection.rangeCount !== 1
    || !body.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
  const words = selection.toString();
  return words.trim() ? words : undefined;
}
