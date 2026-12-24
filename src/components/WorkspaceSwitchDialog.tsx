import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';

interface WorkspaceSwitchDialogProps {
  open: boolean;
  targetLabel: string;
  pendingAction: 'save' | 'discard' | null;
  error: string | null;
  onSaveAndSwitch: () => void;
  onDiscardAndSwitch: () => void;
  onCancel: () => void;
}

export function WorkspaceSwitchDialog({
  open,
  targetLabel,
  pendingAction,
  error,
  onSaveAndSwitch,
  onDiscardAndSwitch,
  onCancel,
}: WorkspaceSwitchDialogProps) {
  const busy = pendingAction !== null;
  const targetText = targetLabel.trim() || 'the other agent';

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !busy) onCancel(); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader className="gap-[0.2667rem] text-left">
          <DialogTitle>Some files are not saved</DialogTitle>
          <DialogDescription>
            Save or discard what you changed in this agent's files before you switch to {targetText}.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <p role="alert" className="type-text flex items-baseline gap-[0.6667rem] text-red-text">
            <Lamp state="error" />
            <span className="min-w-0">{error}</span>
          </p>
        )}

        <DialogFooter>
          <Button onClick={onCancel} disabled={busy} className="sm:mr-auto">Cancel</Button>
          <Button onClick={onDiscardAndSwitch} busy={pendingAction === 'discard'} disabled={pendingAction === 'save'}>Discard and switch</Button>
          <Button variant="main" onClick={onSaveAndSwitch} busy={pendingAction === 'save'} disabled={pendingAction === 'discard'}>Save and switch</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
