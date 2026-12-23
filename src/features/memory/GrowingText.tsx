import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

interface GrowingTextProps extends Omit<ComponentProps<'textarea'>, 'value'> {
  value: string;
}

/** A text box as high as its words. The same words stand behind it unseen, and the browser measures those. */
export function GrowingText({ value, className, ...props }: GrowingTextProps) {
  return (
    <div className={cn('memory-grow', className)} data-text={value || props.placeholder}>
      <textarea rows={1} value={value} {...props} />
    </div>
  );
}
