import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import type { OpenFile } from './types';

interface FileProblemProps {
  /** What did not work, as in "Failed to load notes.md". */
  title: ReactNode;
  reason?: ReactNode;
  onRetry?: () => void;
  /** Another way out, such as a download. */
  children?: ReactNode;
}

/** In place of a file that could not be opened: what happened, why, and what can be done. */
export function FileProblem({ title, reason, onRetry, children }: FileProblemProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-[0.5333rem] px-[1.6rem] text-center">
      <div className="type-title max-w-full break-words">{title}</div>
      {reason && <div className="type-small max-w-[26rem] break-words">{reason}</div>}
      {onRetry && <Button size="row" className="mt-[0.5333rem]" onClick={onRetry}>Retry</Button>}
      {children}
    </div>
  );
}

/** The same for a text file. Over the size limit, reading it again can only fail the same way, so there is no Retry. */
export function TextFileProblem({ file, onRetry }: { file: OpenFile; onRetry: (path: string) => void }) {
  const tooLarge = file.errorStatus === 413;
  return (
    <FileProblem
      title={tooLarge ? `${file.name} is too large to open` : `Failed to load ${file.name}`}
      reason={file.error}
      onRetry={tooLarge ? undefined : () => onRetry(file.path)}
    />
  );
}
