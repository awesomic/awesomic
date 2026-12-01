import { useCallback, useRef, useState } from "react";

/**
 * macOS-desktop-style multi-selection for the Finder grid. Selection keys are
 * kind-prefixed ids — `file:<id>` / `folder:<id>` — so files and folders live
 * in one set. ProjectCanvas owns the tile rects (marquee hit-testing) and the
 * visual order (shift-range); this hook just resolves clicks + holds the set.
 */

interface GridSelectionModifiers {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}

/**
 * Pure click→selection reducer (extracted so it's unit-testable without a React
 * harness). Returns the next selection set and the next shift-range anchor.
 *   - Cmd/Ctrl: toggle the clicked key; it becomes the anchor.
 *   - Shift (with an anchor): select the visual range between anchor and key.
 *   - Plain click: select only the clicked key; it becomes the anchor.
 */
export function resolveGridSelectionClick(
  prev: ReadonlySet<string>,
  anchor: string | null,
  key: string,
  mods: GridSelectionModifiers,
  orderedKeys: string[],
): { selected: Set<string>; anchor: string | null } {
  if (mods.metaKey || mods.ctrlKey) {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return { selected: next, anchor: key };
  }
  if (mods.shiftKey && anchor && orderedKeys.length > 0) {
    const a = orderedKeys.indexOf(anchor);
    const b = orderedKeys.indexOf(key);
    if (a !== -1 && b !== -1) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      return { selected: new Set(orderedKeys.slice(lo, hi + 1)), anchor };
    }
  }
  return { selected: new Set([key]), anchor: key };
}

interface UseGridSelectionResult {
  selected: ReadonlySet<string>;
  isSelected: (key: string) => boolean;
  /** Resolve a click into the next selection. `orderedKeys` is the visual
   *  reading order used for shift-range. */
  selectOnClick: (key: string, mods: GridSelectionModifiers, orderedKeys: string[]) => void;
  /** Replace the whole selection (used by the marquee). */
  setSelection: (keys: Iterable<string>) => void;
  clear: () => void;
}

export function useGridSelection(): UseGridSelectionResult {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // Anchor for shift-range selection (the last plainly-clicked tile).
  const anchorRef = useRef<string | null>(null);

  const isSelected = useCallback((key: string) => selected.has(key), [selected]);

  const selectOnClick = useCallback((key: string, mods: GridSelectionModifiers, orderedKeys: string[]) => {
    setSelected((prev) => {
      const result = resolveGridSelectionClick(prev, anchorRef.current, key, mods, orderedKeys);
      anchorRef.current = result.anchor;
      return result.selected;
    });
  }, []);

  const setSelection = useCallback((keys: Iterable<string>) => {
    setSelected(new Set(keys));
  }, []);

  const clear = useCallback(() => {
    anchorRef.current = null;
    setSelected((prev) => (prev.size > 0 ? new Set() : prev));
  }, []);

  return { selected, isSelected, selectOnClick, setSelection, clear };
}
