import {
  cloneElement,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

type TriggerProps = {
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
};

/** How a trigger first asked for its tooltip; null until it has. */
export type TooltipIntent = "pointer" | "focus" | null;

/**
 * The intent that arms a deferred tooltip: a mouse or pen arriving, or keyboard
 * focus. A touch never arms one — a finger has no hover to show it on — and
 * neither does the focus a tap gives a button, which `focusVisible` rules out.
 */
export function tooltipIntent(kind: "pointer" | "focus", detail?: string | boolean): TooltipIntent {
  if (kind === "focus") return detail === false ? null : "focus";
  return detail === "touch" ? null : "pointer";
}

/** Whether an element shows keyboard focus. An engine without `:focus-visible` counts all focus as keyboard focus. */
export function showsFocusRing(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/** The child-index path from `root` down to `node`, or null when `node` is not inside `root`. */
export function pathWithin(root: Element, node: Element): number[] | null {
  const path: number[] = [];
  let current: Element | null = node;
  while (current && current !== root) {
    const parent: Element | null = current.parentElement;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.children, current));
    current = parent;
  }
  return current === root ? path : null;
}

function elementAt(root: Element, path: readonly number[]): HTMLElement | null {
  let current: Element | undefined = root;
  for (const index of path) current = current?.children[index];
  return (current as HTMLElement | undefined) ?? null;
}

/**
 * A Mira tooltip that mounts only once its trigger is hovered or keyboard-focused.
 *
 * Until then the trigger renders alone. A radix tooltip is a dozen components
 * holding its trigger's node in state; a long chat carries thousands, and every
 * time its tab comes back on screen each one re-renders as its node reattaches.
 * Rows of per-item actions should use this; a single toolbar button can keep
 * the plain `Tooltip`.
 *
 * Arming remounts the trigger. Keyboard focus is carried over to the same
 * element in the new tree — the button itself even when the trigger is a
 * wrapper around it — so radix opens the tooltip on that focus.
 */
export function DeferredTooltip({
  content,
  side,
  children,
}: {
  content: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  /** The trigger: one element that accepts pointer and focus handlers and a ref. */
  children: ReactElement<TriggerProps>;
}): ReactElement {
  const [intent, setIntent] = useState<TooltipIntent>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const focusPathRef = useRef<number[] | null>(null);

  useLayoutEffect(() => {
    const root = triggerRef.current;
    const path = focusPathRef.current;
    focusPathRef.current = null;
    if (intent !== "focus" || !root || !path) return;
    elementAt(root, path)?.focus();
  }, [intent]);

  if (intent === null) {
    const { onPointerEnter, onFocus } = children.props;
    return cloneElement(children, {
      onPointerEnter: (event: PointerEvent<HTMLElement>) => {
        onPointerEnter?.(event);
        setIntent(tooltipIntent("pointer", event.pointerType));
      },
      onFocus: (event: FocusEvent<HTMLElement>) => {
        onFocus?.(event);
        const target = event.target as Element;
        const next = tooltipIntent("focus", showsFocusRing(target));
        if (!next) return;
        focusPathRef.current = pathWithin(event.currentTarget, target);
        setIntent(next);
      },
    });
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild ref={triggerRef}>
        {children}
      </TooltipTrigger>
      <TooltipContent {...(side ? { side } : {})}>{content}</TooltipContent>
    </Tooltip>
  );
}
