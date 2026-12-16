import { useContext } from 'react';
import { demoTiming } from './catalog';
import { OpenCanvas } from './useCanvas';

export function PreviewAction({ href }: { href: string }) {
  const open = useContext(OpenCanvas);
  if (!open || href !== demoTiming.path) return null;
  return (
    <button type="button" className="ml-2 rounded-sm border border-border px-3 py-1 text-sm text-foreground hover:bg-muted max-[900px]:min-h-11"
      onClick={event => open(event.currentTarget)}>
      Preview
    </button>
  );
}
