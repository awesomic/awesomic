// Not in the open-source edition. Private source: same path.
// Submitting to Trends feeds Awesomic's curation queue, so this edition mounts no Trends tool:
// the turn's server carries no tools and no tool name is allowed.
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { SOMIC_TRENDS_MCP_SERVER } from "@/agent/capabilities/trends-submit-draft.ts";

export { SOMIC_TRENDS_MCP_SERVER };
export const SOMIC_TRENDS_TOOL_NAMES: readonly string[] = [];

/** Hidden runtime type (the editions guide, rule 3). */
// biome-ignore lint/suspicious/noExplicitAny: hidden type, see editions.md rule 3
export type TrendsSubmitToolRuntime = any;

export function createTrendsSubmitMcpServer(..._args: unknown[]) {
  return createSdkMcpServer({ name: SOMIC_TRENDS_MCP_SERVER, version: "1.0.0", tools: [] });
}
