/**
 * The text of the editor: CodeMirror with line numbers, a blue bar beside every line a save would
 * change, and enough color to find your way. It grows with its text and lets the page around it scroll.
 *
 * Load it lazily (`EditorPage` does), so CodeMirror is fetched only when somebody edits.
 */

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { Annotation, Compartment, EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField, type Extension, type Text } from '@codemirror/state';
import { EditorView, GutterMarker, gutter, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';
import { nerveHighlighting, nerveTheme } from '@/features/file-browser/editorTheme';
import { getLanguageExtension } from '@/features/file-browser/utils/languageMap';
import type { LineChanges } from '@/lib/text/lineChanges';
import { textChanges } from './textChanges';

export interface TextEditorHandle {
  focus: () => void;
  /** Puts the cursor at a place in the text and brings it into view. */
  goTo: (offset: number) => void;
}

export interface TextEditorProps {
  /** The text. When it changes from outside, only the lines that differ are replaced. */
  value: string;
  /** Hears what was typed, with plain `\n` line ends. */
  onChange: (text: string) => void;
  /** Its name for screen readers: "Text of SOUL.md". */
  label: string;
  json?: boolean;
  readOnly?: boolean;
  /** The lines with a bar. */
  changes: LineChanges;
  /** Where the cursor is at first, in `value`. */
  startAt?: number;
  ref?: Ref<TextEditorHandle>;
}

/** An editor has one kind of line end. The ones of the file are put back in `useTextEdit`. */
const plain = (text: string) => text.replace(/\r\n/g, '\n');

/** Marks what came from outside, so it is not taken for typing. */
const fromOutside = Annotation.define<boolean>();

// ─── The bars beside changed lines ───

class Bar extends GutterMarker {
  elementClass: string;
  constructor(elementClass: string) {
    super();
    this.elementClass = elementClass;
  }
  eq(other: Bar) { return other.elementClass === this.elementClass; }
}
const CHANGED = new Bar('te-changed');
const GONE_BELOW = new Bar('te-gone-below');
const GONE_ABOVE = new Bar('te-gone-above');

const showChanges = StateEffect.define<LineChanges>();

function barsFor(doc: Text, { lines, gaps }: LineChanges): RangeSet<GutterMarker> {
  const marks: { line: number; mark: Bar }[] = [
    ...lines.map((line) => ({ line, mark: CHANGED })),
    ...gaps.map((line) => (line === 0 ? { line: 1, mark: GONE_ABOVE } : { line, mark: GONE_BELOW })),
  ];
  const bars = new RangeSetBuilder<GutterMarker>();
  for (const { line, mark } of marks.sort((a, b) => a.line - b.line)) {
    if (line > doc.lines) continue;
    const { from } = doc.line(line);
    bars.add(from, from, mark);
  }
  return bars.finish();
}

const bars = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(marks, transaction) {
    let next = marks.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(showChanges)) next = barsFor(transaction.state.doc, effect.value);
    return next;
  },
});

// ─── Measures ───

/** One pixel of the design at a text size of 15. The sides come from editor.css, which knows the panel's width. */
const u = (pixels: number) => `calc(${pixels} * var(--u))`;

const measures = EditorView.theme({
  '&': { flex: '1 0 auto', height: 'auto', fontSize: u(13) },
  '.cm-scroller': { overflow: 'visible', fontFamily: 'var(--font-mono)', lineHeight: u(24), letterSpacing: '0' },
  '.cm-content': { padding: `${u(16)} 0 ${u(40)}` },
  '.cm-line': { padding: '0 var(--editor-end) 0 0' },
  '.cm-gutters': { flex: 'none', width: 'var(--editor-start)', backgroundColor: 'transparent', border: 'none' },
  '.cm-lineNumbers': { flex: 'none', width: 'var(--editor-numbers)' },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0', minWidth: '0', fontSize: u(12), fontVariantNumeric: 'tabular-nums', opacity: '0.75',
  },
  '.te-bars': { position: 'relative', flex: '1 1 auto' },
  '.te-bars .cm-gutterElement': { position: 'relative' },
  '.te-bars .cm-gutterElement::after': {
    position: 'absolute',
    left: 'calc(var(--editor-bar) - var(--editor-numbers))',
    width: u(3),
    backgroundColor: 'var(--editor-cursor)',
  },
  '.te-changed::after': { content: '""', top: '0', bottom: '0' },
  '.te-gone-below:not(.te-changed)::after': { content: '""', height: u(6), bottom: u(-3) },
  '.te-gone-above:not(.te-changed)::after': { content: '""', height: u(6), top: '0' },
});

const reading = (readOnly: boolean): Extension => (readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []);

export function TextEditor({ value, onChange, label, json = false, readOnly = false, changes, startAt, ref }: TextEditorProps) {
  const place = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyPart = useRef(new Compartment());
  const latest = useRef({ value, onChange, label, readOnly, startAt });
  useLayoutEffect(() => {
    latest.current = { value, onChange, label, readOnly, startAt };
  });

  useImperativeHandle(ref, () => ({
    focus: () => viewRef.current?.focus(),
    goTo: (offset) => {
      const view = viewRef.current;
      if (!view) return;
      const at = Math.min(offset, view.state.doc.length);
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) });
      view.focus();
    },
  }), []);

  useLayoutEffect(() => {
    if (!place.current) return;
    const { value: text, label: name, startAt: start = 0, readOnly: locked } = latest.current;
    const doc = plain(text);
    // Counted without the `\r` that the file has and the editor does not
    const at = Math.min(plain(text.slice(0, start)).length, doc.length);
    const view = new EditorView({
      parent: place.current,
      state: EditorState.create({
        doc,
        selection: { anchor: at },
        extensions: [
          EditorState.lineSeparator.of('\n'),
          EditorView.clipboardInputFilter.of((pasted) => pasted.replace(/\r\n?/g, '\n')),
          EditorView.contentAttributes.of({ 'aria-label': name, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
          EditorView.lineWrapping,
          lineNumbers(),
          bars,
          gutter({ class: 'te-bars', markers: (editor) => editor.state.field(bars) }),
          history(),
          search({ top: true }),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          readOnlyPart.current.of(reading(locked)),
          measures,
          nerveTheme,
          nerveHighlighting,
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || update.transactions.every((transaction) => transaction.annotation(fromOutside))) return;
            latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
      ...(at > 0 ? { scrollTo: EditorView.scrollIntoView(at, { y: 'center' }) } : {}),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // The colors come when they are loaded. Typing does not wait for them.
  useEffect(() => {
    let here = true;
    void getLanguageExtension(json ? '.json' : '.md').then((language) => {
      if (here && language) viewRef.current?.dispatch({ effects: StateEffect.appendConfig.of(language) });
    });
    return () => { here = false; };
  }, [json]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: readOnlyPart.current.reconfigure(reading(readOnly)) });
  }, [readOnly]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const edits = textChanges(view.state.doc.toString(), plain(value));
    view.dispatch({ changes: edits, effects: showChanges.of(changes), annotations: [fromOutside.of(true), ...(edits.length > 0 ? [isolateHistory.of('full')] : [])] });
  }, [value, changes]);

  return (
    <div
      ref={place}
      className="text-editor"
      onMouseDown={(event) => {
        // The empty paper below the text belongs to it
        if (event.target !== event.currentTarget && !(event.target instanceof Element && event.target.matches('.cm-editor, .cm-scroller'))) return;
        const view = viewRef.current;
        if (!view) return;
        event.preventDefault();
        view.dispatch({ selection: { anchor: view.state.doc.length } });
        view.focus();
      }}
    />
  );
}

export default TextEditor;
