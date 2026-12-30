import { useMemo } from 'react';
import { TokenMenu } from './TokenMenu';
import { CATEGORY_LABELS, groupSlashCommands, type SlashCommandOption } from './slashCommands';

interface SlashMenuProps {
  id: string;
  /** In the order of the list, which is by category. */
  commands: SlashCommandOption[];
  selected: number;
  onApply: (command: SlashCommandOption) => void;
}

/** The commands that fit what was typed after a slash. */
export function SlashMenu({ id, commands, selected, onApply }: SlashMenuProps) {
  const grouped = useMemo(() => groupSlashCommands(commands), [commands]);
  return (
    <TokenMenu id={id} label="Slash commands">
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
    </TokenMenu>
  );
}
