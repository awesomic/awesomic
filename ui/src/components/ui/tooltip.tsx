"use client";

import { Tooltip as TooltipPrimitive } from "radix-ui";
import * as React from "react";

import { cn } from "../../lib/utils";
import { usePortalScopeClass } from "./style-scope";

function TooltipProvider({ delayDuration = 0, ...props }: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />;
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

/**
 * Whether focus may open a tooltip. Radix opens one on any focus that no press
 * started, which on a touch screen includes the focus a menu or dialog hands
 * back to its trigger when it closes — so after a tap on an iPad the label
 * popped up over the content and stayed there, since a finger never "leaves"
 * to close it. On a touch device focus therefore opens a tooltip only when the
 * keyboard moved it (an iPad's hardware keyboard still gets them); a mouse
 * keeps Radix's behaviour exactly.
 *
 * Unlike the iPad-only sizing elsewhere, this deliberately covers phones too
 * (it asks `pointer: coarse`, not `not-phone`): a tooltip that a tap leaves
 * stuck open over the content is the same bug on every touch screen, and a
 * phone has no hover that could ever dismiss it.
 */
export function tooltipOpensOnFocus(coarsePointer: boolean, lastInput: "keyboard" | "pointer"): boolean {
  return !coarsePointer || lastInput === "keyboard";
}

// `:focus-visible` cannot answer this: engines count the focus a closing menu
// restores as keyboard-like. The last real input can, so it is tracked once.
let lastInput: "keyboard" | "pointer" = "pointer";
let tracking = false;

function trackLastInput(): void {
  if (tracking || typeof document === "undefined") return;
  tracking = true;
  document.addEventListener("keydown", () => (lastInput = "keyboard"), { capture: true, passive: true });
  document.addEventListener("pointerdown", () => (lastInput = "pointer"), { capture: true, passive: true });
}

function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(pointer: coarse)").matches
    : false;
}

function TooltipTrigger({ onFocus, ...props }: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  React.useEffect(trackLastInput, []);
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      onFocus={(event) => {
        onFocus?.(event);
        // Radix skips its own open when the event arrives default-prevented.
        if (!tooltipOpensOnFocus(isCoarsePointer(), lastInput)) event.preventDefault();
      }}
      {...props}
    />
  );
}

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  const portalClass = usePortalScopeClass();
  return (
    <TooltipPrimitive.Portal>
      <div className={portalClass}>
        <TooltipPrimitive.Content
          data-slot="tooltip-content"
          sideOffset={sideOffset}
          className={cn(
            "cn-tooltip-content z-50 w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) bg-foreground text-background",
            className,
          )}
          {...props}
        >
          {children}
          <TooltipPrimitive.Arrow className="cn-tooltip-arrow z-50 translate-y-[calc(-50%_-_2px)] bg-foreground fill-foreground" />
        </TooltipPrimitive.Content>
      </div>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
