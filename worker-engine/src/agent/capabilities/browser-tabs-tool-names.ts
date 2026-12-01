/**
 * The `browser_tabs` tool names, import-free so the studio-tools contract test,
 * the UI's tool labels and turn bookkeeping can name them without pulling in
 * the browser service.
 */
export const SOMIC_BROWSER_TABS_MCP_SERVER = "browser_tabs";

export const BROWSER_TABS_TOOL_NAMES = {
  list: "list_tabs",
  open: "open",
  snapshot: "snapshot",
  act: "act",
  wait: "wait",
  read: "read",
  navigate: "navigate",
  screenshot: "screenshot",
  close: "close_tab",
} as const;

export const SOMIC_BROWSER_TABS_TOOL_NAMES: readonly string[] = Object.values(BROWSER_TABS_TOOL_NAMES).map(
  (name) => `mcp__${SOMIC_BROWSER_TABS_MCP_SERVER}__${name}`,
);
