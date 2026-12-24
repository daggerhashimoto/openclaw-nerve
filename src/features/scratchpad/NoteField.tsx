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
  /** A line above the text, on the same plate. */
  header?: ReactNode;
  /** It lies on a window already and draws no plate of its own. */
  bare?: boolean;
  /** The controls under the text, on the same plate. */
  children: ReactNode;
  className?: string;
  textClassName?: string;
}

/** A plate to write on that grows with the note. Its line is blue while the cursor is in it, as every field's. */
export function NoteField({
  value, onChange, onEnter, label, placeholder, readOnly, autoFocus, ref, header, bare = false, children, className, textClassName,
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
    <div className={cn('note-field', !bare && 'surface-plate', className)} data-line={bare ? undefined : 'field'}>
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
        className={cn('note-text', textClassName)}
      />
      {children}
    </div>
  );
}
