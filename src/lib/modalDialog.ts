/**
 * The dialogs that hold the page while they show, in the three ways this app draws them:
 *
 * - by hand, which say `aria-modal` (Settings, a confirm, the call screen, and the task drawer,
 *   which drops it when closed);
 * - with Radix, which traps focus without saying `aria-modal`, so its content slot tells;
 * - with the browser's own `<dialog>`, which says only that it is `open` (the cron job form).
 *
 * The sheet of an incoming call says `aria-modal="false"`: the page stays usable around it.
 */
export const MODAL_DIALOG_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
  '[role="dialog"][data-slot="dialog-content"]',
  'dialog[open]',
].join(', ');

/** True while a dialog holds the page: keys and focus are its own, not the page's behind it. */
export function isModalDialogOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector(MODAL_DIALOG_SELECTOR) !== null;
}
