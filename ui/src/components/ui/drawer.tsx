"use client";

import { Dialog as DialogPrimitive } from "radix-ui";
import type * as React from "react";
import { createContext, useCallback, useContext } from "react";

import { cn } from "../../lib/utils";
import { usePortalScopeClass } from "./style-scope";
import { useIsMobile } from "./use-mobile";
import { useSwipeToClose } from "./use-swipe-to-close";

type DrawerDirection = "top" | "right" | "bottom" | "left";

const DrawerDirectionContext = createContext<DrawerDirection>("bottom");

function Drawer({
  direction = "bottom",
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & { direction?: DrawerDirection }) {
  return (
    <DrawerDirectionContext.Provider value={direction}>
      <DialogPrimitive.Root data-slot="drawer" {...props} />
    </DrawerDirectionContext.Provider>
  );
}

function DrawerTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="drawer-trigger" {...props} />;
}

function DrawerPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="drawer-portal" {...props} />;
}

function DrawerClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="drawer-close" {...props} />;
}

function DrawerOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="drawer-overlay"
      className={cn(
        "cn-drawer-overlay app-region-no-drag fixed inset-0 z-50 data-open:[--motion-duration:var(--dur-sheet-in)] data-closed:[--motion-duration:var(--dur-sheet-out)] [--motion-ease:linear]",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Drag-to-dismiss for bottom sheets. Rendered inside the portalled content so
 * its document listeners exist only while the sheet is open, and closes through
 * Escape because Radix — not this subtree — owns the open state.
 */
function DrawerSwipeToClose() {
  const isMobile = useIsMobile();
  const close = useCallback(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }, []);
  useSwipeToClose({
    enabled: isMobile,
    selector: '[data-slot="drawer-content"]',
    overlaySelector: '[data-slot="drawer-overlay"]',
    grabSelector: '[data-slot="drawer-handle"],[data-slot="drawer-header"]',
    direction: "down",
    onClose: close,
  });
  return null;
}

function DrawerContent({
  className,
  overlayClassName,
  children,
  swipeToClose = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & { overlayClassName?: string; swipeToClose?: boolean }) {
  const direction = useContext(DrawerDirectionContext);
  const portalClass = usePortalScopeClass();
  return (
    <DrawerPortal data-slot="drawer-portal">
      <div className={portalClass}>
        <DrawerOverlay className={overlayClassName} />
        <DialogPrimitive.Content
          data-slot="drawer-content"
          data-vaul-drawer-direction={direction}
          className={cn(
            "cn-drawer-content group/drawer-content app-region-no-drag fixed! z-50",
            // Pure transform slide (no opacity fade) — iOS sheets slide an opaque
            // panel while only the scrim fades; fading the panel over the
            // backdrop-blur composer caused a 1-frame compositing flash.
            "data-open:animate-in data-closed:animate-out",
            "data-[vaul-drawer-direction=bottom]:data-open:slide-in-from-bottom-full data-[vaul-drawer-direction=bottom]:data-closed:slide-out-to-bottom-full",
            "data-[vaul-drawer-direction=top]:data-open:slide-in-from-top-full data-[vaul-drawer-direction=top]:data-closed:slide-out-to-top-full",
            "data-[vaul-drawer-direction=left]:data-open:slide-in-from-left-full data-[vaul-drawer-direction=left]:data-closed:slide-out-to-left-full",
            "data-[vaul-drawer-direction=right]:data-open:slide-in-from-right-full data-[vaul-drawer-direction=right]:data-closed:slide-out-to-right-full",
            "data-open:[--motion-duration:var(--dur-sheet-in)] data-open:[--motion-ease:var(--ease-spring-drawer)]",
            "data-closed:[--motion-duration:var(--dur-sheet-out)] data-closed:[--motion-ease:var(--ease-spring-drawer)]",
            // A side panel stands inside the safe area: full height it would run
            // under the status bar and the home indicator, and on a phone held
            // sideways its outer edge under the Dynamic Island. The insets are 0
            // on desktop, so it stays flush there.
            "data-[vaul-drawer-direction=right]:top-(--app-inset-top)! data-[vaul-drawer-direction=right]:right-(--app-inset-right)! data-[vaul-drawer-direction=right]:bottom-(--app-inset-bottom)!",
            "data-[vaul-drawer-direction=left]:top-(--app-inset-top)! data-[vaul-drawer-direction=left]:bottom-(--app-inset-bottom)! data-[vaul-drawer-direction=left]:left-(--app-inset-left)!",
            className,
          )}
          {...props}
        >
          {direction === "bottom" && swipeToClose ? <DrawerSwipeToClose /> : null}
          <div
            data-slot="drawer-handle"
            aria-hidden
            className="mx-auto hidden shrink-0 cursor-grab touch-none px-10 py-3 group-data-[vaul-drawer-direction=bottom]/drawer-content:block"
          >
            <div className="cn-drawer-handle !mt-0" />
          </div>
          {children}
        </DialogPrimitive.Content>
      </div>
    </DrawerPortal>
  );
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-header"
      className={cn(
        "cn-drawer-header flex flex-col",
        // Part of a bottom sheet's drag area — keep iOS from scrolling instead.
        "group-data-[vaul-drawer-direction=bottom]/drawer-content:touch-none",
        className,
      )}
      {...props}
    />
  );
}

function DrawerFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="drawer-footer" className={cn("cn-drawer-footer mt-auto flex flex-col", className)} {...props} />
  );
}

function DrawerTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="drawer-title"
      className={cn("cn-drawer-title cn-font-heading", className)}
      {...props}
    />
  );
}

function DrawerDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="drawer-description"
      className={cn("cn-drawer-description", className)}
      {...props}
    />
  );
}

export {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerOverlay,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
};
