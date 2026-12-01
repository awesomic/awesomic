/**
 * The `apps` tool names, import-free so turn settlement can recognize an
 * `apps_run` result without pulling in the apps service.
 */
export const SOMIC_APPS_MCP_SERVER = "apps";

export const APPS_TOOL_NAMES = {
  list: "apps_list",
  find: "apps_find_tools",
  schema: "apps_tool_schema",
  run: "apps_run",
} as const;

/**
 * The slug arguments: `apps_tool_schema` takes a list, `apps_run` one. The
 * service's results tell the agent which to send, so both read these names.
 * Those results once said only "call apps_tool_schema for a tool's inputs"
 * beside a `tool_slug` field, and two Codex chats were refused with
 * "tool_slugs is missing" (production 06–09.11).
 */
export const APPS_TOOL_ARGS = {
  schemaSlugs: "tool_slugs",
  runSlug: "tool_slug",
} as const;

export const SOMIC_APPS_TOOL_NAMES: readonly string[] = Object.values(APPS_TOOL_NAMES).map(
  (name) => `mcp__${SOMIC_APPS_MCP_SERVER}__${name}`,
);

/** The one tool whose result can follow a billed app action. */
export const SOMIC_APPS_RUN_TOOL = `mcp__${SOMIC_APPS_MCP_SERVER}__${APPS_TOOL_NAMES.run}`;
