import type { ComponentProps, CSSProperties, ReactNode } from 'react';
import { User } from 'lucide-react';
import { cn } from '@/lib/utils';
import { agentKeyColor } from '@/lib/agentKeys';
import type { PaneState } from '@/lib/paneState';

export type AgentKeySize = 22 | 28 | 36;

const DOES: Record<PaneState, string> = {
  live: ', works',
  operator: ', waits for you',
  error: ', failed',
  off: '',
};

interface KeyLook {
  /** The agent's name: always the key's label. */
  name: string;
  /** One or two letters, from agentKeyLetters() over every agent. Without it, the first letter of the name. */
  letters?: string;
  /** What the agent does: live works, operator waits for you, error failed, off rests. */
  state?: PaneState;
  size?: AgentKeySize;
  agentId?: string;
}

function lookOf({ name, letters, state = 'off', size = 28, agentId }: KeyLook) {
  const shown = letters || Array.from(name.trim())[0]?.toUpperCase() || '?';
  const color = agentKeyColor(agentId);
  return {
    shown,
    attributes: {
      'data-state': state,
      'data-size': size,
      'data-letters': shown.length > 1 ? '2' : undefined,
      style: color && state === 'off' ? ({ color } as CSSProperties) : undefined,
    },
  };
}

interface AgentKeyProps extends KeyLook {
  /** Drawn solid blue, as a picked filter is. */
  picked?: boolean;
  /** The name stands right beside it, so screen readers need not hear it twice. */
  decorative?: boolean;
  className?: string;
}

/** An agent, by its first letter; what it does, by the color. */
export function AgentKey({ picked, decorative = false, className, ...look }: AgentKeyProps) {
  const { shown, attributes } = lookOf(look);
  return (
    <span
      className={cn('agent-key', className)}
      {...attributes}
      data-picked={picked ? '' : undefined}
      {...(decorative
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': `${look.name}${DOES[look.state ?? 'off']}`, title: look.name })}
    >
      {shown}
    </span>
  );
}

interface PersonKeyProps {
  /** you: the operator, drawn as a person. nobody: an empty place, dashed. */
  who: 'you' | 'nobody';
  state?: PaneState;
  size?: AgentKeySize;
  decorative?: boolean;
  className?: string;
}

/** The key of a task that no agent has: yours, or nobody's yet. */
export function PersonKey({ who, state = 'off', size = 28, decorative = false, className }: PersonKeyProps) {
  const name = who === 'you' ? 'You' : 'Nobody';
  return (
    <span
      className={cn('agent-key', className)}
      data-state={state}
      data-size={size}
      data-person={who}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': `${name}${DOES[state]}`, title: name })}
    >
      {who === 'you' && <User aria-hidden="true" />}
    </span>
  );
}

interface AgentKeyButtonProps extends KeyLook, Omit<ComponentProps<'button'>, 'name' | 'children'> {
  /** Is it the picked filter? Leave it out for a key that only acts, such as one that opens a chat. */
  picked?: boolean;
  /** One of a radio group instead of a filter that is pressed. */
  radio?: boolean;
  /** What stands in place of the letters under the pointer and the focus, for a key that acts: a play mark. With the class key-acts around it, a whole row does. */
  act?: ReactNode;
}

/** An agent key that is pressed: a filter in a panel's bar, or a way to that agent. Keys stand 4 apart. */
export function AgentKeyButton({ picked, radio = false, act, className, type, name, letters, state, size, agentId, title, ...props }: AgentKeyButtonProps) {
  const { shown, attributes } = lookOf({ name, letters, state, size, agentId });
  return (
    <button
      type={type ?? 'button'}
      className={cn('agent-key reach', className)}
      {...attributes}
      aria-label={`${name}${DOES[state ?? 'off']}`}
      {...(radio ? { role: 'radio', 'aria-checked': picked ?? false } : { 'aria-pressed': picked })}
      title={title ?? name}
      {...props}
    >
      {act ? (
        <>
          <span className="agent-key-letters">{shown}</span>
          <span className="agent-key-act" aria-hidden="true">{act}</span>
        </>
      ) : shown}
    </button>
  );
}

interface KeyWordButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  /** A word in place of a letter: All. */
  children: ReactNode;
  picked?: boolean;
  /** An empty place for something new, such as New agent. */
  dashed?: boolean;
}

/** A key of the same row that is not an agent: All, or a dashed one with a plus. */
export function KeyWordButton({ children, picked, dashed, className, type, ...props }: KeyWordButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      className={cn('agent-key reach', className)}
      data-state="off"
      data-letters={dashed ? undefined : 'word'}
      data-dashed={dashed ? '' : undefined}
      aria-pressed={picked}
      {...props}
    >
      {children}
    </button>
  );
}
