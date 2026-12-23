import { useEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { PanelPart, useChanges } from '@/features/workspace/panel';
import type { KanbanTask } from '../types';
import type { EditResult } from '../hooks/useTaskEdit';
import type { TaskDraft } from '../lib/taskDrafts';
import { TaskText } from './TaskText';

const LONGEST_TEXT = 10_000;

interface AskedPartProps {
  task: KanbanTask;
  /** Nobody works on it yet, so what is asked can still change. */
  open: boolean;
  draft: TaskDraft['asked'];
  onDraft: (draft: TaskDraft['asked']) => void;
  onSave: (text: string, base: string) => Promise<EditResult>;
}

/** What is asked. While it can change, a press opens it where it stands, and Enter saves it. */
export function AskedPart({ task, open, draft, onDraft, onSave }: AskedPartProps) {
  const changes = useChanges();
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<{ words: string; theirs?: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const pen = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  const pressed = useRef(false);
  const writing = open && draft !== undefined;
  const text = task.description ?? '';

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  // A draft that waits here from an earlier look does not take the focus
  useEffect(() => {
    if (!pressed.current) return;
    if (writing) {
      const { current } = box;
      current?.focus({ preventScroll: true });
      current?.setSelectionRange(current.value.length, current.value.length);
    } else {
      pressed.current = false;
      pen.current?.focus({ preventScroll: true });
    }
  }, [writing]);

  if (!open) return text.trim() ? <PanelPart name="Asked"><TaskText text={text} className="type-reading" /></PanelPart> : null;

  const edit = () => {
    if (changes['aria-disabled']) return;
    pressed.current = true;
    onDraft({ text, base: text });
  };
  const close = () => {
    setSaid(null);
    onDraft(undefined);
  };
  const save = async () => {
    if (!draft || saving) return;
    const next = draft.text.trim();
    if (next === draft.base.trim()) return close();
    setSaving(true);
    const saved = await onSave(next, draft.base);
    if (!alive.current) {
      if (saved.result === 'saved') onDraft(undefined);
      return;
    }
    setSaving(false);
    if (saved.result === 'saved') close();
    else if (saved.result === 'clash') {
      const theirs = saved.latest.description ?? '';
      onDraft({ text: draft.text, base: theirs });
      setSaid({ words: 'Somebody changed this meanwhile. Save again to keep your text.', theirs });
    } else setSaid({ words: `This was not saved. ${saved.words}` });
  };

  return (
    <PanelPart name="Asked">
      {writing ? (
        <div className="asked-edit" data-owns-escape="">
          <textarea
            ref={box}
            rows={2}
            className="asked-box"
            aria-label="What is asked"
            aria-describedby={said ? 'asked-said' : undefined}
            placeholder="What should come out of it?"
            maxLength={LONGEST_TEXT}
            readOnly={saving}
            value={draft.text}
            onChange={(event) => onDraft({ text: event.target.value, base: draft.base })}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void save();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
              }
            }}
          />
          {said && (
            <p id="asked-said" role="alert" className="type-small mt-[0.5333rem] text-red-text">
              {said.words}{' '}
              {said.theirs !== undefined && <WordButton onClick={close}>Take theirs</WordButton>}
            </p>
          )}
          {said?.theirs && <blockquote className="asked-theirs type-small">{said.theirs}</blockquote>}
          <div className="flex items-center gap-[0.4rem] pb-[0.9333rem] pt-[0.8rem]">
            <Button {...changes} variant="main" size="row" keycap="↵" busy={saving} onClick={() => void save()}>Save</Button>
            <ToolButton label="Cancel" word onClick={close} />
          </div>
        </div>
      ) : (
        <div
          className="asked-line"
          {...changes}
          aria-disabled={undefined}
          onClick={(event) => {
            // Links stay links, and marking words is not a press
            if ((event.target instanceof Element && event.target.closest('a, button')) || window.getSelection()?.toString()) return;
            edit();
          }}
        >
          {text.trim() ? <TaskText text={text} /> : <p className="text-muted-foreground">Say what should come out of it</p>}
          <button ref={pen} type="button" className="asked-pen" aria-label="Change what is asked" title="Change" {...changes} onClick={edit}>
            <Pencil aria-hidden="true" />
          </button>
        </div>
      )}
    </PanelPart>
  );
}
