import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MentionAgent } from './mentions';
import './box.css';

interface MentionMenuProps {
  id: string;
  /** The agents that answer to what was typed, in the order of the list. */
  options: readonly MentionAgent[];
  selected: number;
  /** Which row was pressed, as the caller keeps the choice by index. */
  onPick: (index: number) => void;
}

/** Less room than this above the box, and the list lies over what is open in it. */
const LEAST = 160;

/** The agents that answer to what was typed after an `@`: a list above the box, as wide as the box. */
export function MentionMenu({ id, options, selected, onPick }: MentionMenuProps) {
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const field = frame.current?.closest('.box, .desk-ask-plate, .desk-field-form');
    if (!frame.current || !field) return;
    const above = frame.current.closest('.chat-view, .chat, .desk')?.getBoundingClientRect().top ?? 0;
    const box = field.getBoundingClientRect();
    if (!box.height) return;
    const room = box.top - above - 80;
    frame.current.toggleAttribute('data-over', room < LEAST);
    if (room >= LEAST) frame.current.style.setProperty('--slash-room', `${room}px`);
  }, []);

  useEffect(() => {
    const menu = list.current;
    const option = menu?.querySelector('[aria-selected="true"]');
    if (!menu || !option) return;
    const menuRect = menu.getBoundingClientRect();
    const optionRect = option.getBoundingClientRect();
    if (optionRect.top < menuRect.top) menu.scrollTop -= menuRect.top - optionRect.top;
    else if (optionRect.bottom > menuRect.bottom) menu.scrollTop += optionRect.bottom - menuRect.bottom;
  }, [selected, options]);

  return (
    <div ref={frame} className="slash surface-float">
      <div id={id} ref={list} role="listbox" aria-label="Agent mentions" className="slash-list">
        {options.map((agent, index) => (
          <button
            key={agent.id}
            id={`${id}-${index}`}
            type="button"
            role="option"
            aria-label={`@${agent.id}`}
            aria-selected={index === selected}
            tabIndex={-1}
            className="slash-row"
            // The field keeps the focus and the cursor
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(index)}
          >
            <Avatar agent={agent} />
            <span className="slash-name">@{agent.id}</span>
            <span className="type-small truncate">{agent.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** The agent's picture over its letter; the letter shows until the picture has loaded. */
function Avatar({ agent }: { agent: MentionAgent }) {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  return (
    <span className="slash-avatar" aria-hidden="true">
      {state !== 'failed' && (
        <img
          src={`/api/agent-avatar/${encodeURIComponent(agent.id)}`}
          alt=""
          loading="lazy"
          onLoad={() => setState('loaded')}
          onError={() => setState('failed')}
        />
      )}
      <span hidden={state === 'loaded'}>{(agent.name || agent.id).trim().slice(0, 1).toUpperCase() || '?'}</span>
    </span>
  );
}
