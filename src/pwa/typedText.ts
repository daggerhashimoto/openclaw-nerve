/**
 * Whether somebody has written something on this page that a reload would take away. Fields are noted
 * as they are typed in, wherever they are, so no form has to report itself.
 */
type Field = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

const written = new Set<Field>();

function textOf(field: Field): string {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field.value;
  return field.textContent ?? '';
}

function note(event: Event): void {
  const field = event.target;
  if (!(field instanceof HTMLElement)) return;
  if (field instanceof HTMLInputElement && !['text', 'search', 'url', 'email', 'password', 'number', 'tel'].includes(field.type)) return;
  written.add(field);
}

/** Begins to note what is typed. Safe to call more than once. */
export function watchTypedText(): void {
  document.addEventListener('input', note, true);
}

/** Text that was typed still stands in a field: neither sent, nor emptied, nor gone with its form. */
export function holdsTypedText(): boolean {
  for (const field of written) {
    if (field.isConnected && textOf(field).trim() !== '') return true;
    written.delete(field);
  }
  return false;
}
