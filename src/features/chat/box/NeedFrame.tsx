import type { ComponentProps, ReactNode } from 'react';
import { AgentKey } from '@/components/ui/AgentKey';
import { cn } from '@/lib/utils';

/** Whose box it is: the agent's name and the letters of its key. */
export interface BoxAgent {
  name: string;
  letters: string;
  id?: string;
}

interface NeedFrameProps extends Omit<ComponentProps<'section'>, 'title'> {
  agent: BoxAgent;
  state: 'operator' | 'error';
  title: ReactNode;
  /** After the title, on its line: the time left, arrows, words. */
  aside?: ReactNode;
  /** Under the key, for what is not needed at first sight. */
  beside?: ReactNode;
}

/** What the agent needs, at the top of the box: its key, a title in serif, and what to do about it. */
export function NeedFrame({ agent, state, title, aside, beside, className, children, ...props }: NeedFrameProps) {
  return (
    <section className={cn('box-need', className)} {...props}>
      <div className="box-need-key">
        <AgentKey name={agent.name} letters={agent.letters} agentId={agent.id} state={state} decorative />
        {beside}
      </div>
      <div className="box-need-body">
        <div className="box-need-head">
          <h2 className="type-title">{title}</h2>
          {aside}
        </div>
        {children}
      </div>
    </section>
  );
}
