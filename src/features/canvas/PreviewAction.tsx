import { useContext } from 'react';
import { demoTiming, htmlPath } from './catalog';
import { OpenCanvas } from './useCanvas';

export function PreviewAction({ href }: { href: string }) {
  const open = useContext(OpenCanvas);
  const path = htmlPath(href);
  if (!open || !path) return null;
  return (
    <button type="button" className="ml-2 rounded-sm border border-border px-3 py-1 text-sm text-foreground hover:bg-muted max-[900px]:min-h-11"
      onClick={event => href === demoTiming.path ? open(event.currentTarget) : open(event.currentTarget, path)}>
      Preview
    </button>
  );
}
