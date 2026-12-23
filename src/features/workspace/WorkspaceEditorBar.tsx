import { Loader2, Save, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pane } from '@/components/ui/Pane';

interface WorkspaceEditorBarProps {
  dirty: boolean;
  label?: string;
  saving?: boolean;
  saveDisabled: boolean;
  onCancel: () => void;
  onSave: () => void;
}

/** Shared presentation only. Each editor keeps its own draft, permission and save rules. */
export function WorkspaceEditorBar({ dirty, label, saving, saveDisabled, onCancel, onSave }: WorkspaceEditorBarProps) {
  return (
    <div data-dirty={dirty} className="ws-editor-bar flex min-h-[var(--row-unit)] shrink-0 items-center justify-between gap-2 border-t border-border py-1 pl-3 pr-1.5">
      <span role="status" className="flex min-w-0 items-center gap-2 text-[0.8rem] text-muted-foreground">
        <Pane state="off" size="sm" className="nerve-window-pane" />
        <span className="truncate">{dirty ? 'Unsaved changes' : label ? `Editing ${label}` : 'Editing'}</span>
      </span>
      <div className="flex items-center gap-1.5">
        <Button onClick={onCancel} disabled={saving} variant="outline" size="row" title="Esc" className="text-[0.8rem] sm:h-6 sm:px-2">
          <X size={14} /> Cancel
        </Button>
        <Button variant="main" onClick={onSave} disabled={saveDisabled} size="row" title="Ctrl+S" className="text-[0.8rem] sm:h-6 sm:px-2">
          {saving ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <Save size={14} />}
          Save
        </Button>
      </div>
    </div>
  );
}
