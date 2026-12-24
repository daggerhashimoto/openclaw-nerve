/**
 * How an editor treats the ends of lines, for the file tabs and the side panel alike.
 *
 * Its text has plain `\n` between lines. `editorText` makes that out of a file, and `keepLineEnds` puts the
 * line ends of the file back into what was typed. A carriage return that ends no line, as programs write to
 * draw a line again, is a character of its line like any other: left to itself the editor would break the
 * line there, and a file that nobody touched would count as changed.
 */

import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, highlightSpecialChars } from '@codemirror/view';

export const editorText = (text: string) => text.replace(/\r\n/g, '\n');

export const plainLineEnds: Extension = [
  EditorState.lineSeparator.of('\n'),
  // What comes from outside has line ends of its own, which are none of this file's
  EditorView.clipboardInputFilter.of((pasted) => pasted.replace(/\r\n?/g, '\n')),
  // It has no width, so the words around it would seem to be one
  highlightSpecialChars({ specialChars: /\r/g }),
  EditorView.theme({ '&.cm-editor .cm-specialChar': { color: 'var(--editor-muted)' } }),
];
