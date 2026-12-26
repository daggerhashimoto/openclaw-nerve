import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Whose box it is: the agent's name and the letters of its key. */
export interface BoxAgent {
  name: string;
  letters: string;
  id?: string;
}

interface NeedFrameProps extends Omit<ComponentProps<'section'>, 'title'> {
  state: 'operator' | 'error';
  title: ReactNode;
  /** After the title, on its line: the time left, arrows, words. */
  aside?: ReactNode;
  /** At the end of its line, for what is not needed at first sight. */
  beside?: ReactNode;
}

/** What the agent needs, at the top of the box: a title in the heading face, and what to do about it. */
export function NeedFrame({ state, title, aside, beside, className, children, ...props }: NeedFrameProps) {
  return (
    <section className={cn('box-need', className)} data-tone={state} {...props}>
      <div className="box-need-head">
        <h2 className="type-title">{title}</h2>
        {(aside || beside) && <div className="box-need-aside">{aside}{beside}</div>}
      </div>
      {children}
    </section>
  );
}
