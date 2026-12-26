import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { CATEGORY_LABELS, groupSlashCommands, type SlashCommandOption } from './slashCommands';

interface SlashMenuProps {
  id: string;
  /** In the order of the list, which is by category. */
  commands: SlashCommandOption[];
  selected: number;
  onApply: (command: SlashCommandOption) => void;
}

/** Less room than this above the box, and the list lies over what is open in it. */
const LEAST = 160;

/** The commands that fit what was typed after a slash: a list above the box, as wide as the box. */
export function SlashMenu({ id, commands, selected, onApply }: SlashMenuProps) {
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const grouped = useMemo(() => groupSlashCommands(commands), [commands]);

  // Something open in the box can leave little room above it
  useLayoutEffect(() => {
    const top = frame.current?.closest('.chat-view, .chat')?.getBoundingClientRect().top ?? 0;
    const box = frame.current?.closest('.box')?.getBoundingClientRect();
    if (!frame.current || !box?.height) return;
    const room = box.top - top - 80;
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
  }, [selected, commands]);

  return (
    <div ref={frame} className="slash surface-float">
      <div id={id} ref={list} role="listbox" aria-label="Slash commands" className="slash-list">
        {[...grouped.entries()].map(([category, options]) => (
          <div key={category} role="group" aria-label={CATEGORY_LABELS[category]}>
            <p className="slash-group type-small">{CATEGORY_LABELS[category]}</p>
            {options.map((option) => {
              const isSelected = commands[selected] === option;
              return (
                <button
                  key={option.command}
                  id={`${id}-${option.command.slice(1)}`}
                  type="button"
                  role="option"
                  aria-label={option.command}
                  aria-selected={isSelected}
                  tabIndex={-1}
                  className="slash-row"
                  // The field keeps the focus and the cursor
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onApply(option)}
                >
                  <span className="slash-name">
                    {option.command}
                    {option.argumentHint && <span className="slash-hint"> {option.argumentHint}</span>}
                  </span>
                  <span className="type-small truncate">{option.description}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
