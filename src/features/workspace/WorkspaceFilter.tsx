import { Search, X } from 'lucide-react';
import { useRef } from 'react';

/** Filter already loaded rows. Escape clears the query before it can dismiss the compact workspace. */
export function WorkspaceFilter({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (query: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const update = (text: string) => {
    const list = input.current?.closest('.ws-scroll');
    if (list) list.scrollTop = 0;
    onChange(text);
  };
  const clear = () => {
    update('');
    input.current?.focus();
  };
  return (
    <div className="ws-filter" onKeyDown={event => {
      if (event.key !== 'Escape' || !value || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      clear();
    }}>
      <Search size={14} aria-hidden="true" />
      <input
        type="text"
        inputMode="search"
        autoComplete="off"
        spellCheck={false}
        ref={input}
        aria-label={label}
        placeholder="Search"
        value={value}
        onChange={event => update(event.target.value)}
      />
      {value && (
        <button type="button" aria-label="Clear search" onClick={clear}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
