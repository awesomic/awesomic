"use client";

import { cva, type VariantProps } from "class-variance-authority";
import { Dialog as DialogPrimitive } from "radix-ui";
import type * as React from "react";

import { cn } from "../../lib/utils";
import { Button } from "./button";
import { IconPlaceholder } from "./icon-placeholder";
import { usePortalScopeClass } from "./style-scope";

/**
 * The width a centred dialog may take on a phone held sideways. A call site's
 * `sm:max-w-*` would otherwise let a wide dialog run under the Dynamic Island
 * and the rounded corners (a Pro Max is 956px wide with ~60px insets each side);
 * shrinking `w-full` instead of the max-width keeps every call site's own cap.
 */
const PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS =
  "phone-landscape:w-[calc(100%-2rem-var(--app-inset-left)-var(--app-inset-right))]";

const dialogContentVariants = cva("", {
  variants: {
    size: {
      default: PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS,
      // Full screen for as long as the phone shell is up — including a phone
      // held sideways, which is wider than `sm` but has no room for a centred
      // card (440px tall) — and a centred card wherever the desktop shell is.
      // Full screen, the corner close button moves inside the safe area with the
      // padding; otherwise it sits under the status bar, or under the Dynamic
      // Island on a phone held sideways.
      "fullscreen-phone":
        "inset-0! top-0! left-0! h-dvh max-h-dvh max-w-none! translate-x-0! translate-y-0! overflow-y-auto rounded-none! pt-[max(1rem,var(--app-inset-top))]! pr-[max(1rem,var(--app-inset-right))]! pb-[max(1rem,var(--app-inset-bottom))]! pl-[max(1rem,var(--app-inset-left))]! phone:[&>.cn-dialog-close]:top-[max(0.5rem,var(--app-inset-top))]! phone:[&>.cn-dialog-close]:right-[max(0.5rem,var(--app-inset-right))]! not-phone:inset-auto! not-phone:top-1/2! not-phone:left-1/2! not-phone:h-auto not-phone:max-h-none not-phone:max-w-lg not-phone:-translate-x-1/2! not-phone:-translate-y-1/2! not-phone:overflow-visible not-phone:rounded-xl! not-phone:p-4",
    },
  },
  defaultVariants: {
    size: "default",
  },
});

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn("cn-dialog-overlay app-region-no-drag fixed inset-0 isolate z-50", className)}
      {...props}
    />
  );
}

/** The app's toasts sit outside every dialog; pressing a toast's button is not a dismissal of the dialog under it. */
const TOAST_REGION_SELECTOR = "[data-sonner-toaster]";

function isToastTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(TOAST_REGION_SELECTOR) !== null;
}

function DialogContent({
  className,
  overlayClassName,
  children,
  showCloseButton = true,
  size = "default",
  onPointerDownOutside,
  onInteractOutside,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  overlayClassName?: string;
  showCloseButton?: boolean;
} & VariantProps<typeof dialogContentVariants>) {
  const portalClass = usePortalScopeClass();
  return (
    <DialogPortal>
      <div className={portalClass}>
        <DialogOverlay className={overlayClassName} />
        <DialogPrimitive.Content
          data-slot="dialog-content"
          className={cn(
            "cn-dialog-content app-region-no-drag fixed top-1/2 left-1/2 z-50 w-full -translate-x-1/2 -translate-y-1/2 outline-none",
            dialogContentVariants({ size }),
            className,
          )}
          onPointerDownOutside={(event) => {
            if (isToastTarget(event.target)) event.preventDefault();
            else onPointerDownOutside?.(event);
          }}
          onInteractOutside={(event) => {
            if (isToastTarget(event.target)) event.preventDefault();
            else onInteractOutside?.(event);
          }}
          {...props}
        >
          {children}
          {showCloseButton && (
            <DialogPrimitive.Close data-slot="dialog-close" asChild>
              <Button variant="ghost" className="cn-dialog-close" size="icon-sm">
                <IconPlaceholder
                  lucide="XIcon"
                  tabler="IconX"
                  hugeicons="Cancel01Icon"
                  phosphor="XIcon"
                  remixicon="RiCloseLine"
                />
                <span className="sr-only">Close</span>
              </Button>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </div>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("cn-dialog-header flex flex-col", className)} {...props} />;
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("cn-dialog-footer flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("cn-dialog-title cn-font-heading", className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("cn-dialog-description", className)}
      {...props}
    />
  );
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
  dialogContentVariants,
  PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS,
};
