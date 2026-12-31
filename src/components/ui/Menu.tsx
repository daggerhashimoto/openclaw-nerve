import { useCallback, useState, type ComponentProps, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import { useBackHandler } from '@/hooks/useBackHandler';
import { cn } from '@/lib/utils';

interface MenuProps {
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * A menu under a button. Radix brings the keys (arrows, Home, End, letters, Enter), Escape, the
 * way back of the focus and the room at the window's edge. The page behind it stays usable, and
 * Android's back button closes it.
 */
export function Menu({ children, open: openProp, onOpenChange }: MenuProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const change = useCallback((next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  useBackHandler(open, () => change(false));
  return <DropdownMenu.Root modal={false} open={open} onOpenChange={change}>{children}</DropdownMenu.Root>;
}

/** Wraps the button that opens the menu: <MenuTrigger><ToolButton … /></MenuTrigger>. */
export function MenuTrigger({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  return <DropdownMenu.Trigger asChild disabled={disabled}>{children}</DropdownMenu.Trigger>;
}

export function MenuContent({ className, align = 'start', side = 'bottom', portalContainer, ...props }: ComponentProps<typeof DropdownMenu.Content> & {
  portalContainer?: HTMLElement | null;
}) {
  return (
    <DropdownMenu.Portal container={portalContainer}>
      <DropdownMenu.Content
        data-owns-escape=""
        className={cn('menu surface-float', className)}
        align={align}
        side={side}
        sideOffset={6}
        collisionPadding={8}
        {...props}
      />
    </DropdownMenu.Portal>
  );
}

interface RowProps {
  icon?: LucideIcon;
  /** Small words at the right end: a shortcut, a harness, a time. */
  side?: ReactNode;
  children: ReactNode;
}

function Row({ icon: Icon, side, children }: RowProps) {
  return (
    <>
      {Icon && <Icon aria-hidden="true" />}
      <span className="min-w-0 truncate">{children}</span>
      {side != null && <span className="menu-item-side type-small">{side}</span>}
    </>
  );
}

interface MenuItemProps extends Omit<ComponentProps<typeof DropdownMenu.Item>, 'children' | 'asChild'>, RowProps {
  /** Red words, for what takes something away. */
  tone?: 'failed';
}

export function MenuItem({ icon, side, children, tone, className, ...props }: MenuItemProps) {
  return (
    <DropdownMenu.Item className={cn('menu-item', className)} data-tone={tone} {...props}>
      <Row icon={icon} side={side}>{children}</Row>
    </DropdownMenu.Item>
  );
}

/** One of a few: a group of MenuChoice rows with one value. */
export function MenuChoices({ label, ...props }: ComponentProps<typeof DropdownMenu.RadioGroup> & { label?: string }) {
  return <DropdownMenu.RadioGroup aria-label={label} {...props} />;
}

export function MenuChoice({ icon, side, children, className, ...props }: Omit<ComponentProps<typeof DropdownMenu.RadioItem>, 'children' | 'asChild'> & RowProps) {
  return (
    <DropdownMenu.RadioItem className={cn('menu-item', className)} {...props}>
      <Row icon={icon} side={side}>{children}</Row>
    </DropdownMenu.RadioItem>
  );
}

/** On or off inside a menu. The menu stays open, so several can be set. */
export function MenuCheck({ icon, side, children, className, onSelect, ...props }: Omit<ComponentProps<typeof DropdownMenu.CheckboxItem>, 'children' | 'asChild'> & RowProps) {
  return (
    <DropdownMenu.CheckboxItem
      className={cn('menu-item', className)}
      onSelect={(event) => {
        onSelect?.(event);
        event.preventDefault();
      }}
      {...props}
    >
      <Row icon={icon} side={side}>{children}</Row>
    </DropdownMenu.CheckboxItem>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <DropdownMenu.Label className="menu-label type-small">{children}</DropdownMenu.Label>;
}

export function MenuRule() {
  return <DropdownMenu.Separator className="menu-rule" />;
}
