import { useEffect, useRef, useState } from 'react';
import type { KanbanTask } from '../types';
import type { EditResult } from '../hooks/useTaskEdit';

const LONGEST_TITLE = 500;

/** The title, changed where it stands. Enter or leaving it saves, Escape gives up. */
export function TaskTitle({ task, onSave }: { task: KanbanTask; onSave: (title: string, base: string) => Promise<EditResult> }) {
  // Null while nobody types: then it follows the task
  const [typed, setTyped] = useState<{ text: string; base: string } | null>(null);
  const [said, setSaid] = useState('');
  const givenUp = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const save = async () => {
    if (givenUp.current) {
      givenUp.current = false;
      return;
    }
    const text = typed?.text.replace(/\s+/g, ' ').trim();
    if (!typed || !text || text === typed.base) {
      setTyped(null);
      return;
    }
    const saved = await onSave(text, typed.base);
    if (!alive.current) return;
    if (saved.result === 'saved') {
      // What was typed on while it was saved is a change of its own
      setTyped((now) => (now && now.text !== typed.text ? { text: now.text, base: text } : null));
      setSaid('');
    } else if (saved.result === 'clash') {
      setTyped({ text, base: saved.latest.title });
      setSaid(`Somebody named it “${saved.latest.title}” meanwhile. Press Enter to keep yours, or Escape for theirs.`);
    } else {
      setSaid(`The title was not saved. ${saved.words}`);
    }
  };

  return (
    <>
      <textarea
        rows={1}
        className="task-title type-heading"
        aria-label="Title"
        aria-describedby={said ? 'task-title-said' : undefined}
        maxLength={LONGEST_TITLE}
        value={typed?.text ?? task.title}
        onChange={(event) => setTyped({ text: event.target.value.replace(/\n/g, ' '), base: typed?.base ?? task.title })}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === 'Escape' && typed) {
            // Used up here: the page stays open
            event.preventDefault();
            event.stopPropagation();
            givenUp.current = true;
            setTyped(null);
            setSaid('');
            event.currentTarget.blur();
          }
        }}
      />
      {said && <p id="task-title-said" role="alert" className="type-small text-red-text">{said}</p>}
    </>
  );
}
