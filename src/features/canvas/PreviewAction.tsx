import { useContext } from 'react';
import { Button } from '@/components/ui/button';
import { demoTiming, htmlPath } from './catalog';
import { OpenCanvas } from './useCanvas';

export function PreviewAction({ href }: { href: string }) {
  const open = useContext(OpenCanvas);
  const path = htmlPath(href);
  if (!open || !path) return null;
  return (
    <Button size="small" className="ml-[0.5333rem] align-middle"
      onClick={event => href === demoTiming.path ? open(event.currentTarget) : open(event.currentTarget, path)}>
      Preview
    </Button>
  );
}
