/**
 * DOM markers the tab workspace stamps on its boxes, so a tab or pane drag can
 * measure where it would land. A leaf module: the workspace, the strip and the
 * pane handle all read it without importing one another.
 */

/** Marks a pane's box so a tab drag can measure where it would land. */
export const PANE_ID_ATTR = "data-pane-id";
/** Marks the workspace, the box every pane fraction is measured against. */
export const TAB_WORKSPACE_ATTR = "data-tab-workspace";
/**
 * Marks a pane's own handle. A press on it acts on the pane (move, close) and
 * must not first focus that pane: focusing navigates the window, and a close in
 * the same gesture would then land on the address the window was leaving.
 */
export const PANE_HANDLE_ATTR = "data-pane-handle";
