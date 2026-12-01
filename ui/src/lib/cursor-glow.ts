import type { PointerEvent } from "react";

export function trackCursorGlow(event: PointerEvent<HTMLElement>): void {
  writeCursorGlow(event.currentTarget, event.clientX, event.pointerType);
}

export function trackCursorGlowWithin(event: PointerEvent<HTMLElement>, selector: string): void {
  const target = (event.target as HTMLElement | null)?.closest?.(selector) as HTMLButtonElement | null;
  if (!target || target.disabled) return;
  writeCursorGlow(target, event.clientX, event.pointerType);
}

function writeCursorGlow(element: HTMLElement, clientX: number, pointerType: string): void {
  if (pointerType === "touch") return;
  const rect = element.getBoundingClientRect();
  element.style.setProperty("--glow-x", `${Math.round(clientX - rect.left)}px`);
}

export const CURSOR_GLOW_CLASS =
  "before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-full before:bg-[radial-gradient(44px_18px_ellipse_at_var(--glow-x,50%)_50%,rgb(255_255_255/0.95),rgb(255_255_255/0.35)_60%,transparent_100%)] before:opacity-0 before:transition-opacity before:duration-150 hover:before:opacity-100 motion-reduce:before:transition-none";

export const CURSOR_GLOW_WIDE_CLASS =
  "before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-full before:bg-[radial-gradient(72px_26px_ellipse_at_var(--glow-x,50%)_50%,rgb(255_255_255/0.95),rgb(255_255_255/0.35)_60%,transparent_100%)] before:opacity-0 before:transition-opacity before:duration-150 hover:before:opacity-100 motion-reduce:before:transition-none";
