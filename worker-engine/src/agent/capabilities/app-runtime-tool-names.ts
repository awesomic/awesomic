/**
 * Tool names of the app_runtime MCP server.
 *
 * Kept apart from app-runtime-tool.ts on purpose: the standalone app_runtime
 * bundle shipped to DigitalOcean runtimes and Vercel Sandboxes
 * (tools/mcp-app-runtime-client.ts) needs only these strings, and importing them
 * from the host lifecycle module pulls the worker's database, Sentry, and Vercel
 * SDK graph into that bundle.
 */

import { APP_RUNTIME_PROVISION_TOOL_NAME } from "@/runtime/runtime-wire.ts";

export const APP_RUNTIME_TOOL_NAMES = {
  status: "app_runtime_status",
  start: "app_runtime_start",
  stop: "app_runtime_stop",
  setCommand: "app_runtime_set_command",
  setPreviewPath: "app_runtime_set_preview_path",
  provision: APP_RUNTIME_PROVISION_TOOL_NAME,
} as const;
