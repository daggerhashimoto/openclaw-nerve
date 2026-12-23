/**
 * The editor as a page of the side panel: the way back, how much has changed, Discard and Save on
 * top, the notice when the text changed underneath, and the text. Config uses it for a file, Memory for
 * a section.
 *
 * What it edits, where unsaved text is kept and how a save goes is `useTextEdit`'s. It stands in a tab of
 * the panel, so it knows from there whether anything can be saved right now.
 */

import './editor.css';
import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useRef, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { isComposing } from '@/lib/isComposing';
import { linesChanged } from '@/lib/text/lineChanges';
import { PanelBar, PanelScroll } from '../panel/PanelParts';
import { useChanges, usePanel } from '../panel/panelContext';
import { ChangeNotice } from './ChangeNotice';
import { jsonProblemInWords } from './jsonProblem';
import { loadTextEditor } from './loadTextEditor';
import type { TextEditorHandle } from './TextEditor';
import type { TextEdit } from './useTextEdit';

const TextEditor = lazy(loadTextEditor);

export interface EditorPageProps {
  /** From useTextEdit. While its text is not known, only the bar shows. */
  edit: TextEdit;
  /** The words of the way back: "SOUL.md", "Memory". */
  back: string;
  /** Leads back. Escape does too, while nothing has changed. */
  onBack: () => void;
  /** Its name for screen readers: "Text of SOUL.md". */
  label: string;
  /** The agent it belongs to, beside the way back. Only where that is not the one whose chat is open. */
  whose?: string;
  /** After that, in mono: the file that a section is from. */
  place?: string;
  /** Between Discard and Save, while nothing has changed: Memory's bin. */
  tools?: ReactNode;
  /** Where the cursor is at first, as an offset in the text. */
  startAt?: number;
  /** Nothing can be saved here, for this reason, in full sentences. Typing goes on and is kept. */
  refusal?: ReactNode;
  /** It can be read and not changed. */
  readOnly?: boolean;
  /** When it changed underneath, and who did it when that is known. */
  changed?: { at: number | null; by?: string | null };
  /** What it is, for the notice: "This file changed". */
  what?: string;
  /** The text is not there any more. */
  gone?: boolean;
  ref?: Ref<TextEditorHandle>;
}

export function EditorPage({
  edit, back, onBack, label, whose, place, tools, startAt, refusal, readOnly = false, changed, what, gone = false, ref,
}: EditorPageProps) {
  const { tell } = usePanel();
  const changing = useChanges();
  const editor = useRef<TextEditorHandle>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const noticeBox = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => ({
    focus: () => editor.current?.focus(),
    goTo: (offset) => editor.current?.goTo(offset),
  }), []);

  const { text, dirty, known, changes, notice, problem, failure, saving, justSaved } = edit;
  const wait = notice !== null;

  const save = () => {
    // What stands in the way is where the focus goes, so the press is never for nothing
    if (wait) noticeBox.current?.querySelector<HTMLElement>('button')?.focus();
    else if (problem) editor.current?.goTo(problem.offset);
    else void edit.save();
  };
  /** Lets go of what was typed and offers it back. */
  const drop = (letGo: () => () => void, words: string) => {
    const undo = letGo();
    editor.current?.focus();
    tell({ text: words, undo: () => { undo(); editor.current?.focus(); } });
  };
  const choose = (way: () => void) => {
    way();
    editor.current?.focus();
  };

  // The focus is in the text once it is there. A frame later than the page, which has a focus of its own to give.
  const attachEditor = useCallback((handle: TextEditorHandle | null) => {
    editor.current = handle;
    if (handle) requestAnimationFrame(() => { if (editor.current === handle) handle.focus(); });
  }, []);

  // The notice takes its place from the top of the text, and the lines on screen stay where they are
  const noticeHeight = useRef(0);
  useEffect(() => {
    const height = noticeBox.current?.offsetHeight ?? 0;
    const grown = height - noticeHeight.current;
    noticeHeight.current = height;
    if (grown !== 0 && scroll.current && scroll.current.scrollTop > 0) scroll.current.scrollTop += grown;
  }, [wait]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (isComposing(event)) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      event.stopPropagation();
      // As a press on the button, so it also says what the button says when nothing can be saved
      if (!event.repeat) saveButton.current?.click();
      return;
    }
    if (event.key !== 'Escape') return;
    // Used up here either way, so it never stops a reply. The text closes its own search with it.
    const taken = event.defaultPrevented;
    event.preventDefault();
    event.stopPropagation();
    if (!taken && !dirty) onBack();
  };

  const word = dirty ? linesChanged(changes.count) || 'Unsaved changes' : justSaved ? 'Saved' : '';
  const ready = dirty && known && !wait && !problem && !refusal;
  const trouble = refusal ?? (failure !== null ? `Not saved. ${failure} Your text is still here.` : null);

  return (
    <div className="editor-page" data-owns-escape="" onKeyDown={onKeyDown}>
      <PanelBar className="editor-bar">
        <ToolButton icon={ChevronLeft} label={back} word={<span className="editor-name">{back}</span>} className="editor-back" data-panel-back="" onClick={onBack} />
        {whose && <span className="type-mono editor-whose text-foreground">{whose}</span>}
        {place && <span className="type-mono editor-place text-foreground">{place}</span>}
        <span className={`type-small editor-word ${dirty ? 'text-live-text' : ''}`} role="status">
          {word.split(/ (?=changed$)/).map((part, i) => <span key={part}>{i > 0 && ' '}{part}</span>)}
        </span>
        {dirty && <ToolButton label="Discard" word onClick={() => drop(edit.discard, 'Your changes are discarded.')} />}
        {!dirty && tools}
        {!readOnly && (
          <Button
            ref={saveButton}
            size="row"
            variant={ready || wait ? 'main' : 'outline'}
            keycap="⌘S"
            title="Save (⌘S, or Ctrl+S)"
            busy={saving}
            {...changing}
            {...(refusal || !known ? { 'aria-disabled': true } : {})}
            onClick={save}
          >
            Save
          </Button>
        )}
      </PanelBar>
      {wait && (
        <div ref={noticeBox} className="editor-notice">
          <ChangeNotice
            change={notice}
            at={changed?.at ?? null}
            by={changed?.by}
            what={what}
            gone={gone}
            unsure={edit.baseUnknown}
            onKeepBoth={() => choose(edit.keepBoth)}
            onKeepMine={() => choose(edit.keepMine)}
            onTakeNew={() => drop(edit.takeNew, gone ? 'Your text is discarded.' : 'This is the new version.')}
          />
        </div>
      )}
      <PanelScroll ref={scroll} className="editor-scroll">
        {text !== null && (
          <Suspense fallback={null}>
            <TextEditor
              ref={attachEditor}
              value={text}
              onChange={edit.type}
              label={label}
              json={edit.json}
              readOnly={readOnly}
              changes={changes}
              startAt={startAt}
            />
          </Suspense>
        )}
      </PanelScroll>
      {trouble ? (
        <p className="editor-trouble type-text text-editor-error" role="alert"><Lamp state="error" /><span>{trouble}</span></p>
      ) : problem && (
        <p className="editor-trouble type-text text-editor-error" role="status"><Lamp state="error" /><span>{jsonProblemInWords(problem)}</span></p>
      )}
    </div>
  );
}
