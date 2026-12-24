import { useImperativeHandle, useLayoutEffect, useRef, type ComponentProps, type Ref } from 'react';

interface SecretFieldProps extends Omit<ComponentProps<'input'>, 'value' | 'defaultValue' | 'type' | 'onChange' | 'ref'> {
  ref?: Ref<HTMLInputElement>;
  value: string;
  onValue: (value: string) => void;
}

/**
 * A field for a private answer. The browser masks it, and its text is only ever set as a property:
 * a `value` that React keeps would also be written into the page's markup.
 */
export function SecretField({ ref, value, onValue, ...props }: SecretFieldProps) {
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current as HTMLInputElement, []);
  useLayoutEffect(() => {
    if (field.current && field.current.value !== value) field.current.value = value;
  }, [value]);
  return (
    <input
      ref={field}
      type="password"
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      onInput={(event) => onValue(event.currentTarget.value)}
      {...props}
    />
  );
}
