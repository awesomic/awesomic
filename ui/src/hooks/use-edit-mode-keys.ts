import { useEffect } from "react";
import { useEditStore } from "@/stores/edit-store";

export type EditModeKeyAction = "undo" | "redo" | "blur-field" | "deselect";

/** What the key handler needs to know about one keydown, DOM-free for tests. */
export interface EditModeKeyInput {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  /** Focus is in a text field (a text-like input, textarea, select, contenteditable). */
  inTextField: boolean;
  /** Focus is inside an open popover, menu or dialog. */
  inLayer: boolean;
  hasSelection: boolean;
}

/**
 * Pure: which edit-mode action a keydown triggers, or null to leave it alone.
 *
 * Undo/redo never fire from inside a text field, so the field keeps its own
 * native undo. Escape belongs to the innermost thing: an open popover closes
 * itself, a focused field gives up focus, and only then is the selection
 * cleared. Escape never leaves edit mode (that would save and close the panel
 * on a stray keypress).
 */
export function editModeKeyAction(input: EditModeKeyInput): EditModeKeyAction | null {
  if (input.defaultPrevented) return null;
  if (input.key === "Escape") {
    if (input.inLayer) return null;
    if (input.inTextField) return "blur-field";
    return input.hasSelection ? "deselect" : null;
  }
  if (!(input.metaKey || input.ctrlKey) || input.inTextField) return null;
  const key = input.key.toLowerCase();
  if (key === "z") return input.shiftKey ? "redo" : "undo";
  if (key === "y") return "redo";
  return null;
}

const TEXT_FIELD_SELECTOR = "input, textarea, select, [contenteditable=''], [contenteditable='true']";
/** Input types the user types text into; a slider, picker or checkbox keeps edit-mode undo. */
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

/** Focus is in a field that takes typed text, so it keeps its own undo and Escape. */
export function isTextFieldTarget(target: Element | null): boolean {
  const field = target?.closest(TEXT_FIELD_SELECTOR);
  if (!field) return false;
  if (field.tagName !== "INPUT") return true;
  return TEXT_INPUT_TYPES.has((field.getAttribute("type") ?? "text").toLowerCase());
}
const LAYER_SELECTOR = "[data-radix-popper-content-wrapper], [role='dialog'], [role='menu'], [role='listbox']";

/**
 * Edit-mode keyboard shortcuts: undo, redo, and Escape to clear the selection.
 * Mounted by the edit panel, so it is live only while edit mode is on.
 */
export function useEditModeKeys(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const state = useEditStore.getState();
      const action = editModeKeyAction({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        inTextField: isTextFieldTarget(target),
        inLayer: target?.closest(LAYER_SELECTOR) != null,
        hasSelection: state.selection !== null,
      });
      if (!action) return;
      event.preventDefault();
      if (action === "undo") state.undo();
      else if (action === "redo") state.redo();
      else if (action === "deselect") state.selectElement(null);
      else if (target instanceof HTMLElement) target.blur();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
