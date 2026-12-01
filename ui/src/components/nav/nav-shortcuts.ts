import type { NavSection } from "./sections";

export type NavShortcut = { kind: "section"; id: NavSection["id"] } | { kind: "toggle-panel" };

export interface NavShortcutKeyEvent {
  key: string;
  /** The physical key: on a layout whose digit row types symbols (AZERTY), `key` is not the digit. */
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * What a key press asks of the navigation: Cmd/Ctrl + a digit opens that section (the digits are fixed per
 * section, so a hidden one never renumbers the rest), Cmd/Ctrl + \ folds or unfolds the panel.
 */
export function navShortcutFor(event: NavShortcutKeyEvent, sections: readonly NavSection[]): NavShortcut | null {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return null;
  if (event.key === "\\" || event.code === "Backslash") return { kind: "toggle-panel" };
  const section = sections.find(
    (candidate) => String(candidate.shortcutDigit) === event.key || `Digit${candidate.shortcutDigit}` === event.code,
  );
  return section ? { kind: "section", id: section.id } : null;
}

/** The modifier a shortcut is written with: Cmd on Apple platforms, Ctrl elsewhere. */
export function navShortcutLabel(digit: number, platform = typeof navigator === "undefined" ? "" : navigator.platform) {
  return /Mac|iPhone|iPad/.test(platform) ? `⌘${digit}` : `Ctrl+${digit}`;
}
