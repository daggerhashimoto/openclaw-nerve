import { useEffect, useMemo, useRef } from 'react';
import { CATEGORY_LABELS, groupSlashCommands, type SlashCommandOption } from './slashCommands';

interface SlashMenuProps {
  /** In the order of the list, which is by category. */
  commands: SlashCommandOption[];
  selected: number;
  onApply: (command: SlashCommandOption) => void;
}

/** The commands that fit what was typed after a slash: a list above the box, as wide as the box. */
export function SlashMenu({ commands, selected, onApply }: SlashMenuProps) {
  const list = useRef<HTMLDivElement>(null);
  const grouped = useMemo(() => groupSlashCommands(commands), [commands]);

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
    <div className="slash surface-float">
      <div ref={list} role="listbox" aria-label="Slash commands" className="slash-list">
        {[...grouped.entries()].map(([category, options]) => (
          <div key={category} role="group" aria-label={CATEGORY_LABELS[category]}>
            <p className="slash-group type-small">{CATEGORY_LABELS[category]}</p>
            {options.map((option) => {
              const isSelected = commands[selected] === option;
              return (
                <button
                  key={option.command}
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
