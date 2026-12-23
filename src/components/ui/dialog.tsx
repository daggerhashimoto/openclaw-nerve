import * as React from "react"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { useBackHandler } from "@/hooks/useBackHandler"
import { BACK_PRIORITY_OVERLAY } from "@/pwa/backNavigation"

interface DialogBackState {
  /** The root's actual open state, controlled or not. */
  open: boolean
  /** Closes the dialog, or null when nothing can close it (controlled without onOpenChange). */
  close: (() => void) | null
}

/**
 * Radix keeps its dialog context private, so the wrapper carries the root's open state
 * and a close function down to DialogContent for the Android back handler.
 */
const DialogBackContext = React.createContext<DialogBackState | null>(null)

function Dialog({
  open: openProp,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  // A root without `open` keeps its state here (seeded from defaultOpen) instead of
  // inside Radix, so the back handler knows whether it is showing and can close it.
  const controlled = openProp !== undefined
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false)
  const open = controlled ? openProp : uncontrolledOpen

  const handleOpenChange = React.useCallback((next: boolean) => {
    if (!controlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [controlled, onOpenChange])

  const canClose = !controlled || Boolean(onOpenChange)
  const back = React.useMemo<DialogBackState>(() => ({
    open,
    close: canClose ? () => handleOpenChange(false) : null,
  }), [canClose, handleOpenChange, open])

  return (
    <DialogBackContext.Provider value={back}>
      <DialogPrimitive.Root
        data-slot="dialog"
        open={open}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </DialogBackContext.Provider>
  )
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-background/80",
        className
      )}
      {...props}
    />
  )
}

/** A popup trigger or combobox whose list is showing (both set aria-controls only while open). */
const OPEN_PICKER = '[aria-haspopup][aria-expanded="true"][aria-controls], [role="combobox"][aria-expanded="true"][aria-controls]'

function DialogContent({
  className,
  children,
  showCloseButton = true,
  onEscapeKeyDown,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
}) {
  const back = React.useContext(DialogBackContext)
  const opener = React.useRef<Element | null>(null)
  // A parent can render DialogContent inside a closed Dialog (Radix then renders nothing),
  // so the handler follows the root's open state, not this component's lifetime.
  useBackHandler(Boolean(back?.open && back.close), () => back?.close?.(), BACK_PRIORITY_OVERLAY)

  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      {/* Centered inside the safe-area insets, not on the whole screen: the center moves
          by half the difference of the opposing insets, and max-h and max-w leave room for both. */}
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "surface-float data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed top-[calc(50%_+_(env(safe-area-inset-top,0px)_-_env(safe-area-inset-bottom,0px))_/_2)] left-[calc(50%_+_(env(safe-area-inset-left,0px)_-_env(safe-area-inset-right,0px))_/_2)] z-50 grid grid-cols-[minmax(0,1fr)] max-h-[calc(100dvh-2rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] w-full max-w-[calc(100%-2rem-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px))] translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto overscroll-contain p-[1.333rem] duration-150 outline-none sm:max-w-lg",
          className
        )}
        {...props}
        onOpenAutoFocus={(event) => {
          // Called before the focus moves into the window
          opener.current = document.activeElement
          onOpenAutoFocus?.(event)
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event)
          if (event.defaultPrevented) return
          // Radix gives the focus back to a DialogTrigger only, and most windows here are opened by state
          event.preventDefault()
          // Whatever closed the window may have put the focus somewhere already
          if (document.activeElement && document.activeElement !== document.body) return
          if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus()
        }}
        onEscapeKeyDown={(event) => {
          // The dialog hears Escape before anything inside it. A picker whose list is showing
          // (InlineSelect, a combobox) closes on this Escape instead, and the dialog stays open.
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest(OPEN_PICKER)) event.preventDefault();
          onEscapeKeyDown?.(event);
        }}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="tool absolute top-2 right-2 min-h-[44px] min-w-[44px] sm:top-3 sm:right-3 sm:min-h-0 sm:min-w-0"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-left in-[:has(>[data-slot=dialog-close])]:pr-[2.1333rem]", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("type-title", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("type-small", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
