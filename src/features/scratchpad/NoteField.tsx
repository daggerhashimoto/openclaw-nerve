import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { cn } from '@/lib/utils';

interface NoteFieldProps {
  value: string;
  onChange: (text: string) => void;
  /** Enter. Shift+Enter adds a line. */
  onEnter: () => void;
  label: string;
  placeholder?: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
  /** A status line above the text, inside the window. */
  header?: ReactNode;
  /** The controls under the text, inside the window. */
  children: ReactNode;
  className?: string;
  textClassName?: string;
}

/** An operator window (DESIGN.md, The Window Rule) that grows with the note in it. */
export function NoteField({
  value, onChange, onEnter, label, placeholder, readOnly, autoFocus, ref, header, children, className, textClassName,
}: NoteFieldProps) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => textRef.current!, []);

  const resize = useCallback(() => {
    const field = textRef.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight}px`;
  }, []);

  useLayoutEffect(resize, [resize, value]);

  useEffect(() => {
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', resize);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('orientationchange', resize);
    };
  }, [resize]);

  useLayoutEffect(() => {
    const field = textRef.current;
    if (!autoFocus || !field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [autoFocus]);

  return (
    <div className={cn('nerve-window-frame', className)}>
      <div className="nerve-window flex min-h-0 flex-auto flex-col rounded-[3px]">
        {header}
        <textarea
          ref={textRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onEnter();
          }}
          rows={1}
          aria-label={label}
          placeholder={placeholder}
          readOnly={readOnly}
          className={cn(
            'block min-h-0 w-full shrink resize-none overflow-y-auto scratchpad-scroll border-0 bg-transparent px-3 py-2 text-foreground outline-none placeholder:text-muted-foreground',
            textClassName,
          )}
        />
        {children}
      </div>
    </div>
  );
}
