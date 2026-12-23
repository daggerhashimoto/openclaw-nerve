import { useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Lamp } from '@/components/ui/Lamp';
import { themeNames, themes, type ThemeName } from '@/lib/themes';

interface ThemePickerProps {
  value: ThemeName;
  onChange: (theme: ThemeName) => void;
}

/**
 * The themes side by side, each drawn in its own colors, so that one can be judged before it is
 * picked. A radio group: one Tab press reaches it, and the arrows move and pick.
 */
export function ThemePicker({ value, onChange }: ThemePickerProps) {
  const group = useRef<HTMLDivElement>(null);

  function move(event: KeyboardEvent<HTMLDivElement>) {
    const at = themeNames.indexOf(value);
    const count = themeNames.length;
    const to = {
      ArrowRight: (at + 1) % count, ArrowDown: (at + 1) % count, ArrowLeft: (at - 1 + count) % count, ArrowUp: (at - 1 + count) % count, Home: 0, End: count - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    onChange(themeNames[to]);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
  }

  return (
    <div ref={group} role="radiogroup" aria-label="Theme" className="theme-picks" onKeyDown={move}>
      {themeNames.map((name) => {
        const { label, colors, scheme } = themes[name];
        const picked = name === value;
        const own = { ...colors, colorScheme: scheme } as CSSProperties;
        return (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={picked}
            aria-label={label}
            tabIndex={picked ? 0 : -1}
            className="theme-pick"
            onClick={() => onChange(name)}
          >
            <span className="theme-sample" style={own} aria-hidden="true">
              <AgentKey name="Nerve" letters="N" size={22} decorative />
              <span className="theme-sample-lines"><i /><i /></span>
              <span className="theme-sample-foot">
                <Lamp state="live" /><Lamp state="operator" /><Lamp state="error" /><b />
              </span>
            </span>
            <span className="theme-pick-name type-text">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
