/** For tests that use the editor. jsdom has no layout, so typing goes in as the editor's own change. */

import { EditorView } from '@codemirror/view';
import { act, screen } from '@testing-library/react';

/** What CodeMirror measures, and jsdom does not have. Call it once before the tests of a file. */
export function stubTextLayout(): void {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}

/** The open editor with this name, once it is loaded. */
export async function openEditor(label: string): Promise<EditorView> {
  const view = EditorView.findFromDOM(await screen.findByRole('textbox', { name: label }));
  if (!view) throw new Error(`No editor is called ${label}`);
  return view;
}

/** Types at the end, or in place of the first `instead` in the text. */
export function typeInto(view: EditorView, insert: string, instead?: string): void {
  const text = view.state.doc.toString();
  const from = instead === undefined ? text.length : text.indexOf(instead);
  if (from < 0) throw new Error(`The text does not have ${JSON.stringify(instead)}`);
  act(() => { view.dispatch({ changes: { from, to: from + (instead?.length ?? 0), insert }, userEvent: 'input.type' }); });
}
