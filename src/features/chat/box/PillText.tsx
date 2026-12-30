import { Fragment, useLayoutEffect, useRef, type RefObject } from 'react';
import { pillSegments } from './pills';
import './box.css';

interface PillTextProps {
  text: string;
  agentIds: ReadonlySet<string>;
  /** The skill names that wear a pill, lowercased; absent where no skills are known. */
  skills?: ReadonlySet<string>;
  source: RefObject<HTMLTextAreaElement | null>;
  className: string;
}

/** Backgrounds only: the native textarea owns every glyph, caret, selection and clipboard byte. */
export function PillText({ text, agentIds, skills, source, className }: PillTextProps) {
  const mirror = useRef<HTMLDivElement>(null);
  const segments = pillSegments(text, agentIds, skills);
  const hasPills = segments.some((segment) => segment.kind === 'pill');

  useLayoutEffect(() => {
    const field = source.current;
    const background = mirror.current;
    if (!field || !background) return;
    // clientWidth is the space inside the border, and the mirror draws its own: add them back
    const style = getComputedStyle(background);
    const borderX = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
    const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
    const follow = () => {
      background.style.width = `${field.clientWidth + borderX}px`;
      background.style.height = `${field.clientHeight + borderY}px`;
      background.scrollTop = field.scrollTop;
      background.scrollLeft = field.scrollLeft;
    };
    follow();
    field.addEventListener('scroll', follow);
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(follow) : null;
    resize?.observe(field);
    return () => {
      field.removeEventListener('scroll', follow);
      resize?.disconnect();
    };
  }, [source, hasPills]);

  useLayoutEffect(() => {
    if (!source.current || !mirror.current) return;
    mirror.current.scrollTop = source.current.scrollTop;
    mirror.current.scrollLeft = source.current.scrollLeft;
  }, [source, text]);

  if (!hasPills) return null;
  return (
    <div ref={mirror} aria-hidden="true" style={{ color: 'transparent' }} className={`pill-mirror ${className}`}>
      {segments.map((segment, index) => (
        segment.kind === 'pill'
          ? <span key={index} className={`pill pill-${segment.pill}`}>{segment.text}</span>
          : <Fragment key={index}>{segment.text}</Fragment>
      ))}
      {text.endsWith('\n') && '\u200b'}
    </div>
  );
}
