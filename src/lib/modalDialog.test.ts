import { afterEach, describe, expect, it } from 'vitest';
import { isModalDialogOpen } from './modalDialog';

describe('isModalDialogOpen', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each([
    ['a dialog that says it is modal', '<div role="dialog" aria-modal="true"></div>'],
    ['a confirm', '<div role="alertdialog" aria-modal="true"></div>'],
    ['a Radix dialog, which does not say so', '<div role="dialog" data-slot="dialog-content"></div>'],
    ["the browser's own dialog", '<dialog open></dialog>'],
  ])('is true over %s', (_kind, html) => {
    document.body.innerHTML = html;
    expect(isModalDialogOpen()).toBe(true);
  });

  it.each([
    ['nothing', ''],
    ['a task drawer that is closed', '<div role="dialog"></div>'],
    ['the sheet of an incoming call', '<div role="alertdialog" aria-modal="false"></div>'],
    ["the browser's own dialog, closed", '<dialog></dialog>'],
  ])('is false over %s', (_kind, html) => {
    document.body.innerHTML = html;
    expect(isModalDialogOpen()).toBe(false);
  });
});
