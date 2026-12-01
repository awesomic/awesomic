import { useEffect, useRef } from "react";
import {
  type AgentViewPanelItem,
  type AgentViewPanelMode,
  resolveAgentViewPanelItems,
} from "@/components/task/agent-view-items";

/**
 * ⌥⌘1–6 follow the old rail's order, whichever views this chat shows. Server
 * is left out on purpose: it is a new panel, and putting it in this list would
 * move the digits of the panels that already had one.
 */
const SHORTCUT_ORDER = resolveAgentViewPanelItems({
  showApp: true,
  showServer: false,
  showVideo: true,
  showSettings: true,
}).map((item) => item.mode);

/** Apple keyboards put the shortcut modifier on ⌘; every other platform uses Ctrl. */
export function isApplePlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
}

/** The view's shortcut as this platform writes it, or null when it has none. */
export function chatViewShortcutLabel(mode: AgentViewPanelMode): string | null {
  const index = SHORTCUT_ORDER.indexOf(mode);
  if (index < 0) return null;
  return isApplePlatform() ? `⌥⌘${index + 1}` : `Ctrl+Alt+${index + 1}`;
}

/**
 * The view a keydown asks for: ⌥⌘1–6 on Apple, Ctrl+Alt+1–6 elsewhere, by
 * physical digit key. AltGr never counts: Chromium on Windows reports it as
 * Ctrl+Alt, and it types `@ # { [ | ~` on many layouts (AltGr+2 is `@` in
 * Spanish and Portuguese), so those keys must reach the composer untouched.
 */
function shortcutMode(event: KeyboardEvent, apple: boolean): AgentViewPanelMode | null {
  if (event.getModifierState("AltGraph")) return null;
  if (!event.altKey || event.shiftKey) return null;
  if (apple ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return null;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
  return (digit && SHORTCUT_ORDER[Number(digit) - 1]) || null;
}

/**
 * ⌥⌘1–6 (Ctrl+Alt+1–6 off Apple) toggle the chat's views in the old rail's
 * order, while `enabled` — only the chat the focused tab belongs to answers.
 */
export function useChatViewShortcuts(
  enabled: boolean,
  views: AgentViewPanelItem[],
  onToggle: (mode: AgentViewPanelMode) => void,
): void {
  const stateRef = useRef({ views, onToggle });
  stateRef.current = { views, onToggle };
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const mode = shortcutMode(event, isApplePlatform());
      if (!mode || !stateRef.current.views.some((view) => view.mode === mode)) return;
      event.preventDefault();
      stateRef.current.onToggle(mode);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
