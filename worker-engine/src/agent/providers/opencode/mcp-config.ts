import { createLogger } from "@/shared/logger.ts";
import type { ProviderRunOpts } from "../provider.ts";

const log = createLogger("opencode-mcp-config");

/**
 * OpenCode MCP wiring.
 *
 * The runtime capability config routes every non-Claude provider — including
 * opencode — through `codexRuntimeConfig`, which populates `opts.mcpServers`
 * with the built-in stdio servers (imagegen/browser/quality/templates) and any
 * installed remote tools. The workspace prompt then advertises those tools to
 * the model. The OpenCode CLI only sees MCP servers we hand it via config, so
 * without this step a GLM turn is told it has tools the CLI never connected.
 *
 * OpenCode loads inline JSON config from `OPENCODE_CONFIG_CONTENT` and merges it
 * as a local-scope override (verified against the opencode `McpLocalConfig`
 * schema: a `mcp` map of `{ type: "local", command: [...], environment, enabled }`
 * / `{ type: "remote", url, headers, enabled }`). We serialise the requested
 * servers into that shape, the same way `mapMcpServersForCodex` does for Codex.
 */

export type OpenCodeMcpServer =
  | { type: "local"; command: string[]; enabled: true; environment?: Record<string, string> }
  | { type: "remote"; url: string; enabled: true; headers?: Record<string, string> };

/**
 * Convert the runtime `mcpServers` map into OpenCode `mcp` config entries.
 * Returns `null` when there is nothing to wire so callers can skip the env var.
 */
export function mapMcpServersForOpenCode(
  mcpServers: ProviderRunOpts["mcpServers"] | undefined,
  disallowedTools: readonly string[] = [],
): Record<string, OpenCodeMcpServer> | null {
  if (!mcpServers) return null;
  const out: Record<string, OpenCodeMcpServer> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (!server || typeof server !== "object") continue;
    if ("command" in server && typeof server.command === "string") {
      const args = Array.isArray(server.args) ? server.args.map((arg) => String(arg)) : [];
      const environment = stringRecordOrUndefined((server as { env?: unknown }).env);
      out[name] = {
        type: "local",
        command: [server.command, ...args],
        enabled: true,
        ...(environment ? { environment } : {}),
      };
    } else if ("url" in server && typeof server.url === "string") {
      // OpenCode has no equivalent hard-deny list for remote MCP tools. Withhold
      // the whole server when any tool is explicitly denied so the model cannot
      // bypass the policy through this provider lane.
      if (disallowedTools.some((toolName) => toolName.startsWith(`mcp__${name}__`))) {
        log.warn("OpenCode withheld a remote MCP server that has a denied tool", {
          server: name,
          reason: "denied_tools",
        });
        continue;
      }
      const headers = stringRecordOrUndefined((server as { headers?: unknown }).headers);
      out[name] = {
        type: "remote",
        url: server.url,
        enabled: true,
        ...(headers ? { headers } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Merge serialised OpenCode MCP servers into the `OPENCODE_CONFIG_CONTENT` JSON,
 * preserving any operator-provided config under other keys (and other `mcp`
 * entries). Returns the JSON string to set, or the original value when there is
 * nothing to add.
 */
export function mergeOpenCodeMcpConfigContent(
  existing: string | undefined,
  servers: Record<string, OpenCodeMcpServer> | null,
): string | undefined {
  if (!servers) return existing;
  let base: Record<string, unknown> = {};
  if (existing) {
    try {
      const parsed = JSON.parse(existing);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
    } catch {
      // Operator-supplied content was not valid JSON; OpenCode would reject it
      // anyway, so start fresh rather than propagate a broken document.
      base = {};
    }
  }
  const existingMcp =
    base.mcp && typeof base.mcp === "object" && !Array.isArray(base.mcp) ? (base.mcp as Record<string, unknown>) : {};
  return JSON.stringify({ ...base, mcp: { ...existingMcp, ...servers } });
}

function stringRecordOrUndefined(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") out[key] = raw;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
