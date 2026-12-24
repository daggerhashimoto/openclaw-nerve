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
      aria-label="New name"
      className="file-rename"
    />
  );
}
