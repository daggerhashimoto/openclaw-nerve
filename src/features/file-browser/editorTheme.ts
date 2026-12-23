/**
 * The colors of every CodeMirror editor in Nerve: the file tabs, and the editor of the side panel
 * (`workspace/editor`), which adds its own measures.
 *
 * There is no color value here. All of them are the `--editor-*` and `--color-*` tokens of
 * `src/lib/themes.ts`, so an editor follows the theme by itself. Marks and numbers take the blue of a
 * sign, names a lighter blue, strings and code green, and comments step back.
 */

import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

const SIZE = 'var(--editor-font-size, 13px)';
const faint = 'color-mix(in srgb, var(--editor-ink) 14%, transparent)';
const strong = 'color-mix(in srgb, var(--editor-ink) 26%, transparent)';

export const nerveTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--editor-ground)',
    color: 'var(--editor-ink)',
    fontFamily: 'var(--font-mono)',
    fontSize: SIZE,
  },
  // The cursor says where the focus is
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { overflow: 'auto' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--editor-heading)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--editor-heading)' },
  '.cm-gutters': {
    minWidth: '40px',
    backgroundColor: 'var(--editor-ground)',
    borderRight: '1px solid var(--editor-line)',
    color: 'var(--editor-muted)',
  },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--color-hover)' },
  '.cm-activeLineGutter': { color: 'var(--editor-ink)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'var(--editor-selection)' },
  '.cm-selectionMatch': { backgroundColor: faint },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: strong },
  '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'transparent', color: 'var(--editor-error)' },
  '.cm-searchMatch': { backgroundColor: 'var(--editor-changed)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--editor-selection)' },
  '.cm-panels': { backgroundColor: 'var(--color-background)', color: 'var(--color-foreground)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--color-border)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--color-border)' },
  '.cm-panel.cm-search': { padding: '6px 8px', fontFamily: 'var(--font-sans)' },
  '.cm-panel.cm-search input': {
    padding: '2px 6px',
    border: '1px solid var(--color-input)',
    borderRadius: '4px',
    backgroundColor: 'var(--color-sheet)',
    color: 'var(--color-foreground)',
    fontFamily: 'var(--font-mono)',
    fontSize: SIZE,
  },
  '.cm-panel.cm-search input[type="checkbox"]': { accentColor: 'var(--color-primary)' },
  '.cm-panel.cm-search button': {
    padding: '2px 8px',
    border: '1px solid var(--color-edge-soft)',
    borderRadius: '4px',
    backgroundColor: 'var(--color-sheet)',
    backgroundImage: 'none',
    color: 'var(--color-heading)',
    fontFamily: 'var(--font-sans)',
    fontSize: '0.8667rem',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search button:is(:hover, :active)': { backgroundColor: 'var(--color-hover)', backgroundImage: 'none' },
  '.cm-panel.cm-search button[name="close"]': {
    padding: '2px 8px',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'var(--color-muted-foreground)',
    fontSize: SIZE,
  },
  '.cm-panel.cm-search button[name="close"]:hover': { backgroundColor: 'var(--color-hover)', color: 'var(--color-heading)' },
  '.cm-panel.cm-search label': { color: 'var(--color-muted-foreground)', fontSize: '0.8667rem' },
  '.cm-tooltip': {
    border: '1px solid var(--color-plate-line)',
    borderRadius: '4px',
    backgroundColor: 'var(--color-popover)',
    color: 'var(--color-foreground)',
  },
  '.cm-foldPlaceholder': {
    border: '1px solid var(--editor-line)',
    borderRadius: '2px',
    backgroundColor: 'transparent',
    color: 'var(--editor-muted)',
  },
});

const mark = 'var(--editor-mark)';
const name = 'var(--editor-name)';
const code = 'var(--editor-code)';

/** Later entries win where two fit, so the sign of a heading stays a sign and bold words read as bold. */
export const nerveHighlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.heading, color: 'var(--editor-heading)' },
    { tag: [t.comment, t.quote], color: 'var(--editor-muted)' },
    { tag: [t.keyword, t.modifier, t.self, t.operator, t.punctuation, t.meta, t.annotation, t.number, t.bool, t.null, t.atom, t.unit, t.color], color: mark },
    {
      tag: [t.propertyName, t.attributeName, t.typeName, t.className, t.tagName, t.namespace, t.macroName, t.labelName,
        t.function(t.variableName), t.function(t.propertyName), t.standard(t.name), t.constant(t.name)],
      color: name,
    },
    { tag: [t.string, t.special(t.string), t.character, t.regexp, t.escape, t.monospace, t.inserted], color: code },
    { tag: [t.url, t.link], color: name },
    { tag: t.processingInstruction, color: mark },
    { tag: t.strong, color: 'var(--editor-heading)' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strikethrough, textDecoration: 'line-through' },
    { tag: [t.deleted, t.invalid], color: 'var(--editor-error)' },
  ]),
);
