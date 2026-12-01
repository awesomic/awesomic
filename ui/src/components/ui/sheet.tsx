"use client";

import { Dialog as SheetPrimitive } from "radix-ui";
import type * as React from "react";

import { cn } from "../../lib/utils";
import { Button } from "./button";
import { IconPlaceholder } from "./icon-placeholder";
import { usePortalScopeClass } from "./style-scope";

function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({ ...props }: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        "cn-sheet-overlay app-region-no-drag fixed inset-0 z-50 duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className,
      )}
      {...props}
    />
  );
}

/**
 * The theme ships no `cn-sheet-*` layout rules, so a caller that wants a docked panel passes this:
 * a right-hand panel on desktop, a bottom sheet (capped at 85dvh, safe-area padded) on a phone.
 * The panel pads every screen edge it touches by that edge's safe-area inset, and the close
 * button moves in by the right one: on a phone held sideways the Dynamic Island sits ~60px
 * into one side. The insets are 0 on desktop, on an iPad and on an upright phone's sides.
 */
const SHEET_PANEL_CLASS = cn(
  "fixed z-50 flex flex-col gap-2 bg-background text-sm shadow-lg outline-none",
  "data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:w-full data-[side=right]:border-l data-[side=right]:pr-[var(--app-inset-right)] data-[side=right]:sm:max-w-md",
  "data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:max-h-[85dvh] data-[side=bottom]:rounded-t-xl data-[side=bottom]:border-t data-[side=bottom]:pr-[var(--app-inset-right)] data-[side=bottom]:pb-[var(--app-inset-bottom)] data-[side=bottom]:pl-[var(--app-inset-left)]",
  "[&>[data-slot=sheet-close]]:absolute [&>[data-slot=sheet-close]]:top-3 [&>[data-slot=sheet-close]]:right-[calc(--spacing(3)+var(--app-inset-right))]",
);

const SLIDE_MOTION_CLASS = cn(
  "cn-sheet-content app-region-no-drag transform-gpu backface-hidden data-open:animate-in data-closed:animate-out",
  "data-[side=left]:data-open:slide-in-from-left-full data-[side=left]:data-closed:slide-out-to-left-full",
  "data-[side=right]:data-open:slide-in-from-right-full data-[side=right]:data-closed:slide-out-to-right-full",
  "data-[side=bottom]:data-open:slide-in-from-bottom-full data-[side=bottom]:data-closed:slide-out-to-bottom-full",
  "data-[side=top]:data-open:slide-in-from-top-full data-[side=top]:data-closed:slide-out-to-top-full",
  "data-open:[--motion-duration:var(--dur-sheet-in)] data-open:[--motion-ease:var(--ease-spring-drawer)]",
  "data-closed:[--motion-duration:var(--dur-sheet-out)] data-closed:[--motion-ease:var(--ease-spring-drawer)]",
);

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  motion = "fade",
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: "top" | "right" | "bottom" | "left";
  showCloseButton?: boolean;
  /**
   * "slide" moves an opaque panel the full distance with transform only, like
   * an iOS drawer, while just the scrim fades. Fading a large panel over
   * backdrop-blur layers makes iOS WebKit re-composite every frame and flash.
   */
  motion?: "fade" | "slide";
}) {
  const portalClass = usePortalScopeClass();
  return (
    <SheetPortal>
      <div className={portalClass}>
        <SheetOverlay />
        <SheetPrimitive.Content
          data-slot="sheet-content"
          data-side={side}
          className={cn(
            motion === "slide"
              ? SLIDE_MOTION_CLASS
              : "cn-sheet-content app-region-no-drag data-open:animate-in data-open:fade-in-0 data-[side=bottom]:data-open:slide-in-from-bottom-10 data-[side=left]:data-open:slide-in-from-left-10 data-[side=right]:data-open:slide-in-from-right-10 data-[side=top]:data-open:slide-in-from-top-10 data-closed:animate-out data-closed:fade-out-0 data-[side=bottom]:data-closed:slide-out-to-bottom-10 data-[side=left]:data-closed:slide-out-to-left-10 data-[side=right]:data-closed:slide-out-to-right-10 data-[side=top]:data-closed:slide-out-to-top-10",
            className,
          )}
          {...props}
        >
          {children}
          {showCloseButton && (
            <SheetPrimitive.Close data-slot="sheet-close" asChild>
              <Button variant="ghost" className="cn-sheet-close" size="icon-sm">
                <IconPlaceholder
                  lucide="XIcon"
                  tabler="IconX"
                  hugeicons="Cancel01Icon"
                  phosphor="XIcon"
                  remixicon="RiCloseLine"
                />
                <span className="sr-only">Close</span>
              </Button>
            </SheetPrimitive.Close>
          )}
        </SheetPrimitive.Content>
      </div>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sheet-header" className={cn("cn-sheet-header flex flex-col", className)} {...props} />;
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sheet-footer" className={cn("cn-sheet-footer mt-auto flex flex-col", className)} {...props} />;
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("cn-sheet-title cn-font-heading", className)}
      {...props}
    />
  );
}

function SheetDescription({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("cn-sheet-description", className)}
      {...props}
    />
  );
}

export {
  SHEET_PANEL_CLASS,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
};
