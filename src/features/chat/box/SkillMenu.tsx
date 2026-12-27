import { useEffect, useLayoutEffect, useRef } from 'react';
import type { SkillRef } from './skills';
import './box.css';

interface SkillMenuProps {
  id: string;
  /** The skills that answer to what was typed, in the order of the list. */
  options: readonly SkillRef[];
  selected: number;
  /** Which row was pressed, as the caller keeps the choice by index. */
  onPick: (index: number) => void;
}

/** Less room than this above the box, and the list lies over what is open in it. */
const LEAST = 160;

/** The skills that answer to what was typed after a dollar: a list above the box, as wide as the box. */
export function SkillMenu({ id, options, selected, onPick }: SkillMenuProps) {
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const field = frame.current?.closest('.box, .desk-ask-plate, .desk-field-form');
    if (!frame.current || !field) return;
    const above = frame.current.closest('.chat-view, .chat, .desk')?.getBoundingClientRect().top ?? 0;
    const box = field.getBoundingClientRect();
    if (!box.height) return;
    const room = box.top - above - 80;
    frame.current.toggleAttribute('data-over', room < LEAST);
    if (room >= LEAST) frame.current.style.setProperty('--slash-room', `${room}px`);
  }, []);

  useEffect(() => {
    const menu = list.current;
    const option = menu?.querySelector('[aria-selected="true"]');
    if (!menu || !option) return;
    const menuRect = menu.getBoundingClientRect();
    const optionRect = option.getBoundingClientRect();
    if (optionRect.top < menuRect.top) menu.scrollTop -= menuRect.top - optionRect.top;
    else if (optionRect.bottom > menuRect.bottom) menu.scrollTop += optionRect.bottom - menuRect.bottom;
  }, [selected, options]);

  return (
    <div ref={frame} className="slash surface-float">
      <div id={id} ref={list} role="listbox" aria-label="Skill mentions" className="slash-list">
        {options.map((skill, index) => (
          <button
            key={skill.name}
            id={`${id}-${index}`}
            type="button"
            role="option"
            aria-label={`$${skill.name}`}
            aria-selected={index === selected}
            tabIndex={-1}
            className="slash-row"
            // The field keeps the focus and the cursor
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(index)}
          >
            <span className="slash-avatar slash-skill-avatar" aria-hidden="true">{skill.emoji || '\u2726'}</span>
            <span className="slash-name">{'$' + skill.name}</span>
            <span className="type-small truncate">{skill.description}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
