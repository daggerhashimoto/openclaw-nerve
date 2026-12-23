import { useCallback, useState, type ComponentProps, type ReactNode } from 'react';
import { Popover as PopoverPrimitive } from 'radix-ui';
import { useBackHandler } from '@/hooks/useBackHandler';
import { cn } from '@/lib/utils';

interface PopoverProps {
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** A small surface beside what opened it, for anything that is not a list of actions. Escape and Android's back button close it, and the focus returns. */
export function Popover({ children, open: openProp, onOpenChange }: PopoverProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const change = useCallback((next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  useBackHandler(open, () => change(false));
  return <PopoverPrimitive.Root open={open} onOpenChange={change}>{children}</PopoverPrimitive.Root>;
}

export function PopoverTrigger({ children }: { children: ReactNode }) {
  return <PopoverPrimitive.Trigger asChild>{children}</PopoverPrimitive.Trigger>;
}

/** What the surface stands beside, when that is not the trigger. */
export function PopoverAnchor({ children }: { children: ReactNode }) {
  return <PopoverPrimitive.Anchor asChild>{children}</PopoverPrimitive.Anchor>;
}

/** Give it an aria-label or aria-labelledby: it is a dialog of its own. */
export function PopoverContent({ className, align = 'start', side = 'bottom', ...props }: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-owns-escape=""
        className={cn('menu surface-float', className)}
        align={align}
        side={side}
        sideOffset={6}
        collisionPadding={8}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
