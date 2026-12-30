import { useLayoutEffect, useRef, type ReactNode } from 'react';
import './box.css';

interface TokenMenuProps {
  id: string;
  label: string;
  children: ReactNode;
}

/** The same anchor, viewport and keyboard scrolling for commands, agents and skills. */
export function TokenMenu({ id, label, children }: TokenMenuProps) {
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const field = frame.current?.closest('.box, .desk-ask-plate, .desk-field-form');
    if (!frame.current || !field) return;
    const above = frame.current.closest('.chat-view, .chat, .desk')?.getBoundingClientRect().top ?? 0;
    const box = field.getBoundingClientRect();
    if (!box.height) return;
    const room = box.top - above - 80;
    frame.current.toggleAttribute('data-over', room < 160);
    if (room >= 160) frame.current.style.setProperty('--slash-room', `${room}px`);
  }, []);

  useLayoutEffect(() => {
    const menu = list.current;
    const option = menu?.querySelector('[aria-selected="true"]');
    if (!menu || !option) return;
    const menuRect = menu.getBoundingClientRect();
    const optionRect = option.getBoundingClientRect();
    if (optionRect.top < menuRect.top) menu.scrollTop -= menuRect.top - optionRect.top;
    else if (optionRect.bottom > menuRect.bottom) menu.scrollTop += optionRect.bottom - menuRect.bottom;
  }, [children]);

  return (
    <div ref={frame} className="slash surface-float">
      <div id={id} ref={list} role="listbox" aria-label={label} className="slash-list">{children}</div>
    </div>
  );
}
