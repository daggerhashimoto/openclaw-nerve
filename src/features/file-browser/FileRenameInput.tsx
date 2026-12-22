import { isComposing } from '@/lib/isComposing';

/** The field a file or folder name turns into while it is renamed. */
export function FileRenameInput({ value, onChange, onCommit, onCancel }: {
  value: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  return (
    <input
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (isComposing(e)) return;
        if (e.key === 'Enter') onCommit();
        if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      }}
      onBlur={onCommit}
      onClick={(e) => e.stopPropagation()}
      className="flex-1 min-w-0 rounded-sm border border-input bg-background px-1 py-0 text-[0.867rem] leading-5 text-foreground focus:outline-none focus:border-ring"
    />
  );
}
